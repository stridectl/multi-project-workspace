import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, lstatSync, readlinkSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  findEntrySwarmCandidates,
  checkEntrySwarmSync,
  formatDriftLine
} from '../scripts/swarm-entry-drift.mjs';

describe('swarm-entry-drift.mjs', () => {
  let tempDir;
  let repoDir;
  let entryDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'swarm-drift-'));
    repoDir = join(tempDir, 'repo');
    entryDir = join(tempDir, 'entry');
    mkdirSync(join(repoDir, 'scripts'), { recursive: true });
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(join(repoDir, 'scripts', 'swarm-cli.sh'), '#!/bin/sh\necho "repo version"\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('findEntrySwarmCandidates', () => {
    test('returns candidates including env var, ~/Code/entry/swarm, and ~/.local/bin/swarm', () => {
      const originalEnv = process.env.SWARM_ENTRYPOINT;
      process.env.SWARM_ENTRYPOINT = '/custom/path/swarm';
      try {
        const candidates = findEntrySwarmCandidates();
        assert.ok(candidates.includes('/custom/path/swarm'));
        assert.ok(candidates.some(p => p.endsWith('Code/entry/swarm')));
        assert.ok(candidates.some(p => p.endsWith('.local/bin/swarm')));
        assert.equal(candidates.length, 3);
      } finally {
        if (originalEnv) process.env.SWARM_ENTRYPOINT = originalEnv;
        else delete process.env.SWARM_ENTRYPOINT;
      }
    });

    test('filters out null/undefined when env var not set', () => {
      const originalEnv = process.env.SWARM_ENTRYPOINT;
      delete process.env.SWARM_ENTRYPOINT;
      try {
        const candidates = findEntrySwarmCandidates();
        assert.ok(!candidates.includes(null));
        assert.ok(!candidates.includes(undefined));
        assert.equal(candidates.length, 2);
      } finally {
        if (originalEnv) process.env.SWARM_ENTRYPOINT = originalEnv;
      }
    });
  });

  describe('checkEntrySwarmSync', () => {
    test('returns repo_copy_missing when repo copy does not exist', () => {
      const missingRepo = join(tempDir, 'missing-repo');
      const result = checkEntrySwarmSync({ repoDir: missingRepo });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'repo_copy_missing');
      assert.ok(result.repoCopy.endsWith('scripts/swarm-cli.sh'));
    });

    test('returns entrypoint_not_found when no entrypoint exists', () => {
      const result = checkEntrySwarmSync({ repoDir, entryPath: '/nonexistent/swarm' });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'entrypoint_not_found');
    });

    test('returns in_sync when files are byte-identical', () => {
      const entryPath = join(entryDir, 'swarm');
      writeFileSync(entryPath, '#!/bin/sh\necho "repo version"\n', { mode: 0o755 });
      const result = checkEntrySwarmSync({ repoDir, entryPath });
      assert.equal(result.ok, true);
      assert.equal(result.reason, 'in_sync');
      assert.equal(result.symlink, false);
    });

    test('returns drift when files differ', () => {
      const entryPath = join(entryDir, 'swarm');
      writeFileSync(entryPath, '#!/bin/sh\necho "different version"\n', { mode: 0o755 });
      const result = checkEntrySwarmSync({ repoDir, entryPath });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'drift');
    });

    test('detects symlink and reports in_sync_symlink', () => {
      const entryPath = join(entryDir, 'swarm');
      const repoCopy = join(repoDir, 'scripts', 'swarm-cli.sh');
      symlinkSync(repoCopy, entryPath);
      const result = checkEntrySwarmSync({ repoDir, entryPath });
      assert.equal(result.ok, true);
      assert.equal(result.reason, 'in_sync_symlink');
      assert.equal(result.symlink, true);
      assert.ok(result.symlinkTarget.endsWith('scripts/swarm-cli.sh'));
    });

    test('resolves symlink for entryReal', () => {
      const entryPath = join(entryDir, 'swarm');
      const repoCopy = join(repoDir, 'scripts', 'swarm-cli.sh');
      symlinkSync(repoCopy, entryPath);
      const result = checkEntrySwarmSync({ repoDir, entryPath });
      assert.equal(result.entryReal, resolve(entryPath));
    });

    test('uses findEntrySwarmCandidates when entryPath not provided', () => {
      const customEntry = join(tempDir, 'custom-entry');
      writeFileSync(customEntry, '#!/bin/sh\necho "repo version"\n', { mode: 0o755 });
      const originalEnv = process.env.SWARM_ENTRYPOINT;
      process.env.SWARM_ENTRYPOINT = customEntry;
      try {
        const result = checkEntrySwarmSync({ repoDir });
        assert.equal(result.ok, true);
        assert.equal(result.entryPath, customEntry);
      } finally {
        if (originalEnv) process.env.SWARM_ENTRYPOINT = originalEnv;
        else delete process.env.SWARM_ENTRYPOINT;
      }
    });

    test('picks first existing candidate when multiple exist', () => {
      const firstEntry = join(entryDir, 'swarm1');
      const secondEntry = join(entryDir, 'swarm2');
      writeFileSync(firstEntry, '#!/bin/sh\necho "repo version"\n', { mode: 0o755 });
      writeFileSync(secondEntry, '#!/bin/sh\necho "different"\n', { mode: 0o755 });
      const originalEnv = process.env.SWARM_ENTRYPOINT;
      process.env.SWARM_ENTRYPOINT = firstEntry;
      try {
        const result = checkEntrySwarmSync({ repoDir });
        assert.equal(result.ok, true);
        assert.equal(result.entryPath, firstEntry);
      } finally {
        if (originalEnv) process.env.SWARM_ENTRYPOINT = originalEnv;
        else delete process.env.SWARM_ENTRYPOINT;
      }
    });
  });

  describe('formatDriftLine', () => {
    test('formats in_sync with symlink', () => {
      const result = { ok: true, symlink: true, symlinkTarget: '/home/user/Code/multi-project-workspace/scripts/swarm-cli.sh', entryPath: '/home/user/Code/entry/swarm' };
      const line = formatDriftLine(result);
      assert.ok(line.includes('in_sync (symlink ->'));
      assert.ok(line.includes('/scripts/swarm-cli.sh'));
    });

    test('formats in_sync without symlink', () => {
      const result = { ok: true, symlink: false, entryPath: '/home/user/Code/entry/swarm' };
      const line = formatDriftLine(result);
      assert.equal(line, 'entrypointSync=in_sync (/home/user/Code/entry/swarm)');
    });

    test('formats repo_copy_missing', () => {
      const result = { ok: false, reason: 'repo_copy_missing', repoCopy: '/repo/scripts/swarm-cli.sh' };
      const line = formatDriftLine(result);
      assert.equal(line, 'entrypointSync=UNKNOWN (repo copy missing: /repo/scripts/swarm-cli.sh)');
    });

    test('formats entrypoint_not_found', () => {
      const result = { ok: false, reason: 'entrypoint_not_found' };
      const line = formatDriftLine(result);
      assert.equal(line, 'entrypointSync=UNKNOWN (no entry/swarm found)');
    });

    test('formats drift with fix hint', () => {
      const result = { ok: false, reason: 'drift', repoCopy: '/repo/scripts/swarm-cli.sh', entryPath: '/home/user/Code/entry/swarm' };
      const line = formatDriftLine(result);
      assert.ok(line.startsWith('entrypointSync=DRIFT'));
      assert.ok(line.includes('fix: cp scripts/swarm-cli.sh'));
    });
  });
});
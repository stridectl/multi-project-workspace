import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { runPet } from '../scripts/pet.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const petCli = join(repoRoot, 'scripts', 'pet.mjs');
const cleanEnv = { ...process.env, PET_OPENCODE_TEMP_ROOTS: '[]', PET_AGY_TEMP_ROOTS: '[]', PET_STATE_ROOT: '' };

function tmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pet-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('pet status / context', () => {
  test('status returns offline defaults and ignores configured roots', () => {
    const result = runPet(['status'], {
      PET_OPENCODE_TEMP_ROOTS: '["/tmp/should-not-be-used"]',
      PET_EXECUTION_ID: 'ignored',
    });

    assert.deepEqual(result.defaults, { opencodeRoots: [], agyRoots: [], stateRoot: '' });
    assert.equal(result.ready, true);
    assert.equal(result.network, false);
  });

  test('context builds a frozen envelope from camelCase flags', () => {
    const ctx = runPet(
      ['context', '--task', '146', '--execution', 'exec-1', '--toolRun', 'tool-1', '--agentRun', 'agent-1', '--session', 'sess-1'],
      {},
    );

    assert.deepEqual(
      [ctx.task_id, ctx.execution_id, ctx.tool_run_id, ctx.agent_run_id, ctx.session_id],
      [146, 'exec-1', 'tool-1', 'agent-1', 'sess-1'],
    );
    assert.equal(ctx.schema_version, '1.0.0');
    assert.ok(Object.isFrozen(ctx));
    assert.ok(!Number.isNaN(Date.parse(ctx.created_at)));
  });

  test('context falls back to env identity and rejects invalid identity', () => {
    const fromEnv = runPet(['context', '--task', '7'], {
      PET_EXECUTION_ID: 'e-env',
      PET_TOOL_RUN_ID: 't-env',
      PET_AGENT_RUN_ID: 'a-env',
      PET_SESSION_ID: 's-env',
    });
    assert.equal(fromEnv.execution_id, 'e-env');
    assert.equal(fromEnv.tool_run_id, 't-env');
    assert.equal(fromEnv.agent_run_id, 'a-env');
    assert.equal(fromEnv.session_id, 's-env');

    assert.throws(() => runPet(['context', '--task', '0'], {}), /execution_task_id_invalid/);
    assert.throws(() => runPet(['context', '--task', '1.5'], {}), /execution_task_id_invalid/);
    assert.throws(() => runPet(['context', '--task', '1'], {}), /execution_id_required/);
    assert.throws(() => runPet(['context', '--task', '1', '--execution', 'x'.repeat(300)], {}), /execution_id_required/);
  });
});

describe('pet discover', () => {
  test('discover returns metadata-only sorted entries and skips sensitive names', (t) => {
    const root = tmpDir(t);
    const opencode = join(root, 'opencode');
    const agy = join(root, 'agy');
    mkdirSync(opencode);
    mkdirSync(agy);
    writeFileSync(join(opencode, 'a.log'), 'hello');
    writeFileSync(join(opencode, '.env'), 'SECRET=1');
    writeFileSync(join(agy, 'b.log'), '0123456789');

    const result = runPet(['discover'], {
      PET_OPENCODE_TEMP_ROOTS: JSON.stringify([opencode]),
      PET_AGY_TEMP_ROOTS: JSON.stringify([agy]),
    });

    assert.deepEqual(result.opencode.map((e) => e.path), ['a.log']);
    assert.deepEqual(result.agy.map((e) => e.path), ['b.log']);
    const entry = result.opencode[0];
    assert.equal(entry.size_bytes, 5);
    assert.equal(entry.root, opencode);
    assert.equal('content' in entry, false);
    assert.ok(!Number.isNaN(Date.parse(entry.modified_at)));
  });

  test('discover rejects invalid root config and missing roots', (t) => {
    const root = tmpDir(t);
    assert.throws(() => runPet(['discover'], { PET_AGY_TEMP_ROOTS: 'not-json' }), /root_config_invalid/);
    assert.throws(
      () => runPet(['discover'], { PET_OPENCODE_TEMP_ROOTS: JSON.stringify([join(root, 'does-not-exist')]) }),
      /ENOENT/,
    );
  });

  test('discover rejects symlinked roots and symlinked entries', (t) => {
    const root = tmpDir(t);
    const outside = tmpDir(t);
    const linkRoot = join(root, 'link-root');
    const linkEntry = join(root, 'link-entry.log');
    mkdirSync(join(outside, 'real'));
    symlinkSync(join(outside, 'real'), linkRoot);
    symlinkSync(join(outside, 'outside.log'), linkEntry);
    writeFileSync(join(outside, 'outside.log'), 'x');

    assert.throws(() => runPet(['discover'], { PET_OPENCODE_TEMP_ROOTS: JSON.stringify([linkRoot]) }), /symlink_rejected/);
    assert.throws(() => runPet(['discover'], { PET_OPENCODE_TEMP_ROOTS: JSON.stringify([root]) }), /symlink_rejected/);
  });
});

describe('pet manifest / verify', () => {
  test('manifest is sorted, SHA-256 hashed, and verifies valid', (t) => {
    const root = tmpDir(t);
    writeFileSync(join(root, 'b.txt'), 'bravo');
    writeFileSync(join(root, 'a.txt'), 'alpha');

    const manifest = runPet(['manifest', '--root', root, '--paths', 'b.txt,a.txt']);

    assert.deepEqual(manifest.entries.map((e) => e.path), ['a.txt', 'b.txt']);
    assert.equal(manifest.algorithm, 'sha256');
    assert.equal(manifest.entries[0].sha256, createHash('sha256').update('alpha').digest('hex'));
    assert.equal(manifest.entries[0].size_bytes, 5);
    assert.deepEqual(runPet(['verify', '--root', root, '--manifest', manifestPath(root, manifest)]), { valid: true });
  });

  test('verify detects content tampering and manifest digest tampering', (t) => {
    const root = tmpDir(t);
    writeFileSync(join(root, 'a.txt'), 'alpha');
    const manifest = runPet(['manifest', '--root', root, '--paths', 'a.txt']);
    const file = manifestPath(root, manifest);

    writeFileSync(join(root, 'a.txt'), 'beta');
    assert.deepEqual(runPet(['verify', '--root', root, '--manifest', file]), {
      valid: false,
      reason: 'artifact_mismatch',
      path: 'a.txt',
    });

    const fresh = runPet(['manifest', '--root', root, '--paths', 'a.txt']);
    const digestFile = manifestPath(root, { ...fresh, manifest_sha256: '0'.repeat(64) });
    assert.deepEqual(runPet(['verify', '--root', root, '--manifest', digestFile]), {
      valid: false,
      reason: 'manifest_digest_mismatch',
    });
  });

  test('verify requires a manifest path', (t) => {
    const root = tmpDir(t);
    assert.throws(() => runPet(['verify', '--root', root], {}), /pet_input_path_required/);
  });

  test('reconcile returns a derived, sorted view without mutating tasks', (t) => {
    const root = tmpDir(t);
    const tasksFile = join(root, 'tasks.json');
    const eventsFile = join(root, 'events.json');
    const tasks = [
      { id: 2, status: 'done' },
      { id: 1, status: 'in_progress' },
    ];
    const events = [
      { task_id: 2, execution_id: 'e2', event_type: 'finished', evidence_ref: 'ref-2' },
      { task_id: 1, execution_id: 'e1', event_type: 'started' },
      { task_id: 9, execution_id: 'e9', event_type: 'started' },
    ];
    writeFileSync(tasksFile, JSON.stringify(tasks));
    writeFileSync(eventsFile, JSON.stringify(events));

    const view = runPet(['reconcile', '--tasks', tasksFile, '--events', eventsFile]);

    assert.deepEqual(view.map((r) => [r.task_id, r.execution_id, r.task_found, r.task_status]), [
      [1, 'e1', true, 'in_progress'],
      [2, 'e2', true, 'done'],
      [9, 'e9', false, null],
    ]);
    assert.equal(view[0].evidence_ref, null);
    assert.equal(view[1].evidence_ref, 'ref-2');
    assert.deepEqual(tasks, [
      { id: 2, status: 'done' },
      { id: 1, status: 'in_progress' },
    ]);
  });
});

describe('pet CLI entrypoint', () => {
  test('status exits 0 with offline JSON and unknown commands exit 2', () => {
    const ok = spawnSync(process.execPath, [petCli, 'status'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(ok.status, 0);
    assert.deepEqual(JSON.parse(ok.stdout), {
      ready: true,
      defaults: { opencodeRoots: [], agyRoots: [], stateRoot: '' },
      network: false,
    });

    const bad = spawnSync(process.execPath, [petCli, 'bogus'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.equal(bad.stderr, 'pet_command_unsupported:bogus\n');
  });

  test('manifest and verify work end-to-end through the CLI', (t) => {
    const root = tmpDir(t);
    writeFileSync(join(root, 'a.txt'), 'alpha');
    writeFileSync(join(root, 'b.txt'), 'bravo');

    const made = spawnSync(
      process.execPath,
      [petCli, 'manifest', '--root', root, '--paths', 'b.txt,a.txt'],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.equal(made.status, 0, made.stderr);
    const manifestPathFile = join(root, 'manifest.json');
    writeFileSync(manifestPathFile, made.stdout);
    assert.deepEqual(JSON.parse(made.stdout).entries.map((e) => e.path), ['a.txt', 'b.txt']);

    const verified = spawnSync(
      process.execPath,
      [petCli, 'verify', '--root', root, '--manifest', manifestPathFile],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.equal(verified.status, 0);
    assert.deepEqual(JSON.parse(verified.stdout), { valid: true });

    writeFileSync(join(root, 'a.txt'), 'tamper');
    const tampered = spawnSync(
      process.execPath,
      [petCli, 'verify', '--root', root, '--manifest', manifestPathFile],
      { encoding: 'utf8', env: cleanEnv },
    );
    assert.equal(tampered.status, 0);
    assert.deepEqual(JSON.parse(tampered.stdout), { valid: false, reason: 'artifact_mismatch', path: 'a.txt' });
  });
});

// Small helper so the unit-level manifest test reuses the exact same on-disk format.
function manifestPath(root, manifest) {
  const file = join(root, 'manifest.json');
  writeFileSync(file, JSON.stringify(manifest, null, 2));
  return file;
}
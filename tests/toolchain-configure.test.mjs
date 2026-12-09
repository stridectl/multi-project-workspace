import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { upsertManagedBlock } from '../apps/api/src/toolchain/configuration/configure-apply.js';
import { scanToolchain } from '../apps/api/src/toolchain/index.js';
import { loadToolchainEnvConfig } from '../apps/api/src/toolchain/configuration/env-config-loader.js';
import { generateToolchainPlan } from '../apps/api/src/toolchain/configuration/shell-config-generator.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'toolchain-configure.mjs');

const tempDirs = [];
function makeTempDir(prefix = 'toolchain-configure-test-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Deterministic child env: no inherited secrets/tokens leak into the plan, and
// discovery is pinned to a throwaway HOME so the suite touches no real config.
function childEnv(homeDir) {
  return { PATH: process.env.PATH, HOME: homeDir, LANG: 'C.UTF-8' };
}

function runCli(args, { cwd, homeDir }) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: childEnv(homeDir),
    timeout: 30000
  });
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

describe('toolchain-configure.mjs / CLI argument handling', () => {
  test('missing --target exits 2 with usage and creates nothing', () => {
    const dir = makeTempDir();
    const result = runCli([], { cwd: dir, homeDir: dir });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: node scripts\/toolchain-configure\.mjs --target/);
    assert.deepEqual(readdirSync(dir), []);
  });

  test('unknown --shell exits 2 and does not create the target', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const result = runCli(['--target', target, '--shell', 'fish'], { cwd: dir, homeDir: dir });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown shell snippet: fish/);
    assert.equal(existsSync(target), false);
  });
});

describe('toolchain-configure.mjs / dry run', () => {
  test('dry run reports the change but leaves the target untouched', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const original = '# my profile\n';
    writeFileSync(target, original);

    const result = runCli(['--target', target, '--shell', 'bash', '--json'], { cwd: dir, homeDir: dir });
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.schemaVersion, 'toolchain-configure/v1.0');
    assert.equal(parsed.mode, 'configure');
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.applied, false);
    assert.equal(parsed.changed, true);
    assert.equal(parsed.reason, 'authorization_required');
    assert.equal(parsed.backupPath, null);
    assert.equal(parsed.sha256Before, sha256(original));
    const plan = generateToolchainPlan(
      scanToolchain(),
      loadToolchainEnvConfig({ cwd: dir, env: {} })
    );
    assert.equal(parsed.sha256After, sha256(upsertManagedBlock(original, plan.snippets.bash)));
    assert.equal(readFileSync(target, 'utf8'), original);
    assert.ok(readdirSync(dir).includes('.bashrc'));
  });
});

describe('toolchain-configure.mjs / apply', () => {
  test('apply inserts exactly one managed block and backs up the original', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const original = '# my profile\nexport KEEP=1\n';
    writeFileSync(target, original);

    const result = runCli(['--target', target, '--shell', 'bash', '--apply', '--json'], {
      cwd: dir,
      homeDir: dir
    });
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.mode, 'configure');
    assert.equal(parsed.shell, 'bash');
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.applied, true);
    assert.equal(parsed.changed, true);
    assert.equal(parsed.targetPath, target);
    assert.equal(parsed.sha256Before, sha256(original));
    assert.ok(parsed.backupPath && existsSync(parsed.backupPath));
    assert.equal(readFileSync(parsed.backupPath, 'utf8'), original);
    assert.equal(parsed.sha256After, sha256(readFileSync(target, 'utf8')));

    const content = readFileSync(target, 'utf8');
    assert.equal(countOccurrences(content, '# >>> mpw-toolchain-managed >>>'), 1);
    assert.equal(countOccurrences(content, '# <<< mpw-toolchain-managed <<<'), 1);
    assert.ok(content.startsWith('# my profile\nexport KEEP=1\n'));
    assert.ok(content.includes('MPW Toolchain Environment Plan'));
    assert.ok(content.includes('export PATH='));
  });

  test('re-applying is idempotent: no duplicate block and no second backup', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    writeFileSync(target, '# my profile\n');

    const first = JSON.parse(execFileSync(process.execPath, [
      SCRIPT_PATH, '--target', target, '--apply', '--json'
    ], { encoding: 'utf8', env: childEnv(dir), cwd: dir }));
    assert.equal(first.applied, true);

    const before = readFileSync(target, 'utf8');
    const backupFiles = readdirSync(dir).filter((name) => name.endsWith('.mpw-backup-'));

    const second = runCli(['--target', target, '--apply', '--json'], { cwd: dir, homeDir: dir });
    assert.equal(second.status, 0);
    const parsed = JSON.parse(second.stdout);
    assert.equal(parsed.applied, false);
    assert.equal(parsed.changed, false);
    assert.equal(parsed.backupPath, null);
    assert.equal(readFileSync(target, 'utf8'), before);
    assert.equal(countOccurrences(readFileSync(target, 'utf8'), '# >>> mpw-toolchain-managed >>>'), 1);
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.mpw-backup-')).length, backupFiles.length);
  });
});

describe('toolchain-configure.mjs / restore', () => {
  test('restore writes the backup content back and reports its hash', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const original = '# my profile\n';
    writeFileSync(target, original);

    const applied = JSON.parse(execFileSync(process.execPath, [
      SCRIPT_PATH, '--target', target, '--apply', '--json'
    ], { encoding: 'utf8', env: childEnv(dir), cwd: dir }));
    assert.equal(applied.applied, true);

    writeFileSync(target, 'corrupted profile\n');

    const result = runCli(['--target', target, '--restore', applied.backupPath, '--apply', '--json'], {
      cwd: dir,
      homeDir: dir
    });
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.mode, 'restore');
    assert.equal(parsed.restored, true);
    assert.equal(parsed.targetPath, target);
    assert.equal(parsed.backupPath, applied.backupPath);
    assert.equal(parsed.sha256Restored, sha256(original));
    assert.equal(readFileSync(target, 'utf8'), original);
  });

  test('restore without --apply is refused and leaves the target untouched', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const original = '# my profile\n';
    writeFileSync(target, original);

    const result = runCli(['--target', target, '--restore', path.join(dir, 'missing-backup')], {
      cwd: dir,
      homeDir: dir
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TOOLCHAIN_RESTORE_AUTHORIZATION_REQUIRED/);
    assert.equal(readFileSync(target, 'utf8'), original);
  });

  test('restore with a nonexistent backup fails without modifying the target', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.bashrc');
    const original = '# my profile\n';
    writeFileSync(target, original);
    const backup = path.join(dir, 'does-not-exist.mpw-backup-0');

    const result = runCli(['--target', target, '--restore', backup, '--apply'], {
      cwd: dir,
      homeDir: dir
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TOOLCHAIN_RESTORE_BACKUP_NOT_FOUND/);
    assert.equal(readFileSync(target, 'utf8'), original);
  });
});

describe('toolchain-configure.mjs / dotenv shell', () => {
  test('dotenv applies only allowlisted keys and never emits secrets', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.env.local');
    writeFileSync(path.join(dir, '.env'), [
      'NVM_DIR=/opt/nvm',
      'OPENCODE_BIN=/usr/bin/opencode',
      'SECRET_TOKEN=super-secret-value',
      'DATABASE_URL=postgres://example/db'
    ].join('\n') + '\n');

    const result = runCli(['--target', target, '--shell', 'dotenv', '--apply', '--json'], {
      cwd: dir,
      homeDir: dir
    });
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.shell, 'dotenv');
    assert.equal(parsed.applied, true);

    const content = readFileSync(target, 'utf8');
    assert.ok(content.includes('# MPW Portable Toolchain .env Proposal'));
    assert.ok(content.includes('NVM_DIR=/opt/nvm'));
    assert.ok(content.includes('OPENCODE_BIN=/usr/bin/opencode'));
    assert.ok(!content.includes('SECRET_TOKEN'));
    assert.ok(!content.includes('super-secret-value'));
    assert.ok(!content.includes('DATABASE_URL'));
    assert.equal(countOccurrences(content, '# >>> mpw-toolchain-managed >>>'), 1);
  });

  test('omitting --shell defaults to the dotenv snippet', () => {
    const dir = makeTempDir();
    const target = path.join(dir, '.env');
    writeFileSync(path.join(dir, '.env'), 'NVM_DIR=/opt/nvm\n');

    const result = runCli(['--target', target, '--apply'], { cwd: dir, homeDir: dir });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Toolchain Configure: mode=configure applied=true target=/);
    const content = readFileSync(target, 'utf8');
    assert.ok(content.includes('NVM_DIR=/opt/nvm'));
    assert.ok(content.includes('# MPW Portable Toolchain .env Proposal'));
    assert.ok(!content.includes('MPW Toolchain Environment Plan (bash'));
  });
});
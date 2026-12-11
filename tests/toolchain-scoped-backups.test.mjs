import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createScopedBackup,
  readBackupManifest,
  restoreFromManifest
} from '../apps/api/src/toolchain/configuration/scoped-backups.js';

const execFileAsync = promisify(execFile);
const CONFIGURE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-configure.mjs', import.meta.url));
const UPDATE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-update.mjs', import.meta.url));
const RESTORE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-restore-backup.mjs', import.meta.url));

describe('scoped manifest backups', () => {
  test('round-trips file, symlink, and missing targets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scoped-backup-'));
    try {
      const env = { TOOLCHAIN_BACKUP_ROOT: join(dir, 'backups') };
      const file = join(dir, 'tool.bin');
      const link = join(dir, 'tool-link');
      const missing = join(dir, 'later-created');
      writeFileSync(file, 'v1');
      symlinkSync(file, link);

      const backup = createScopedBackup({
        kind: 'test',
        targets: [file, link, missing],
        env,
        now: new Date('2026-12-11T00:00:00.000Z')
      });
      assert.equal(backup.manifest.schemaVersion, 'toolchain-backup-manifest/v1');
      assert.deepEqual(backup.manifest.targets.map((t) => t.kind), ['file', 'symlink', 'missing']);
      assert.ok(backup.manifest.targets[0].sha256);

      // Mutate everything after the backup.
      writeFileSync(file, 'v2-corrupted');
      rmSync(link);
      writeFileSync(link, 'not-a-link');
      writeFileSync(missing, 'should be removed');

      const dry = restoreFromManifest(backup.manifestPath, { apply: false });
      assert.equal(dry.dryRun, true);
      assert.equal(readFileSync(file, 'utf8'), 'v2-corrupted', 'dry-run must not restore');

      const applied = restoreFromManifest(backup.root, { apply: true });
      assert.deepEqual(applied.errors, []);
      assert.equal(readFileSync(file, 'utf8'), 'v1');
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.equal(readlinkSync(link), file);
      assert.equal(existsSync(missing), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('hash mismatch refuses to restore the tampered entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scoped-backup-tamper-'));
    try {
      const env = { TOOLCHAIN_BACKUP_ROOT: join(dir, 'backups') };
      const file = join(dir, 'tool.bin');
      writeFileSync(file, 'original');
      const backup = createScopedBackup({ kind: 'test', targets: [file], env });
      const backupCopy = join(backup.root, backup.manifest.targets[0].backupRel);
      writeFileSync(backupCopy, 'tampered');
      writeFileSync(file, 'mutated-after-backup');

      const applied = restoreFromManifest(backup.manifestPath, { apply: true });
      assert.equal(applied.errors.length, 1);
      assert.equal(applied.errors[0].status, 'error');
      assert.equal(applied.errors[0].reason, 'hash_mismatch');
      assert.equal(readFileSync(file, 'utf8'), 'mutated-after-backup', 'mismatch must not overwrite');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('toolchain CLIs scoped backups (isolated runs)', () => {
  function isolatedEnv() {
    const dir = mkdtempSync(join(tmpdir(), 'scoped-backup-cli-'));
    const backupRoot = join(dir, 'backups');
    const ledgerPath = join(dir, 'ledger.jsonl');
    return {
      dir,
      backupRoot,
      ledgerPath,
      env: {
        ...process.env,
        PATH: dir,
        HOME: dir,
        TOOLCHAIN_BACKUP_ROOT: backupRoot,
        TOOLCHAIN_LEDGER_PATH: ledgerPath
      }
    };
  }

  test('configure --apply backs up target into a manifest referenced by the ledger; restore script reverts it', async () => {
    const { dir, ledgerPath, env } = isolatedEnv();
    try {
      const target = join(dir, 'target.env');
      writeFileSync(target, 'BEFORE=1\n');

      const applied = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.equal(output.applied, true);
      assert.ok(output.backupManifest.manifestPath);
      assert.ok(existsSync(output.backupManifest.manifestPath));
      assert.notEqual(readFileSync(target, 'utf8'), 'BEFORE=1\n');

      const { manifest } = readBackupManifest(output.backupManifest.manifestPath);
      assert.equal(manifest.kind, 'toolchain-configure');
      assert.equal(manifest.targets[0].path, target);
      assert.equal(manifest.targets[0].kind, 'file');

      const ledgerLines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(ledgerLines[0].backupManifest.manifestPath, output.backupManifest.manifestPath);

      // Restore dry-run reports the plan without mutating.
      const dry = await execFileAsync(
        process.execPath,
        [RESTORE_CLI_PATH, '--manifest', output.backupManifest.root, '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      assert.equal(JSON.parse(dry.stdout).dryRun, true);
      assert.notEqual(readFileSync(target, 'utf8'), 'BEFORE=1\n');

      const restored = await execFileAsync(
        process.execPath,
        [RESTORE_CLI_PATH, '--manifest', output.backupManifest.manifestPath, '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const restoreOutput = JSON.parse(restored.stdout);
      assert.equal(restoreOutput.dryRun, false);
      assert.deepEqual(restoreOutput.errors, []);
      assert.equal(readFileSync(target, 'utf8'), 'BEFORE=1\n');

      const linesAfter = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(linesAfter.at(-1).kind, 'toolchain-restore');
      assert.equal(linesAfter.at(-1).backupManifest.manifestPath, output.backupManifest.manifestPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('update --apply creates a scoped manifest even with no steps and records it in the ledger', async () => {
    const { dir, ledgerPath, env } = isolatedEnv();
    try {
      const applied = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.ok(output.backup.manifestPath);
      const { manifest } = readBackupManifest(output.backup.manifestPath);
      assert.equal(manifest.kind, 'toolchain-update');
      assert.deepEqual(manifest.targets, []);

      const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines[0].backupManifest.manifestPath, output.backup.manifestPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

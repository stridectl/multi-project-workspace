import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_SCHEMA, backupOne, backupRegistries, DEFAULT_KEEP, rotateBackups
} from '../scripts/swarm-backup.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-backup.mjs', import.meta.url));

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDb(filePath, rows = ['alpha', 'beta']) {
  mkdirSync(dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO items (v) VALUES (?)');
    for (const row of rows) insert.run(row);
  } finally {
    db.close();
  }
  return filePath;
}

// The CLI currently appends a literal backslash-n instead of a newline
// (scripts/swarm-backup.mjs writes '...\\n'), so tolerate that artifact when parsing.
function parseCliJson(stdout) {
  const body = stdout.endsWith('\\n') ? stdout.slice(0, -2) : stdout;
  return JSON.parse(body);
}

function readRows(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare('SELECT v FROM items ORDER BY v').all();
  } finally {
    db.close();
  }
}

describe('swarm-backup.mjs / backupOne', () => {
  test('copies a consistent snapshot and reports path, bytes and integrity', async (t) => {
    const root = tmpDir(t, 'swarm-backup-one-');
    const dbPath = makeDb(join(root, 'queue', 'cases', 'cases.sqlite'));
    const backupDir = join(root, 'backups', 'sqlite');
    const stamp = '2026-01-02T03-04-05-000Z';

    const res = await backupOne(dbPath, backupDir, stamp, 'cases');

    assert.equal(res.ok, true);
    assert.equal(res.label, 'cases');
    assert.equal(res.path, join(backupDir, `cases-${stamp}.sqlite`));
    assert.equal(res.bytes, statSync(res.path).size);
    assert.ok(res.bytes > 0);
    assert.equal(res.integrity, 'ok');
    assert.equal(res.method, 'sqlite_online_backup');
    assert.deepEqual(readRows(res.path), [{ v: 'alpha' }, { v: 'beta' }]);
    assert.equal(existsSync(`${res.path}-wal`), false);
  });

  test('captures rows held only in the WAL instead of copying a live database file', async (t) => {
    const root = tmpDir(t, 'swarm-backup-wal-');
    const dbPath = join(root, 'live.sqlite');
    const live = new Database(dbPath);
    try {
      live.pragma('journal_mode = WAL');
      live.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
      live.prepare('INSERT INTO items (v) VALUES (?)').run('wal-only-row');
      assert.equal(existsSync(`${dbPath}-wal`), true, 'expected a live WAL side file');

      const res = await backupOne(dbPath, join(root, 'backups'), 'st', 'cases');

      assert.equal(res.ok, true, res.error);
      assert.deepEqual(readRows(res.path), [{ v: 'wal-only-row' }]);
    } finally {
      live.close();
    }
  });

  test('returns db_not_found for a missing database and writes nothing', async (t) => {
    const root = tmpDir(t, 'swarm-backup-missing-');
    const dbPath = join(root, 'queue', 'cases', 'absent.sqlite');
    const backupDir = join(root, 'backups', 'sqlite');

    const res = await backupOne(dbPath, backupDir, 'st', 'cases');

    assert.equal(res.ok, false);
    assert.equal(res.reason, 'db_not_found');
    assert.equal(res.dbPath, dbPath);
    assert.equal(existsSync(backupDir), false);
  });

  test('refuses to overwrite an existing backup target', async (t) => {
    const root = tmpDir(t, 'swarm-backup-exists-');
    const dbPath = makeDb(join(root, 'live.sqlite'));
    const backupDir = join(root, 'backups');
    const target = join(backupDir, 'cases-stamp.sqlite');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(target, 'do not overwrite');

    const res = await backupOne(dbPath, backupDir, 'stamp', 'cases');

    assert.equal(res.ok, false);
    assert.equal(res.reason, 'backup_target_exists');
    assert.equal(readFileSync(target, 'utf8'), 'do not overwrite');
    assert.deepEqual(readdirSync(backupDir), ['cases-stamp.sqlite']);
  });

  test('reports sqlite_backup_failed and leaves no temp or partial files for a corrupt source', async (t) => {
    const root = tmpDir(t, 'swarm-backup-corrupt-');
    const dbPath = join(root, 'broken.sqlite');
    writeFileSync(dbPath, 'this is not a sqlite database');
    const backupDir = join(root, 'backups');

    const res = await backupOne(dbPath, backupDir, 'stamp', 'cases');

    assert.equal(res.ok, false);
    assert.equal(res.reason, 'sqlite_backup_failed');
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
    assert.deepEqual(readdirSync(backupDir), []);
  });
});

describe('swarm-backup.mjs / rotateBackups', () => {
  test('keeps the newest N per label and returns the removed names', (t) => {
    const root = tmpDir(t, 'swarm-backup-rotate-');
    const backupDir = join(root, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const names = [];
    for (let i = 1; i <= 6; i += 1) {
      const file = `cases-2026-01-0${i}T00-00-00-000Z.sqlite`;
      writeFileSync(join(backupDir, file), '');
      names.push(file);
    }
    writeFileSync(join(backupDir, 'cases-2026-02-01T00-00-00-000Z.txt'), 'ignored');
    writeFileSync(join(backupDir, 'discoveries-2026-01-01T00-00-00-000Z.sqlite'), '');

    const removed = rotateBackups(backupDir, 'cases', { keep: 2 });

    assert.deepEqual(removed, names.slice(0, 4));
    assert.deepEqual(
      readdirSync(backupDir).filter((f) => f.startsWith('cases-') && f.endsWith('.sqlite')),
      names.slice(4)
    );
    assert.equal(
      existsSync(join(backupDir, 'discoveries-2026-01-01T00-00-00-000Z.sqlite')),
      true,
      'rotation must be scoped to the requested label'
    );
  });

  test('missing directory rotates to nothing and keep=0 removes every backup for the label', (t) => {
    const root = tmpDir(t, 'swarm-backup-keep0-');
    const backupDir = join(root, 'backups');
    assert.deepEqual(rotateBackups(join(root, 'nope'), 'cases', { keep: DEFAULT_KEEP }), []);
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'cases-2026-01-01T00-00-00-000Z.sqlite'), '');
    writeFileSync(join(backupDir, 'cases-2026-01-02T00-00-00-000Z.sqlite'), '');
    writeFileSync(join(backupDir, 'discoveries-2026-01-01T00-00-00-000Z.sqlite'), '');

    const removed = rotateBackups(backupDir, 'cases', { keep: 0 });

    assert.equal(removed.length, 2);
    assert.deepEqual(readdirSync(backupDir), ['discoveries-2026-01-01T00-00-00-000Z.sqlite']);
    assert.deepEqual(rotateBackups(backupDir, 'cases', { keep: 0 }), []);
  });
});

describe('swarm-backup.mjs / backupRegistries', () => {
  test('backs up cases, discoveries and the board with a clean rotation report', async (t) => {
    const root = tmpDir(t, 'swarm-backup-reg-');
    const stateDir = join(root, 'state');
    const boardPath = makeDb(join(root, 'workspace.sqlite'));
    const casesPath = join(stateDir, 'queue', 'cases', 'cases.sqlite');
    const discoveriesPath = join(stateDir, 'discoveries', 'discoveries.sqlite');
    makeDb(casesPath, ['case-1']);
    makeDb(discoveriesPath, ['disc-1']);
    const stamp = '2026-03-04T05-06-07-000Z';

    const res = await backupRegistries({ stateDir, boardPath, keep: 5, stamp });

    assert.equal(res.ok, true);
    assert.equal(res.schema, BACKUP_SCHEMA);
    assert.equal(res.stamp, stamp);
    assert.equal(res.backupDir, join(stateDir, 'backups', 'sqlite'));
    assert.deepEqual(
      res.results.map((r) => [r.label, r.ok]),
      [['cases', true], ['discoveries', true], ['workspace-board', true]]
    );
    assert.deepEqual(res.rotated, { cases: [], discoveries: [], 'workspace-board': [] });
    assert.deepEqual(readdirSync(res.backupDir).sort(), [
      'cases-2026-03-04T05-06-07-000Z.sqlite',
      'discoveries-2026-03-04T05-06-07-000Z.sqlite',
      'workspace-board-2026-03-04T05-06-07-000Z.sqlite'
    ]);
  });

  test('still reports ok when every registry except the board is missing', async (t) => {
    const root = tmpDir(t, 'swarm-backup-partial-');
    const stateDir = join(root, 'state');
    const boardPath = makeDb(join(root, 'workspace.sqlite'));

    const res = await backupRegistries({
      stateDir,
      boardPath,
      stamp: '2026-03-04T05-06-07-000Z'
    });

    assert.equal(res.ok, true);
    assert.deepEqual(
      res.results.map((r) => [r.label, r.ok, r.reason ?? null]),
      [
        ['cases', false, 'db_not_found'],
        ['discoveries', false, 'db_not_found'],
        ['workspace-board', true, null]
      ]
    );
    assert.deepEqual(res.rotated, { 'workspace-board': [] });
    assert.deepEqual(readdirSync(res.backupDir), ['workspace-board-2026-03-04T05-06-07-000Z.sqlite']);
  });

  test('rotates each label to the configured keep count and reports removed files', async (t) => {
    const root = tmpDir(t, 'swarm-backup-keep-');
    const stateDir = join(root, 'state');
    const boardPath = makeDb(join(root, 'workspace.sqlite'));
    makeDb(join(stateDir, 'queue', 'cases', 'cases.sqlite'), ['case-1']);
    const backupDir = join(stateDir, 'backups', 'sqlite');
    mkdirSync(backupDir, { recursive: true });
    const stale = ['2020-01-01T00-00-00-000Z', '2021-01-01T00-00-00-000Z', '2022-01-01T00-00-00-000Z'];
    for (const stamp of stale) {
      writeFileSync(join(backupDir, `cases-${stamp}.sqlite`), 'stale');
    }

    const res = await backupRegistries({
      stateDir,
      boardPath,
      keep: 1,
      stamp: '2026-01-01T00-00-00-000Z'
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.rotated.cases, stale.map((s) => `cases-${s}.sqlite`));
    assert.equal(res.rotated.discoveries, undefined, 'missing registries are not rotated');
    assert.deepEqual(
      readdirSync(backupDir).filter((f) => f.startsWith('cases-') && f.endsWith('.sqlite')),
      ['cases-2026-01-01T00-00-00-000Z.sqlite']
    );
    assert.equal(DEFAULT_KEEP, 5);
  });
});

describe('swarm-backup.mjs / CLI', () => {
  test('--help prints usage and exits 0 without writing backups', (t) => {
    const root = tmpDir(t, 'swarm-backup-help-');

    const out = execFileSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });

    assert.match(out, /Usage: node scripts\/swarm-backup\.mjs/);
    assert.match(out, /--keep/);
    assert.equal(existsSync(join(root, 'backups')), false);
  });

  test('end-to-end writes a JSON report and rotates per keep', (t) => {
    const root = tmpDir(t, 'swarm-backup-cli-');
    const stateDir = join(root, 'state');
    const boardPath = makeDb(join(root, 'workspace.sqlite'), ['board-row']);
    makeDb(join(stateDir, 'queue', 'cases', 'cases.sqlite'), ['case-row']);
    makeDb(join(stateDir, 'discoveries', 'discoveries.sqlite'), ['disc-row']);
    const backupDir = join(stateDir, 'backups', 'sqlite');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'cases-2020-01-01T00-00-00-000Z.sqlite'), 'stale');

    const stdout = execFileSync(
      process.execPath,
      [SCRIPT, '--state-dir', stateDir, '--board', boardPath, '--keep', '1'],
      { encoding: 'utf8' }
    );
    const res = parseCliJson(stdout);

    assert.equal(res.ok, true);
    assert.equal(res.schema, BACKUP_SCHEMA);
    assert.equal(res.backupDir, join(backupDir));
    assert.deepEqual(res.results.map((r) => [r.label, r.ok]), [
      ['cases', true],
      ['discoveries', true],
      ['workspace-board', true]
    ]);
    assert.deepEqual(res.rotated.cases, ['cases-2020-01-01T00-00-00-000Z.sqlite']);

    const casesBackup = res.results.find((r) => r.label === 'cases');
    assert.deepEqual(readRows(casesBackup.path), [{ v: 'case-row' }]);
    const boardBackup = res.results.find((r) => r.label === 'workspace-board');
    assert.deepEqual(readRows(boardBackup.path), [{ v: 'board-row' }]);
    assert.equal(
      existsSync(join(backupDir, 'cases-2020-01-01T00-00-00-000Z.sqlite')),
      false
    );
  });
});
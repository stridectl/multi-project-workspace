import Database from 'better-sqlite3'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupOne, rotateBackups, backupRegistries } from '../../../scripts/swarm-backup.mjs'

function createDb(file, value = 'ok') {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare('INSERT INTO records (value) VALUES (?)').run(value)
  return db
}

test('#302: backupOne uses SQLite online backup, preserves committed WAL rows, and verifies integrity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-one-'))
  try {
    const dbPath = join(dir, 'cases.sqlite')
    const db = createDb(dbPath, 'wal-committed')
    const backupDir = join(dir, 'backups')
    const res = await backupOne(dbPath, backupDir, 'STAMP', 'cases')
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.method, 'sqlite_online_backup')
    assert.equal(res.integrity, 'ok')
    assert.ok(existsSync(res.path))
    const verify = new Database(res.path, { readonly: true })
    assert.equal(verify.pragma('integrity_check', { simple: true }), 'ok')
    assert.equal(verify.prepare('SELECT value FROM records ORDER BY id DESC LIMIT 1').get().value, 'wal-committed')
    verify.close()
    assert.ok(!existsSync(res.path + '.tmp'))
    const missing = await backupOne(join(dir, 'nope.sqlite'), backupDir, 'STAMP', 'cases')
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'db_not_found')
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#302: rotateBackups keeps the newest N per label', () => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-rotate-'))
  try {
    for (const name of ['cases-a.sqlite', 'cases-b.sqlite', 'cases-c.sqlite', 'workspace-board-x.sqlite']) {
      const db = createDb(join(dir, name))
      db.close()
    }
    const removed = rotateBackups(dir, 'cases', { keep: 2 })
    assert.deepEqual(removed, ['cases-a.sqlite'])
    const left = readdirSync(dir).sort()
    assert.deepEqual(left, ['cases-b.sqlite', 'cases-c.sqlite', 'workspace-board-x.sqlite'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#302: backupRegistries resolves cases directory from state layout and retains backups/sqlite destination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'backup-reg-'))
  const previousLayout = process.env.SWARM_STATE_LAYOUT
  process.env.SWARM_STATE_LAYOUT = 'legacy'
  try {
    mkdirSync(join(root, 'queue', 'cases'), { recursive: true })
    mkdirSync(join(root, 'discoveries'), { recursive: true })
    const cases = createDb(join(root, 'queue', 'cases', 'cases.sqlite'), 'case-row')
    const discoveries = createDb(join(root, 'discoveries', 'discoveries.sqlite'), 'disc-row')
    const board = createDb(join(root, 'board.sqlite'), 'board-row')
    const res = await backupRegistries({ stateDir: root, boardPath: join(root, 'board.sqlite'), stamp: 'S1' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.results.length, 3)
    assert.ok(res.results.every((r) => r.ok))
    assert.ok(res.results.every((r) => r.integrity === 'ok'))
    assert.ok(existsSync(join(root, 'backups', 'sqlite', 'cases-S1.sqlite')))
    assert.ok(existsSync(join(root, 'backups', 'sqlite', 'discoveries-S1.sqlite')))
    assert.ok(existsSync(join(root, 'backups', 'sqlite', 'workspace-board-S1.sqlite')))
    const copied = new Database(join(root, 'backups', 'sqlite', 'cases-S1.sqlite'), { readonly: true })
    assert.equal(copied.prepare('SELECT value FROM records ORDER BY id DESC LIMIT 1').get().value, 'case-row')
    copied.close()
    const partial = await backupRegistries({ stateDir: root, boardPath: join(root, 'missing.sqlite'), stamp: 'S2' })
    assert.equal(partial.ok, true, 'missing board is reported, not fatal')
    assert.equal(partial.results.find((r) => r.label === 'workspace-board').reason, 'db_not_found')
    cases.close()
    discoveries.close()
    board.close()
  } finally {
    if (previousLayout === undefined) delete process.env.SWARM_STATE_LAYOUT
    else process.env.SWARM_STATE_LAYOUT = previousLayout
    rmSync(root, { recursive: true, force: true })
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspectSqliteReadOnly } from '../scripts/read-only-sqlite.mjs'

test('read-only SQLite inspection checks integrity without modifying the database or creating sidecars', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-readonly-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sample.sqlite')
  const writer = new DatabaseSync(file)
  writer.exec('CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES (\'safe\')')
  writer.close()
  const beforeHash = createHash('sha256').update(readFileSync(file)).digest('hex')
  const beforeMtime = statSync(file).mtimeMs
  const db = inspectSqliteReadOnly(file, DatabaseSync)
  try {
    assert.equal(db.prepare('SELECT value FROM sample').get().value, 'safe')
    assert.throws(() => db.exec('INSERT INTO sample VALUES (\'blocked\')'))
  } finally {
    db.close()
  }
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), beforeHash)
  assert.equal(statSync(file).mtimeMs, beforeMtime)
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(file + suffix), false)
})


test('read-only SQLite inspection refuses WAL-mode databases before creating or touching sidecars', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-readonly-wal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'wal.sqlite')
  const writer = new DatabaseSync(file)
  assert.equal(writer.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal')
  writer.exec('CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES (\'wal-safe\')')
  writer.close()
  assert.throws(() => inspectSqliteReadOnly(file, DatabaseSync), /sqlite_wal_mode_readonly_inspection_unsupported/)
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(file + suffix), false)
})


test('read-only SQLite inspection does not create a missing database', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-readonly-missing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'missing.sqlite')
  assert.throws(() => inspectSqliteReadOnly(file, DatabaseSync), /ENOENT/)
  assert.equal(existsSync(file), false)
})

test('read-only SQLite inspection refuses existing sidecars without changing them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-readonly-sidecar-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sample.sqlite')
  const writer = new DatabaseSync(file)
  writer.exec('CREATE TABLE sample (value TEXT)')
  writer.close()
  const wal = file + '-wal'
  const sidecarBytes = Buffer.from('preserve-existing-sidecar')
  writeFileSync(wal, sidecarBytes)
  const before = readFileSync(wal)
  assert.throws(() => inspectSqliteReadOnly(file, DatabaseSync), /sqlite_sidecar_present_readonly_inspection_refused/)
  assert.deepEqual(readFileSync(wal), before)
})

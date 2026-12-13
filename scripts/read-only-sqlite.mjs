import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'

/** Open an existing SQLite database without write capability or sidecar creation. */
export function inspectSqliteReadOnly(databasePath, DatabaseSync) {
  if (typeof DatabaseSync !== 'function') throw new TypeError('DatabaseSync_constructor_required')
  const target = resolve(databasePath)
  const stat = lstatSync(target)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('sqlite_target_must_be_regular_file')
  // SQLite read-only mode can still create -shm when opening a WAL-mode DB.
  // Refuse WAL-format files and pre-existing sidecars rather than risk touching them.
  const header = Buffer.alloc(100)
  const headerFd = openSync(target, 'r')
  let headerBytes
  try { headerBytes = readSync(headerFd, header, 0, header.length, 0) } finally { closeSync(headerFd) }
  if (headerBytes < 100 || header.toString('binary', 0, 16) !== 'SQLite format 3\u0000') {
    throw new Error('sqlite_database_header_invalid')
  }
  if (header[18] === 2 || header[19] === 2) {
    throw new Error('sqlite_wal_mode_readonly_inspection_unsupported')
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(target + suffix)) throw new Error('sqlite_sidecar_present_readonly_inspection_refused')
  }
  const db = new DatabaseSync(target, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON')
    const result = db.prepare('PRAGMA integrity_check').all()
    if (result.length !== 1 || Object.values(result[0] || {})[0] !== 'ok') {
      throw new Error('sqlite_integrity_check_failed')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

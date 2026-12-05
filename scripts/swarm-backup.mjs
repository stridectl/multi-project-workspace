#!/usr/bin/env node
/**
 * #302 — SQLite registry backups (edit safety).
 *
 * Online SQLite backup API snapshots the database's consistent logical contents,
 * including committed WAL state, into the separate retention-managed backups/sqlite
 * destination. This path is deliberately outside the F4 canonical-only resolver.
 */
import Database from 'better-sqlite3'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync,
  readdirSync, renameSync, statSync, unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { statePaths } from './swarm-state-paths.mjs'

export const BACKUP_SCHEMA = 'sqlite-registry-backup/v2'
export const DEFAULT_KEEP = 5

function fsyncDirectory(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function integrityCheck(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    const rows = db.pragma('integrity_check')
    return Array.isArray(rows) && rows.length === 1 && Object.values(rows[0])[0] === 'ok'
  } finally {
    db.close()
  }
}

/** Consistent online backup of one SQLite database; never copies a live WAL database file. */
export async function backupOne(dbPath, backupDir, stamp, label) {
  if (!dbPath || !existsSync(dbPath)) return { label, ok: false, reason: 'db_not_found', dbPath }
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const name = label + '-' + stamp + '.sqlite'
  const final = join(backupDir, name)
  if (existsSync(final)) return { label, ok: false, reason: 'backup_target_exists', dbPath, path: final }
  const tmp = join(backupDir, '.' + name + '.' + randomUUID() + '.tmp')
  let source = null
  try {
    source = new Database(dbPath, { readonly: true, fileMustExist: true })
    source.pragma('busy_timeout = 5000')
    await source.backup(tmp)
    source.close()
    source = null
    if (!existsSync(tmp) || statSync(tmp).size === 0) throw new Error('sqlite_backup_empty')
    if (!integrityCheck(tmp)) throw new Error('sqlite_backup_integrity_failed')
    let fd
    try {
      fd = openSync(tmp, 'r')
      fsyncSync(fd)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    if (existsSync(final)) throw Object.assign(new Error('backup_target_exists'), { code: 'EEXIST' })
    renameSync(tmp, final)
    fsyncDirectory(backupDir)
    return { label, ok: true, path: final, bytes: statSync(final).size, integrity: 'ok', method: 'sqlite_online_backup' }
  } catch (error) {
    if (source) {
      try { source.close() } catch {}
    }
    try { unlinkSync(tmp) } catch {}
    return { label, ok: false, reason: error?.code === 'EEXIST' ? 'backup_target_exists' : 'sqlite_backup_failed', error: error?.message || String(error), dbPath }
  }
}

/** Rotate old backups: keep the newest N files per label. */
export function rotateBackups(backupDir, label, { keep = DEFAULT_KEEP } = {}) {
  if (!existsSync(backupDir)) return []
  const prefix = label + '-'
  const files = readdirSync(backupDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.sqlite'))
    .sort()
  return files.slice(0, Math.max(0, files.length - keep)).map((file) => {
    unlinkSync(join(backupDir, file))
    return file
  })
}

export async function backupRegistries({
  stateDir = statePaths().root,
  boardPath = join(process.cwd(), 'apps', 'api', 'data', 'workspace.sqlite'),
  backupDir = join(stateDir, 'backups', 'sqlite'),
  keep = DEFAULT_KEEP,
  stamp = new Date().toISOString().replace(/[:.]/g, '-')
} = {}) {
  const paths = statePaths({ ...process.env, SWARM_STATE_DIR: stateDir })
  const casesPath = join(paths.casesDir, 'cases.sqlite')
  const discoveriesPath = join(paths.discoveriesDir, 'discoveries.sqlite')
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const results = [
    await backupOne(casesPath, backupDir, stamp, 'cases'),
    await backupOne(discoveriesPath, backupDir, stamp, 'discoveries'),
    await backupOne(boardPath, backupDir, stamp, 'workspace-board')
  ]
  const rotated = {}
  for (const label of ['cases', 'discoveries', 'workspace-board']) {
    if (results.find((r) => r.label === label)?.ok) rotated[label] = rotateBackups(backupDir, label, { keep })
  }
  return { ok: results.every((r) => r.ok || r.reason === 'db_not_found'), schema: BACKUP_SCHEMA, stamp, backupDir, results, rotated }
}

const isMain = process.argv[1] && process.argv[1].endsWith('swarm-backup.mjs')

if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('Usage: node scripts/swarm-backup.mjs [--state-dir <dir>] [--board <path>] [--keep <n>] [--json]\\n')
    process.exit(0)
  }
  const opt = (flag, fb = null) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fb
  }
  const res = await backupRegistries({
    stateDir: opt('--state-dir') || undefined,
    boardPath: opt('--board') || undefined,
    keep: Number(opt('--keep')) || DEFAULT_KEEP
  })
  process.stdout.write(JSON.stringify(res) + '\\n')
}

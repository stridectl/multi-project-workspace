/**
 * SQLite-backed Discovery Registry for findings with no immediate options (0 options).
 * Mirrors `case-registry.js` storage guarantees:
 * - Strictly read-only reads (never creates DB or tables on read)
 * - Validates `id` and `kind === 'discovery'` on write
 * - Supports promotion/demotion across the Discovery <-> Case <-> Task trio
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'

export const DISCOVERY_DB_FILENAME = 'discoveries.sqlite'

export function defaultDiscoveryDir(env = process.env) {
  return join(statePaths(env).root, 'discoveries')
}

function dbPath(dir) {
  return join(dir || defaultDiscoveryDir(), DISCOVERY_DB_FILENAME)
}

function assertDiscoveryId(id) {
  const s = String(id || '').trim()
  if (!s || /[/\\]|\.\./.test(s)) {
    throw new Error(`invalid_discovery_id:${id}`)
  }
  return s
}

function openWritableDb(dir) {
  const targetDir = dir || defaultDiscoveryDir()
  mkdirSync(targetDir, { recursive: true })
  const db = new DatabaseSync(dbPath(targetDir))
  db.exec(`
    CREATE TABLE IF NOT EXISTS discoveries (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      priority TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  return db
}

function openReadOnlyDb(dir) {
  const file = dbPath(dir)
  if (!existsSync(file)) return null
  return new DatabaseSync(file, { readOnly: true })
}

export function readDiscoveries(dir = defaultDiscoveryDir()) {
  const db = openReadOnlyDb(dir)
  if (!db) return []
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='discoveries'").get()
    if (!table) return []
    const rows = db.prepare('SELECT payload FROM discoveries ORDER BY updated_at DESC, id ASC').all()
    return rows.map((r) => JSON.parse(r.payload))
  } finally {
    db.close()
  }
}

export function getDiscovery(dir = defaultDiscoveryDir(), id) {
  const safeId = assertDiscoveryId(id)
  const db = openReadOnlyDb(dir)
  if (!db) return null
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='discoveries'").get()
    if (!table) return null
    const row = db.prepare('SELECT payload FROM discoveries WHERE id = ?').get(safeId)
    return row ? JSON.parse(row.payload) : null
  } finally {
    db.close()
  }
}

export function writeDiscovery(dir = defaultDiscoveryDir(), item) {
  if (!item || typeof item !== 'object') {
    throw new Error('invalid_discovery_payload')
  }
  const safeId = assertDiscoveryId(item.id)
  if (item.kind !== 'discovery') {
    throw new Error(`discovery_registry_requires_discovery_kind:${safeId}:${item.kind}`)
  }
  const now = new Date().toISOString()
  const record = {
    ...item,
    id: safeId,
    state: item.state || 'open_discovery',
    priority: item.priority || 'P2',
    updatedAt: now
  }
  const db = openWritableDb(dir)
  try {
    db.prepare(`
      INSERT INTO discoveries (id, state, priority, payload, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state,
        priority = excluded.priority,
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `).run(record.id, record.state, record.priority, JSON.stringify(record), now)
  } finally {
    db.close()
  }
  return record
}

export function deleteDiscovery(dir = defaultDiscoveryDir(), id) {
  const safeId = assertDiscoveryId(id)
  const file = dbPath(dir)
  if (!existsSync(file)) return false
  const db = openWritableDb(dir)
  try {
    const res = db.prepare('DELETE FROM discoveries WHERE id = ?').run(safeId)
    return Number(res.changes || 0) > 0
  } finally {
    db.close()
  }
}

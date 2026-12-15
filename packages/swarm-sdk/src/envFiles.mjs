/**
 * Governed .env file access for the Secrets page (#459).
 *
 * Security invariants:
 * - Fixed server-side scope allowlist (workspace/apps/api/apps/web/apps/python
 *   relative to MPW_DIR); unknown scopes are rejected — no path traversal.
 * - Reads NEVER return secret values: key names + value lengths + short
 *   SHA-256 fingerprints only, values rendered as a fixed mask.
 * - Import is the only write path: line-based merge (comments preserved),
 *   atomic tmp+fsync+rename at mode 0600, timestamped backup under the
 *   state backups dir, and an audit line (key names only) appended to
 *   overnight/env-audit.jsonl. Values never enter logs/audit/responses.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  appendFileSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { resolveEnv } from './env.mjs'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'

export const ENV_SCOPES = Object.freeze({
  workspace: '.env',
  'apps/api': 'apps/api/.env',
  'apps/web': 'apps/web/.env',
  'apps/python': 'apps/python/.env'
})

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_IMPORT_BYTES = 65536
const MAX_IMPORT_KEYS = 200
const MASK = '••••••••'

export function resolveEnvFile(env, scope) {
  const rel = ENV_SCOPES[scope]
  if (!rel) return null
  return join(resolveEnv(env).MPW_DIR, rel)
}

function unquote(value) {
  const v = value.trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1)
  }
  return v
}

export function parseEnvContent(content) {
  const entries = new Map()
  for (const rawLine of String(content || '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eq = normalized.indexOf('=')
    if (eq <= 0) continue
    const key = normalized.slice(0, eq).trim()
    if (!KEY_RE.test(key)) continue
    entries.set(key, unquote(normalized.slice(eq + 1)))
  }
  return entries
}

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

export function listEnvFiles({ env = process.env } = {}) {
  const resolved = resolveEnv(env)
  return Object.entries(ENV_SCOPES).map(([scope, rel]) => {
    const file = join(resolved.MPW_DIR, rel)
    const exists = existsSync(file)
    return {
      scope,
      file: basename(file),
      exists,
      keyCount: exists ? parseEnvContent(readFileSync(file, 'utf8')).size : 0
    }
  })
}

export function readEnvFile({ env = process.env, scope } = {}) {
  const file = resolveEnvFile(env, scope)
  if (!file) return null
  if (!existsSync(file)) {
    return { scope, file: basename(file), exists: false, keys: [] }
  }
  const entries = parseEnvContent(readFileSync(file, 'utf8'))
  return {
    scope,
    file: basename(file),
    exists: true,
    keys: [...entries.entries()].map(([key, value]) => ({
      key,
      masked: MASK,
      length: value.length,
      fingerprint: fingerprint(value)
    }))
  }
}

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

export function importEnvFile({ env = process.env, scope, content, now = Date.now } = {}) {
  const file = resolveEnvFile(env, scope)
  if (!file) throw fail('unknown_scope', `unknown env scope: ${scope}`)
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_IMPORT_BYTES) {
    throw fail('invalid_import', `import content exceeds ${MAX_IMPORT_BYTES} bytes`)
  }
  for (const rawLine of String(content).split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eq = normalized.indexOf('=')
    if (eq > 0 && !KEY_RE.test(normalized.slice(0, eq).trim())) {
      throw fail('invalid_import', `invalid key in import content: ${normalized.slice(0, eq).trim()}`)
    }
  }
  const incoming = parseEnvContent(content)
  if (incoming.size === 0) throw fail('invalid_import', 'no valid KEY=VALUE lines in import content')
  if (incoming.size > MAX_IMPORT_KEYS) throw fail('invalid_import', `import exceeds ${MAX_IMPORT_KEYS} keys`)

  const paths = statePaths(env)
  const replaced = []
  const added = []
  let backupName = null
  let merged
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8')
    const lines = existing.split('\n')
    const seen = new Set()
    merged = lines.map((rawLine) => {
      const line = rawLine.trim()
      const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line
      const eq = normalized.indexOf('=')
      if (eq > 0) {
        const key = normalized.slice(0, eq).trim()
        if (incoming.has(key)) {
          seen.add(key)
          replaced.push(key)
          return `${key}=${incoming.get(key)}`
        }
      }
      return rawLine
    })
    for (const key of incoming.keys()) {
      if (!seen.has(key)) {
        added.push(key)
        merged.push(`${key}=${incoming.get(key)}`)
      }
    }
    const backupDir = join(paths.root, 'backups', 'env')
    mkdirSync(backupDir, { recursive: true })
    backupName = `${scope.replaceAll('/', '_')}-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.env.bak`
    copyFileSync(file, join(backupDir, backupName))
    chmodSync(join(backupDir, backupName), 0o600)
  } else {
    merged = [...incoming.entries()].map(([k, v]) => `${k}=${v}`)
    added.push(...incoming.keys())
  }
  if (!merged.join('\n').endsWith('\n')) merged.push('')

  mkdirSync(dirname(file), { recursive: true })
  const tmp = join(dirname(file), `.env.tmp-${process.pid}-${now()}`)
  writeFileSync(tmp, merged.join('\n'), { mode: 0o600 })
  const fd = openSync(tmp, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, file)
  chmodSync(file, 0o600)

  const audit = {
    ts: new Date(now()).toISOString(),
    scope,
    action: 'import',
    written: [...incoming.keys()],
    replaced,
    added,
    backup: backupName
  }
  mkdirSync(paths.overnightDir, { recursive: true })
  appendFileSync(join(paths.overnightDir, 'env-audit.jsonl'), `${JSON.stringify(audit)}\n`, { mode: 0o600 })

  return { scope, file: basename(file), written: [...incoming.keys()], replaced, added, backup: backupName }
}

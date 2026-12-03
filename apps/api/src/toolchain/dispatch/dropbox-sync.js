/**
 * Governed Dropbox Synced Workspace reader/writer with atomic write-lease scheduling.
 *
 * Guarantees:
 * - Strictly read-only reads (`readDropboxState`) — never mutates Dropbox on read.
 * - Exclusive write lease (`.swarm-write-lease.json` via `O_CREAT | O_EXCL` `wx` flag)
 *   prevents 2 writers (local or remote) from mutating Dropbox simultaneously.
 * - Automatic stale-lease expiry + `retryAfterMs` backoff for contending writers,
 *   with strict `runId` ownership verification on release.
 * - Atomic temp-file + `renameSync` writes with cleanup on failure.
 * - Enforces Rule 3 (`Based-On-Revision`), Rule 7 (skip empty `NO_UPDATE` writes),
 *   sync-note boundary (`writeDropboxSyncNote` never mutates `status.json`), and
 *   governed monotonic revision updates via `updateDropboxStatusTick`.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

export const DEFAULT_DROPBOX_DIR = join(homedir(), 'Dropbox', 'SwarmTracking')
export const WRITE_LEASE_FILENAME = '.swarm-write-lease.json'
export const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000 // 5 minutes per write window

export function resolveDropboxDir(env = process.env, explicitDir = null) {
  return resolve(explicitDir || env.SWARM_DROPBOX_DIR || DEFAULT_DROPBOX_DIR)
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function parseInboxMeta(markdown) {
  if (!markdown) return { basedOnRevision: null, status: null, selectedSlice: null }
  const rev = markdown.match(/\*\*Based-On-Revision:\*\*\s*`?(\d+)`?/i)?.[1] ?? null
  const status = markdown.match(/\*\*Status:\*\*\s*`?([A-Z0-9_-]+)`?/i)?.[1] ?? null
  const slice = markdown.match(/\*\*Selected Slice:\*\*\s*`?([^`\n]+)`?/i)?.[1]?.trim() ?? null
  return {
    basedOnRevision: rev !== null ? Number(rev) : null,
    status,
    selectedSlice: slice
  }
}

function parseValidRevision(value) {
  return Number.isInteger(value) && value >= 0 ? value : null
}

export function readDropboxState({ dropboxDir = null, env = process.env, maxNotes = 5 } = {}) {
  const dir = resolveDropboxDir(env, dropboxDir)
  if (!existsSync(dir)) {
    return { ok: false, reason: 'dropbox_dir_missing', dir, revision: null, inbox: null, status: null, recentNotes: [] }
  }
  const status = readJsonSafe(join(dir, 'status.json'))
  const inboxPath = join(dir, 'inbox-for-agent.md')
  const inboxRaw = existsSync(inboxPath) ? readFileSync(inboxPath, 'utf8') : ''
  const inbox = parseInboxMeta(inboxRaw)
  const handoffRevision = parseValidRevision(status?.handoff_revision)
  const legacyRevision = parseValidRevision(status?.revision)
  const inboxRevision = parseValidRevision(inbox?.basedOnRevision)
  const revision = handoffRevision ?? legacyRevision ?? inboxRevision ?? null
  const recentNotes = readdirSync(dir)
    .filter((f) => /-sync-.*\.md$/i.test(f))
    .sort()
    .reverse()
    .slice(0, maxNotes)
  const activeLease = readJsonSafe(join(dir, WRITE_LEASE_FILENAME))
  return {
    ok: true,
    dir,
    revision,
    statusSummary: status
      ? {
          revision: status.revision ?? null,
          handoffRevision,
          resolvedRevision: revision,
          state: status.state ?? null,
          activeCase: status.active_case ?? null
        }
      : null,
    inbox,
    recentNotes,
    activeLease
  }
}

export function acquireDropboxWriteLease({
  dropboxDir = null,
  env = process.env,
  holder = 'swarm-agent',
  runId = `run-${process.pid}-${Date.now()}`,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  nowMs = Date.now()
} = {}) {
  const dir = resolveDropboxDir(env, dropboxDir)
  mkdirSync(dir, { recursive: true })
  const leasePath = join(dir, WRITE_LEASE_FILENAME)
  const payload = {
    holder: String(holder),
    runId: String(runId),
    acquiredAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    expiresAtMs: nowMs + ttlMs
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(leasePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      return { ok: true, lease: payload, leasePath }
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      const existing = readJsonSafe(leasePath)
      const expiresAtMs = Number(existing?.expiresAtMs || Date.parse(existing?.expiresAt || '') || 0)
      if (expiresAtMs > nowMs) {
        return {
          ok: false,
          reason: 'lease_held_by_other',
          holder: existing?.holder || 'unknown',
          runId: existing?.runId || null,
          expiresAt: existing?.expiresAt || null,
          retryAfterMs: Math.max(1000, expiresAtMs - nowMs)
        }
      }
      // Lease is expired/corrupt: reclaim once and retry wx creation.
      try { unlinkSync(leasePath) } catch { /* raced with another cleaner */ }
    }
  }
  return { ok: false, reason: 'lease_contention', retryAfterMs: 5000 }
}

function atomicWriteFile(targetPath, content, { mode } = {}) {
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : { encoding: 'utf8' })
    renameSync(tmpPath, targetPath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup error */ }
    throw err
  }
}

export function releaseDropboxWriteLease({ dropboxDir = null, env = process.env, runId = null } = {}) {
  const dir = resolveDropboxDir(env, dropboxDir)
  const leasePath = join(dir, WRITE_LEASE_FILENAME)
  if (!existsSync(leasePath)) return { ok: true, released: false }
  if (runId) {
    const existing = readJsonSafe(leasePath)
    if (!existing || existing.runId !== runId) {
      return { ok: false, released: false, reason: 'lease_owned_by_other', holder: existing?.holder || null }
    }
  }
  try {
    unlinkSync(leasePath)
    return { ok: true, released: true }
  } catch {
    return { ok: true, released: false }
  }
}

function formatIstStamp(nowMs = Date.now()) {
  const ist = new Date(nowMs + 330 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}-${pad(ist.getUTCHours())}${pad(ist.getUTCMinutes())}-IST`
}

export function writeDropboxSyncNote({
  dropboxDir = null,
  env = process.env,
  agent = 'swarm',
  role = 'discoverer',
  disposition = 'UPDATE',
  body = '',
  skipOnNoUpdate = true,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  nowMs = Date.now()
} = {}) {
  if (skipOnNoUpdate && String(disposition).toUpperCase() === 'NO_UPDATE') {
    return { ok: true, skipped: true, reason: 'rule7_skip_empty_no_update' }
  }
  const dir = resolveDropboxDir(env, dropboxDir)
  if (!existsSync(dir)) {
    return { ok: false, reason: 'dropbox_dir_missing', dir, revision: null, inbox: null, status: null, recentNotes: [] }
  }

  const safeAgent = String(agent).toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'swarm'
  const runId = `${safeAgent}-${process.pid}-${nowMs}-${randomUUID()}`
  const leaseRes = acquireDropboxWriteLease({ dropboxDir: dir, env, holder: safeAgent, runId, ttlMs, nowMs })
  if (!leaseRes.ok) return leaseRes

  try {
    const state = readDropboxState({ dropboxDir: dir, env })
    if (!state.ok) return state
    const filename = `${safeAgent}-sync-${formatIstStamp(nowMs)}.md`
    const targetPath = join(state.dir, filename)
    const content = [
      `# ${safeAgent.toUpperCase()} Sync Note (${formatIstStamp(nowMs)})`,
      '',
      `- **Based-On-Revision:** \`${state.revision ?? 'unknown'}\` (\`/SwarmTracking/status.json\`)`,
      `- **Role:** \`${role}\``,
      `- **Disposition:** \`${disposition}\``,
      '',
      String(body || '').trim(),
      ''
    ].join('\n')
    atomicWriteFile(targetPath, content)
    return { ok: true, skipped: false, path: targetPath, filename, revision: state.revision }
  } finally {
    releaseDropboxWriteLease({ dropboxDir: dir, env, runId })
  }
}

export function updateDropboxStatusTick({
  statusPath = null,
  dropboxDir = null,
  env = process.env,
  summary = null,
  holder = 'swarm-tick-notify',
  runId = null,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  nowMs = Date.now()
} = {}) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return { ok: false, reason: 'summary_invalid' }
  }
  const explicitStatus = statusPath || env.SWARM_DROPBOX_STATUS_FILE || null
  const dir = dropboxDir
    ? resolve(dropboxDir)
    : explicitStatus
      ? dirname(resolve(explicitStatus))
      : resolveDropboxDir(env, null)
  const targetStatusPath = explicitStatus ? resolve(explicitStatus) : join(dir, 'status.json')

  if (dirname(targetStatusPath) !== dir) {
    return { ok: false, reason: 'status_file_outside_leased_dir', dir, path: targetStatusPath }
  }
  if (!existsSync(dir)) {
    return { ok: false, reason: 'dropbox_dir_missing', dir, path: targetStatusPath }
  }

  const effectiveRunId = runId || `status-tick-${process.pid}-${nowMs}-${randomUUID()}`
  const leaseRes = acquireDropboxWriteLease({ dropboxDir: dir, env, holder, runId: effectiveRunId, ttlMs, nowMs })
  if (!leaseRes.ok) return leaseRes

  try {
    if (!existsSync(targetStatusPath)) {
      return { ok: false, reason: 'status_file_missing', path: targetStatusPath }
    }
    let current
    try {
      current = JSON.parse(readFileSync(targetStatusPath, 'utf8'))
    } catch {
      return { ok: false, reason: 'status_file_malformed', path: targetStatusPath }
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return { ok: false, reason: 'status_file_malformed', path: targetStatusPath }
    }

    const inboxPath = join(dir, 'inbox-for-agent.md')
    const inboxRaw = existsSync(inboxPath) ? readFileSync(inboxPath, 'utf8') : ''
    const inbox = parseInboxMeta(inboxRaw)
    const validRevisions = [
      parseValidRevision(current.handoff_revision),
      parseValidRevision(current.revision),
      parseValidRevision(inbox?.basedOnRevision)
    ].filter((v) => v !== null)

    if (!validRevisions.length) {
      return { ok: false, reason: 'status_revision_missing', path: targetStatusPath }
    }

    const baseRevision = Math.max(...validRevisions)
    const nextRevision = baseRevision + 1
    const updatedAt = new Date(nowMs).toISOString()
    const nextStatus = {
      ...current,
      handoff_revision: nextRevision,
      updated_at: updatedAt,
      last_swarm_tick: {
        summary: String(summary.line ?? ''),
        title: String(summary.title ?? ''),
        body: String(summary.body ?? ''),
        at: updatedAt
      }
    }

    atomicWriteFile(targetStatusPath, `${JSON.stringify(nextStatus, null, 2)}\n`, { mode: 0o600 })
    return {
      ok: true,
      path: targetStatusPath,
      previousRevision: baseRevision,
      revision: nextRevision,
      updatedAt
    }
  } finally {
    releaseDropboxWriteLease({ dropboxDir: dir, env, runId: effectiveRunId })
  }
}

/**
 * Per-pool quota headroom + nightly burn-rate reader (SWARM-NEXT-WISH-002 Phase A).
 *
 * Read-only and $0: derives everything from already-recorded local artifacts
 * (ledger/overnight/pool-calls-5h.jsonl + overnight/quota-snapshot.json).
 * No provider probes, no writes, no paid calls. Reads are bounded (tail
 * window, line/pool/point caps) and path-safe: candidate files must resolve
 * (realpath) inside the state root; symlinks escaping the root are skipped.
 */
import { existsSync, lstatSync, openSync, readSync, closeSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'

export const QUOTA_LIMITS = Object.freeze({
  maxTailBytes: 1_048_576,
  maxLines: 5_000,
  maxPools: 100,
  maxSeriesPoolsDaily: 50,
  maxSeriesPoolsHourly: 20,
  dailyMaxNights: 14,
  hourlyMaxNights: 7,
  maxRecentOutcomes: 10,
  maxCooldownLanes: 20,
  maxStatusKeys: 12
})

function insideRoot(rootReal, candidate) {
  if (!candidate) return false
  let real
  try { real = realpathSync(candidate) } catch { return false }
  return real === rootReal || real.startsWith(rootReal + sep)
}

function usableFile(rootReal, candidate) {
  try {
    const st = lstatSync(candidate)
    if (!st.isFile() && !st.isSymbolicLink()) return false
    return insideRoot(rootReal, candidate) && statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * Resolve ledger/snapshot files under the state root.
 * Primary paths come from the canonical statePaths() resolver; the alternate
 * layout is a fallback candidate when the primary does not exist.
 */
export function resolveQuotaPaths({ env = process.env, stateDir = null } = {}) {
  const root = stateDir ? resolve(stateDir) : null
  let paths = null
  let resolvedRoot = root
  try {
    paths = statePaths(env)
    if (!resolvedRoot) resolvedRoot = paths.root
  } catch {
    paths = null
  }
  if (!resolvedRoot) return { root: null, poolCallsPath: null, quotaSnapshotPath: null, warnings: ['state_root_unresolved'] }
  let rootReal = resolvedRoot
  try { rootReal = realpathSync(resolvedRoot) } catch { /* root may not exist in tests */ }

  const explicitRoot = Boolean(stateDir)
  // Canonical layout first (tie-break preference), then resolver/legacy paths.
  // Actual selection is latest-mtime (below) so a stale migrated copy in
  // either layout never shadows the actively-written ledger.
  const poolCandidates = [
    join(resolvedRoot, 'ledger', 'overnight', 'pool-calls-5h.jsonl')
  ]
  if (paths?.poolCallsPath && !explicitRoot) poolCandidates.push(paths.poolCallsPath)
  if (paths?.quotaLedgerDir && !explicitRoot) poolCandidates.push(join(paths.quotaLedgerDir, 'pool-calls-5h.jsonl'))
  poolCandidates.push(join(resolvedRoot, 'overnight', 'pool-calls-5h.jsonl'))

  const snapshotCandidates = [
    join(resolvedRoot, 'active', 'overnight', 'quota-snapshot.json')
  ]
  if (paths?.overnightDir && !explicitRoot) snapshotCandidates.push(join(paths.overnightDir, 'quota-snapshot.json'))
  snapshotCandidates.push(join(resolvedRoot, 'overnight', 'quota-snapshot.json'))

  const warnings = []
  const pick = (candidates, label) => {
    const usable = []
    ;[...new Set(candidates)].forEach((candidate, order) => {
      if (!existsSync(candidate)) return
      if (!usableFile(rootReal, candidate)) {
        warnings.push(`${label}_path_rejected`)
        return
      }
      try {
        usable.push({ candidate, mtimeMs: statSync(candidate).mtimeMs, order })
      } catch {
        warnings.push(`${label}_path_rejected`)
      }
    })
    if (!usable.length) return null
    // Latest mtime wins (actively-written ledger); ties keep candidate order,
    // which lists the canonical layout first.
    usable.sort((a, b) => b.mtimeMs - a.mtimeMs || a.order - b.order)
    return usable[0].candidate
  }

  return {
    root: resolvedRoot,
    poolCallsPath: pick(poolCandidates, 'ledger'),
    quotaSnapshotPath: pick(snapshotCandidates, 'quota_snapshot'),
    warnings: [...new Set(warnings)]
  }
}

/** Bounded tail read of a JSONL ledger; tolerant of malformed/partial lines. */
export function readLedgerTail(filePath, { maxBytes = QUOTA_LIMITS.maxTailBytes, maxLines = QUOTA_LIMITS.maxLines } = {}) {
  const warnings = []
  if (!filePath) return { rows: [], truncated: false, malformed: 0, warnings: ['ledger_unavailable'] }
  let size = 0
  try { size = statSync(filePath).size } catch { return { rows: [], truncated: false, malformed: 0, warnings: ['ledger_unavailable'] } }
  const budget = Math.max(64, Math.floor(maxBytes))
  const start = size > budget ? size - budget : 0
  const truncated = start > 0
  const length = size - start
  const fd = openSync(filePath, 'r')
  let text = ''
  try {
    const buf = Buffer.alloc(length)
    readSync(fd, buf, 0, length, start)
    text = buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
  const lines = text.split('\n')
  if (truncated && lines.length) lines.shift() // drop partial first line
  const rows = []
  let malformed = 0
  for (const line of lines) {
    if (!line.trim()) continue
    if (rows.length >= maxLines) { warnings.push('line_cap_reached'); break }
    try {
      const raw = JSON.parse(line)
      const atMs = Number(raw.atMs ?? (raw.at ? Date.parse(raw.at) : NaN))
      if (!raw.quotaPool || !Number.isFinite(atMs)) { malformed += 1; continue }
      rows.push({
        pool: String(raw.quotaPool),
        status: String(raw.status ?? 'unknown'),
        atMs,
        at: raw.at ? String(raw.at) : new Date(atMs).toISOString(),
        elapsedMs: Number.isFinite(Number(raw.elapsedMs)) ? Number(raw.elapsedMs) : null
      })
    } catch {
      malformed += 1
    }
  }
  if (malformed) warnings.push(`malformed_lines_skipped:${Math.min(malformed, 999)}`)
  return { rows, truncated, malformed, warnings }
}

function readJsonFile(filePath) {
  if (!filePath) return null
  try {
    // Bounded: quota snapshots are small; refuse absurd files outright.
    if (statSync(filePath).size > 1_048_576) return null
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(statSync(filePath).size)
      readSync(fd, buf, 0, buf.length, 0)
      return JSON.parse(buf.toString('utf8'))
    } finally { closeSync(fd) }
  } catch {
    return null
  }
}

function resolveNow(now) {
  const n = typeof now === 'function' ? now() : now
  return Number.isFinite(Number(n)) ? Number(n) : Date.now()
}

/**
 * Per-pool headroom snapshot. `now` injectable for tests.
 * Pools come from quota-snapshot observations and/or recent ledger calls;
 * namespaces are reported as recorded (source-tagged), never invented.
 */
export function collectQuotaHeadroom({ env = process.env, stateDir = null, now = undefined, tailBytes = undefined } = {}) {
  const generatedAt = new Date(resolveNow(now)).toISOString()
  const { root, poolCallsPath, quotaSnapshotPath, warnings } = resolveQuotaPaths({ env, stateDir })
  const allWarnings = [...warnings]
  if (!root) {
    return { schemaVersion: 1, generatedAt, asOf: null, available: false, source: 'unavailable', truncated: false, warnings: allWarnings, window: null, pools: [] }
  }
  const snapshot = readJsonFile(quotaSnapshotPath)
  if (quotaSnapshotPath && !snapshot) allWarnings.push('quota_snapshot_unparseable')
  const ledger = readLedgerTail(poolCallsPath, tailBytes ? { maxBytes: tailBytes } : {})
  allWarnings.push(...ledger.warnings)

  const nowMs = resolveNow(now)
  const windowStart5h = nowMs - 5 * 60 * 60 * 1000
  const byPool = new Map()
  const ensure = (pool, source) => {
    if (!byPool.has(pool)) {
      byPool.set(pool, {
        pool, source, available: null, remainingRatio: null, burnedPct: null,
        resetInHours: null, resetAt: null, observedAt: null, limitedBy: [],
        recentCalls5h: null, lastCallAt: null
      })
    }
    return byPool.get(pool)
  }

  const observed = snapshot?.pool_burned_pct && typeof snapshot.pool_burned_pct === 'object' ? snapshot.pool_burned_pct : {}
  for (const [pool, info] of Object.entries(observed)) {
    const entry = ensure(String(pool), 'quota-snapshot')
    const remaining = Number(info?.remaining_ratio)
    entry.remainingRatio = Number.isFinite(remaining) ? remaining : null
    entry.burnedPct = Number.isFinite(Number(info?.burned_pct)) ? Number(info.burned_pct) : null
    entry.resetInHours = Number.isFinite(Number(info?.reset_in_hours)) ? Number(info.reset_in_hours) : null
    entry.observedAt = info?.observed_at ? String(info.observed_at) : null
    entry.available = entry.remainingRatio === null ? null : entry.remainingRatio > 0
    if (entry.available === false) entry.limitedBy.push('quota_exhausted')
    if (entry.resetInHours !== null && entry.observedAt) {
      const base = Date.parse(entry.observedAt)
      if (Number.isFinite(base)) entry.resetAt = new Date(base + entry.resetInHours * 3_600_000).toISOString()
    }
  }

  const recent = new Map()
  let lastCallAtMs = 0
  for (const row of ledger.rows) {
    if (row.atMs > lastCallAtMs) lastCallAtMs = row.atMs
    if (row.atMs < windowStart5h || row.atMs > nowMs) continue
    const agg = recent.get(row.pool) || { total: 0, ok: 0, failed: 0, last: 0 }
    agg.total += 1
    if (row.status === 'ok' || row.status === 'exit_0') agg.ok += 1
    else agg.failed += 1
    if (row.atMs > agg.last) agg.last = row.atMs
    recent.set(row.pool, agg)
  }
  for (const [pool, agg] of recent.entries()) {
    const entry = ensure(pool, observed[pool] ? 'quota-snapshot' : 'ledger')
    entry.recentCalls5h = { total: agg.total, ok: agg.ok, failed: agg.failed }
    entry.lastCallAt = agg.last ? new Date(agg.last).toISOString() : null
    if (entry.source === 'ledger' && entry.limitedBy.length === 0) entry.limitedBy.push('no_quota_observation')
  }

  const pools = [...byPool.values()]
    .sort((a, b) => a.pool.localeCompare(b.pool))
    .slice(0, QUOTA_LIMITS.maxPools)
  const source = snapshot && poolCallsPath ? 'quota-snapshot+ledger'
    : snapshot ? 'quota-snapshot'
    : poolCallsPath ? 'ledger'
    : 'unavailable'
  return {
    schemaVersion: 1,
    generatedAt,
    asOf: snapshot?.updated_at ? String(snapshot.updated_at) : (lastCallAtMs ? new Date(lastCallAtMs).toISOString() : null),
    available: Boolean(snapshot || poolCallsPath),
    source,
    truncated: ledger.truncated,
    warnings: [...new Set(allWarnings)].slice(0, 20),
    window: snapshot ? {
      burnedPct: snapshot.burned_pct ?? null,
      pacePct: snapshot.pace_pct ?? null
    } : null,
    pools
  }
}

export function parseBurnRateParams(query = {}) {
  const rawBucket = query.bucket === undefined ? 'daily' : String(query.bucket)
  if (!['daily', 'hourly'].includes(rawBucket)) return { ok: false, error: 'invalid_bucket' }
  const rawNights = query.nights ?? query.windowDays
  let nights = 7
  if (rawNights !== undefined && rawNights !== '') {
    const n = Number(rawNights)
    if (!Number.isFinite(n) || !Number.isInteger(n)) return { ok: false, error: 'invalid_nights' }
    nights = n
  }
  const maxNights = rawBucket === 'daily' ? QUOTA_LIMITS.dailyMaxNights : QUOTA_LIMITS.hourlyMaxNights
  const clamped = nights < 1 || nights > maxNights
  nights = Math.min(maxNights, Math.max(1, nights))
  return { ok: true, bucket: rawBucket, nights, clamped }
}

function bucketStartMs(atMs, bucket) {
  const d = new Date(atMs)
  if (bucket === 'hourly') {
    d.setUTCMinutes(0, 0, 0)
  } else {
    d.setUTCHours(0, 0, 0, 0)
  }
  return d.getTime()
}

/**
 * Nightly burn-rate trend from the ledger: per-pool call buckets
 * (calls/ok/failed/elapsedMs) over the last N UTC days (or hours).
 * Daily buckets are zero-filled; hourly buckets are sparse (non-empty only).
 */
export function collectQuotaBurnRate({ env = process.env, stateDir = null, now = undefined, nights = 7, bucket = 'daily', tailBytes = undefined } = {}) {
  const nowMs = resolveNow(now)
  const generatedAt = new Date(nowMs).toISOString()
  const { root, poolCallsPath, warnings } = resolveQuotaPaths({ env, stateDir })
  const allWarnings = [...warnings]
  const bucketMs = bucket === 'hourly' ? 3_600_000 : 86_400_000
  const firstBucketStart = bucketStartMs(nowMs, bucket) - (bucket === 'hourly' ? (nights * 24 - 1) * bucketMs : (nights - 1) * bucketMs)
  const windowStart = new Date(firstBucketStart).toISOString()
  const windowEnd = new Date(firstBucketStart + nights * (bucket === 'hourly' ? 24 : 1) * bucketMs).toISOString()

  if (!root || !poolCallsPath) {
    allWarnings.push('ledger_unavailable')
    return {
      schemaVersion: 1, generatedAt, available: false, source: 'unavailable',
      bucket, nights, windowStart, windowEnd, truncated: false,
      warnings: [...new Set(allWarnings)].slice(0, 20),
      totals: { calls: 0, ok: 0, failed: 0 }, series: []
    }
  }

  const ledger = readLedgerTail(poolCallsPath, tailBytes ? { maxBytes: tailBytes } : {})
  allWarnings.push(...ledger.warnings)
  const inWindow = ledger.rows.filter((r) => r.atMs >= firstBucketStart && r.atMs < Date.parse(windowEnd))
  const earliestParsed = ledger.rows.length ? Math.min(...ledger.rows.map((r) => r.atMs)) : null
  const truncated = ledger.truncated || (earliestParsed !== null && earliestParsed > firstBucketStart)

  const byPool = new Map()
  for (const row of inWindow) {
    if (!byPool.has(row.pool)) byPool.set(row.pool, new Map())
    const start = bucketStartMs(row.atMs, bucket)
    const agg = byPool.get(row.pool).get(start) || { bucketStart: new Date(start).toISOString(), calls: 0, ok: 0, failed: 0, elapsedMs: 0 }
    agg.calls += 1
    if (row.status === 'ok' || row.status === 'exit_0') agg.ok += 1
    else agg.failed += 1
    if (row.elapsedMs !== null) agg.elapsedMs += row.elapsedMs
    byPool.get(row.pool).set(start, agg)
  }

  const poolCap = bucket === 'daily' ? QUOTA_LIMITS.maxSeriesPoolsDaily : QUOTA_LIMITS.maxSeriesPoolsHourly
  const ranked = [...byPool.entries()]
    .map(([pool, buckets]) => ({
      pool,
      totalCalls: [...buckets.values()].reduce((sum, b) => sum + b.calls, 0),
      buckets
    }))
    .sort((a, b) => b.totalCalls - a.totalCalls || a.pool.localeCompare(b.pool))
    .slice(0, poolCap)

  const bucketCount = nights * (bucket === 'hourly' ? 24 : 1)
  const series = ranked.map(({ pool, buckets }) => {
    let list
    if (bucket === 'daily') {
      list = []
      for (let i = 0; i < bucketCount; i += 1) {
        const start = firstBucketStart + i * bucketMs
        list.push(buckets.get(start) || { bucketStart: new Date(start).toISOString(), calls: 0, ok: 0, failed: 0, elapsedMs: 0 })
      }
    } else {
      list = [...buckets.values()].sort((a, b) => a.bucketStart.localeCompare(b.bucketStart))
    }
    const totals = list.reduce((acc, b) => ({
      calls: acc.calls + b.calls,
      ok: acc.ok + b.ok,
      failed: acc.failed + b.failed,
      elapsedMs: acc.elapsedMs + b.elapsedMs
    }), { calls: 0, ok: 0, failed: 0, elapsedMs: 0 })
    return { pool, totals, buckets: list }
  })

  return {
    schemaVersion: 1,
    generatedAt,
    available: true,
    source: 'ledger',
    bucket,
    nights,
    windowStart,
    windowEnd,
    zeroFilled: bucket === 'daily',
    truncated,
    warnings: [...new Set(allWarnings)].slice(0, 20),
    totals: {
      calls: series.reduce((s, x) => s + x.totals.calls, 0),
      ok: series.reduce((s, x) => s + x.totals.ok, 0),
      failed: series.reduce((s, x) => s + x.totals.failed, 0)
    },
    series
  }
}

function usableDir(rootReal, candidate) {
  try {
    const st = lstatSync(candidate)
    if (!st.isDirectory() && !st.isSymbolicLink()) return false
    return insideRoot(rootReal, candidate) && statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function resolvePoolStateDir({ env, stateDir, resolvedRoot }) {
  if (!resolvedRoot) return { dir: null, warnings: [] }
  let rootReal = resolvedRoot
  try { rootReal = realpathSync(resolvedRoot) } catch { /* root may not exist in tests */ }
  const explicitRoot = Boolean(stateDir)
  const candidates = [join(resolvedRoot, 'active', 'overnight', 'pool-state')]
  if (!explicitRoot) {
    try {
      const paths = statePaths(env)
      if (paths?.overnightDir) candidates.push(join(paths.overnightDir, 'pool-state'))
    } catch { /* resolver unavailable: canonical candidates only */ }
  }
  candidates.push(join(resolvedRoot, 'overnight', 'pool-state'))
  const warnings = []
  for (const candidate of [...new Set(candidates)]) {
    if (!existsSync(candidate)) continue
    if (usableDir(rootReal, candidate)) return { dir: candidate, warnings }
    warnings.push('pool_state_path_rejected')
  }
  return { dir: null, warnings }
}

function parseCooldownUntil(value) {
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e11 ? value : value * 1000
  }
  if (value && typeof value === 'object') {
    return parseCooldownUntil(value.until ?? value.cooldownUntil ?? value.untilMs ?? null)
  }
  return null
}

/**
 * Per-pool cooldown countdowns + failure history (SWARM-DASH-WISH-005 Phase A).
 *
 * Cooldowns come from pool-state lane entries (`cooldowns: {lane: until}`),
 * reported per lane with `remainingMs` against injectable `now`. The ledger
 * records exit codes only — no 429/rate-limit reason field exists in the
 * recorded rows — so failures are reported by status (`ledger5h.byStatus`)
 * without inferred rate-limit labels; `rateLimit.classified` stays false.
 * Read-only, bounded, symlink/path-guarded like the headroom collectors.
 */
export function collectPoolCooldowns({ env = process.env, stateDir = null, now = undefined, tailBytes = undefined } = {}) {
  const nowMs = resolveNow(now)
  const generatedAt = new Date(nowMs).toISOString()
  const { root, poolCallsPath, warnings } = resolveQuotaPaths({ env, stateDir })
  const allWarnings = [...warnings]
  const windowStartMs = nowMs - 5 * 60 * 60 * 1000

  if (!root) {
    return {
      schemaVersion: 1, generatedAt, available: false, source: 'unavailable', truncated: false,
      warnings: [...new Set(allWarnings)].slice(0, 20),
      window5h: { start: new Date(windowStartMs).toISOString(), end: generatedAt },
      rateLimit: { classified: false, reason: 'state_root_unresolved' },
      pools: []
    }
  }

  const { dir: poolStateDir, warnings: dirWarnings } = resolvePoolStateDir({ env, stateDir, resolvedRoot: root })
  allWarnings.push(...dirWarnings)
  if (!poolStateDir) allWarnings.push('pool_state_unavailable')

  const byPool = new Map()
  const ensure = (pool, source) => {
    if (!byPool.has(pool)) {
      byPool.set(pool, { pool, source, cooldown: null, outcomes: null, ledger5h: null, updatedAt: null })
    }
    return byPool.get(pool)
  }

  let malformedFiles = 0
  let malformedCooldowns = 0
  let parsedFiles = 0
  if (poolStateDir) {
    let rootReal = root
    try { rootReal = realpathSync(root) } catch { /* ignore */ }
    let names = []
    try { names = readdirSync(poolStateDir).filter((n) => n.endsWith('.json')).sort() } catch { allWarnings.push('pool_state_unreadable') }
    for (const name of names.slice(0, QUOTA_LIMITS.maxPools)) {
      const filePath = join(poolStateDir, name)
      if (!usableFile(rootReal, filePath)) { allWarnings.push('pool_state_path_rejected'); continue }
      const data = readJsonFile(filePath)
      if (!data || typeof data !== 'object') { malformedFiles += 1; continue }
      parsedFiles += 1
      const pool = typeof data.pool === 'string' && data.pool ? data.pool : name.replace(/\.json$/, '')
      const entry = ensure(pool, 'pool-state')
      entry.updatedAt = data.updated_at ? String(data.updated_at) : null

      const lanes = []
      if (data.cooldowns && typeof data.cooldowns === 'object') {
        for (const [lane, rawUntil] of Object.entries(data.cooldowns)) {
          const untilMs = parseCooldownUntil(rawUntil)
          if (untilMs === null) { malformedCooldowns += 1; continue }
          lanes.push({
            lane: String(lane),
            until: new Date(untilMs).toISOString(),
            remainingMs: Math.max(0, untilMs - nowMs),
            active: untilMs > nowMs
          })
        }
      }
      lanes.sort((a, b) => a.until.localeCompare(b.until))
      const future = lanes.filter((l) => l.active)
      entry.cooldown = {
        active: future.length > 0,
        nextUntil: future.length ? future[0].until : null,
        nextRemainingMs: future.length ? future[0].remainingMs : 0,
        activeLanes: future.length,
        lanes: lanes.slice(0, QUOTA_LIMITS.maxCooldownLanes)
      }

      const oc = data.outcomes && typeof data.outcomes === 'object' ? data.outcomes : null
      if (oc) {
        const recentRaw = Array.isArray(oc.recent) ? oc.recent : []
        entry.outcomes = {
          ok: Number.isFinite(Number(oc.ok)) ? Number(oc.ok) : null,
          fail: Number.isFinite(Number(oc.fail)) ? Number(oc.fail) : null,
          timeouts: Number.isFinite(Number(oc.timeouts)) ? Number(oc.timeouts) : null,
          recent: recentRaw.slice(-QUOTA_LIMITS.maxRecentOutcomes).map((r) => ({
            ts: r && typeof r === 'object' && r.ts ? String(r.ts) : null,
            success: r && typeof r === 'object' && typeof r.success === 'boolean' ? r.success : null,
            exitReason: r && typeof r === 'object' && r.exit_reason ? String(r.exit_reason) : null
          }))
        }
      }
    }
  }
  if (malformedFiles) allWarnings.push(`malformed_pool_state_skipped:${Math.min(malformedFiles, 999)}`)
  if (malformedCooldowns) allWarnings.push(`malformed_cooldown_entries_skipped:${Math.min(malformedCooldowns, 999)}`)

  const ledger = readLedgerTail(poolCallsPath, tailBytes ? { maxBytes: tailBytes } : {})
  allWarnings.push(...ledger.warnings)
  const ledgerByPool = new Map()
  for (const row of ledger.rows) {
    if (row.atMs < windowStartMs || row.atMs > nowMs) continue
    let agg = ledgerByPool.get(row.pool)
    if (!agg) {
      agg = { total: 0, ok: 0, failed: 0, byStatus: {}, lastCallAtMs: 0, lastFailureAtMs: 0 }
      ledgerByPool.set(row.pool, agg)
    }
    agg.total += 1
    const isOk = row.status === 'ok' || row.status === 'exit_0'
    if (isOk) agg.ok += 1
    else agg.failed += 1
    agg.byStatus[row.status] = (agg.byStatus[row.status] || 0) + 1
    if (row.atMs > agg.lastCallAtMs) agg.lastCallAtMs = row.atMs
    if (!isOk && row.atMs > agg.lastFailureAtMs) agg.lastFailureAtMs = row.atMs
  }
  for (const [pool, agg] of ledgerByPool.entries()) {
    const entry = ensure(pool, byPool.has(pool) ? 'pool-state+ledger' : 'ledger')
    if (byPool.get(pool)?.source === 'pool-state') entry.source = 'pool-state+ledger'
    const byStatus = {}
    for (const status of Object.keys(agg.byStatus).sort().slice(0, QUOTA_LIMITS.maxStatusKeys)) {
      byStatus[status] = agg.byStatus[status]
    }
    entry.ledger5h = {
      total: agg.total,
      ok: agg.ok,
      failed: agg.failed,
      byStatus,
      lastCallAt: agg.lastCallAtMs ? new Date(agg.lastCallAtMs).toISOString() : null,
      lastFailureAt: agg.lastFailureAtMs ? new Date(agg.lastFailureAtMs).toISOString() : null
    }
  }

  const pools = [...byPool.values()]
    .sort((a, b) => a.pool.localeCompare(b.pool))
    .slice(0, QUOTA_LIMITS.maxPools)
  const hasPoolState = parsedFiles > 0
  const source = hasPoolState && poolCallsPath ? 'pool-state+ledger'
    : hasPoolState ? 'pool-state'
    : poolCallsPath ? 'ledger'
    : 'unavailable'
  return {
    schemaVersion: 1,
    generatedAt,
    available: Boolean(hasPoolState || poolCallsPath),
    source,
    truncated: ledger.truncated,
    warnings: [...new Set(allWarnings)].slice(0, 20),
    window5h: { start: new Date(windowStartMs).toISOString(), end: generatedAt },
    rateLimit: {
      classified: false,
      reason: 'ledger rows carry exit codes only (no 429/rate-limit reason field recorded); failures are reported by status without inferred labels'
    },
    pools
  }
}

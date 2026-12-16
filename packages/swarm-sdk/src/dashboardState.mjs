/**
 * Observatory state collector (#455): port of entry/dashboard/server.mjs
 * snapshot() aggregation for the live swarm-sdk server.
 *
 * Read-only: aggregates overnight report/ticks, pool-state files (with
 * canonical-vs-legacy pool contract marking), queue, wishlists, todos,
 * mental models, registries, active peers, preflight rejections,
 * session rotation, quota observations, and derived alerts.
 * Paths resolve via statePaths(env) so canonical/legacy layouts and
 * SWARM_STATE_DIR overrides are honoured. The scale-gate probe is the
 * only subprocess (cached 5s, injectable for tests) and degrades to null.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolveEnv } from './env.mjs'
import { resolveStateLayout, statePaths } from '../../../scripts/swarm-state-paths.mjs'

const execFileAsync = promisify(execFile)

let gateCache = { at: 0, value: null }
async function defaultRunScaleGate(env) {
  if (Date.now() - gateCache.at < 5000) return gateCache.value
  const swarmBin = env.SWARM_BIN || (existsSync(join(homedir(), '.local', 'bin', 'swarm')) ? join(homedir(), '.local', 'bin', 'swarm') : 'swarm')
  let value = null
  try {
    const { stdout } = await execFileAsync(swarmBin, ['scale-gate', '--json'], { timeout: 8000 })
    value = JSON.parse(stdout)
  } catch (e) {
    // Entry semantics: exit code 1 without signal/kill still yields JSON.
    if (e && e.code === 1 && !e.killed && !e.signal && e.stdout) {
      try { value = JSON.parse(e.stdout) } catch { /* ignore */ }
    }
  }
  gateCache = { at: Date.now(), value }
  return value
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function readText(file) {
  try { return readFileSync(file, 'utf8').trim() } catch { return null }
}

function listJson(dir) {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
  } catch {
    return []
  }
}

const CONTRACT_PIN_FILES = Object.freeze({
  v1: 'env-name-aliases.json', v2: 'env-name-aliases.v2.json',
  v3: 'env-name-aliases.v3.json', v4: 'env-name-aliases.v4.json'
})

export function loadPoolContract(env, resolved) {
  const pin = String(env.SWARM_ENV_CONTRACT_VERSION || '').trim().toLowerCase().replace(/^v/, '')
  const contractFile = env.SWARM_ENV_CONTRACT_FILE
    || join(resolved.MPW_DIR, 'scripts', CONTRACT_PIN_FILES[`v${pin}`] || 'env-name-aliases.v4.json')
  const doc = readJson(contractFile)
  const aliasMap = new Map()
  const canonicalPools = []
  for (const [canonical, aliases] of Object.entries(doc?.poolAliases || {})) {
    canonicalPools.push(canonical)
    if (!Array.isArray(aliases)) continue
    for (const a of aliases) aliasMap.set(String(a), canonical)
  }
  return { aliasMap, canonicalPools }
}

function collectPools(paths, activeBase, aliasMap, canonicalPools, quotaObs = []) {
  const canonicalSet = new Set(canonicalPools || [])
  const byPool = new Map()
  const ensure = (name) => {
    const key = aliasMap?.get(name) || name
    if (!byPool.has(key)) {
      byPool.set(key, {
        pool: key, ok: 0, fail: 0, timeouts: 0,
        lastOutcome: null, cooldowns: [], quota: null, limits: null, updatedAt: null,
        telemetrySource: 'none',
        legacy: canonicalSet.size > 0 && !canonicalSet.has(key)
      })
    }
    return byPool.get(key)
  }
  for (const name of canonicalPools || []) ensure(name)
  const dir = join(paths.overnightDir, 'pool-state')
  const now = Date.now()
  for (const f of listJson(dir)) {
    const d = readJson(join(dir, f))
    if (!d) continue
    const o = d.outcomes || {}
    const entry = ensure(d.pool || f.replace(/\.json$/, ''))
    entry.ok += o.ok ?? 0
    entry.fail += o.fail ?? 0
    entry.timeouts += o.timeouts ?? 0
    const last = (o.recent || []).slice(-1)[0] || null
    if (last && (!entry.lastOutcome || String(last.ts || '') > String(entry.lastOutcome.ts || ''))) {
      entry.lastOutcome = last
    }
    for (const [k, until] of Object.entries(d.cooldowns || {})) {
      if (Date.parse(until) > now) entry.cooldowns.push({ key: k, until, active: true })
    }
    if (d.quota) entry.quota = d.quota
    if (d.limits) entry.limits = d.limits
    if (d.updated_at && (!entry.updatedAt || d.updated_at > entry.updatedAt)) entry.updatedAt = d.updated_at
    entry.telemetrySource = 'pool-state'
  }
  for (const obs of quotaObs || []) {
    if (!obs?.quotaPool) continue
    const entry = ensure(obs.quotaPool)
    if (!entry.quota && obs.weeklyRemainingPct != null) {
      entry.quota = {
        remaining_pct: obs.weeklyRemainingPct,
        five_hour_pct: obs.fiveHourRemainingPct ?? null,
        source: obs.source || 'session_obs',
        observed_at: obs.observedAt || null
      }
      if (entry.telemetrySource === 'none') entry.telemetrySource = 'session-obs'
    }
  }
  return [...byPool.values()].sort((a, b) => {
    const aHas = (a.ok + a.fail > 0 || a.cooldowns.length > 0 || a.quota) ? 0 : 1
    const bHas = (b.ok + b.fail > 0 || b.cooldowns.length > 0 || b.quota) ? 0 : 1
    return aHas - bHas || a.pool.localeCompare(b.pool)
  })
}

function collectQueue(paths) {
  const tasks = []
  for (const f of listJson(paths.queueActiveDir)) {
    const d = readJson(join(paths.queueActiveDir, f))
    if (!d) continue
    tasks.push({
      id: d.taskId || f.replace(/\.json$/, ''), state: d.state, priority: d.priority,
      blocker: !!d.blocker, summary: d.summary || '', source: d.source || null,
      costTier: d.costTier || null, replanCount: d.replanCount ?? 0
    })
  }
  const byState = {}
  for (const t of tasks) byState[t.state] = (byState[t.state] || 0) + 1
  tasks.sort((a, b) => String(a.priority).localeCompare(String(b.priority)) || a.id.localeCompare(b.id))
  return { tasks, byState }
}

function jsonDir(dirs, mapFn) {
  const out = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of listJson(dir)) {
      const d = readJson(join(dir, f))
      if (d) out.push(mapFn(d, f.replace(/\.json$/, '')))
    }
    if (out.length) break
  }
  return out
}

function collectWishlists(paths, activeBase) {
  const dirs = [paths.wishlistDir, join(activeBase, 'wishlist'), join(paths.root, 'wishlist')]
  const out = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of listJson(dir)) {
      const d = readJson(join(dir, f))
      if (!d) continue
      if (f === 'items.json' && typeof d === 'object' && !Array.isArray(d)) {
        for (const [k, v] of Object.entries(d)) {
          if (!v || typeof v !== 'object') continue
          out.push({
            id: v.id || k, state: v.state || 'open_wishlist', priority: v.priority || 'P3',
            title: v.title || v.summary || (v.detail ? String(v.detail).slice(0, 100) : k),
            mentalModel: v.mentalModel || v.mental_model || null,
            artifacts: Array.isArray(v.artifacts) ? v.artifacts.length : 0
          })
        }
        continue
      }
      const id = f.replace(/\.json$/, '')
      out.push({
        id: d.id || id, state: d.state || 'open_wishlist', priority: d.priority || 'P3',
        title: d.title || d.summary || id,
        mentalModel: d.mentalModel || d.mental_model || null,
        artifacts: Array.isArray(d.artifacts) ? d.artifacts.length : 0
      })
    }
    if (out.length) break
  }
  return out
}

function recentJsonl(ovDirs, filename) {
  for (const dir of ovDirs) {
    const raw = readText(join(dir, filename))
    if (!raw) continue
    const out = []
    for (const line of raw.split('\n').slice(-25)) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* skip corrupt line */ }
    }
    return out.reverse()
  }
  return []
}

function collectPreflightRejections5h(ovDirs) {
  const cutoff = Date.now() - 5 * 3600 * 1000
  const rows = recentJsonl(ovDirs, 'preflight-rejections.jsonl')
  const byReason = {}
  const byAction = {}
  let total = 0
  for (const r of rows) {
    const ts = r?.ts ? Date.parse(r.ts) : NaN
    if (Number.isFinite(ts) && ts < cutoff) continue
    total += 1
    const reason = String(r?.reason || 'unknown')
    const action = String(r?.action || 'unknown')
    byReason[reason] = (byReason[reason] || 0) + 1
    byAction[action] = (byAction[action] || 0) + 1
  }
  return { windowHours: 5, total, byReason, byAction }
}

function collectSessionRotation(paths) {
  const p = join(paths.handoffsDir, 'latest-auto-handoff.md')
  try {
    const st = statSync(p)
    const idleSec = Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000))
    const reasons = []
    if (st.size >= 55 * 1024) reasons.push('size>=56320B')
    if (idleSec >= 14 * 60) reasons.push('idle>=840s')
    return { rotateRecommended: reasons.length > 0, reasons, sizeBytes: st.size, idleSeconds: idleSec }
  } catch {
    return { rotateRecommended: false, reasons: [], sizeBytes: 0, idleSeconds: 0 }
  }
}

const PEER_REPOS = ['agents', 'multi-project-workspace', 'entry', 'stridectl', 'curl-ai-bridge']
function collectActivePeers(codeRoot) {
  const nowMs = Date.now()
  const out = []
  for (const repoName of PEER_REPOS) {
    const wtRoot = join(codeRoot, repoName, '.worktrees')
    let entries
    try { entries = readdirSync(wtRoot, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const lease = readJson(join(wtRoot, ent.name, '.agent-lease.json'))
      if (!lease) continue
      const exp = lease.expires_at ? Date.parse(lease.expires_at) : NaN
      if (Number.isFinite(exp) && exp < nowMs) continue
      out.push({
        repo: repoName,
        worktree: ent.name,
        owner: lease.owner || 'agent',
        role: lease.role || null,
        job: lease.job || null,
        branch: lease.branch || null,
        allowlist: Array.isArray(lease.allowlist) ? lease.allowlist : [],
        statusNote: lease.status_note || '',
        heartbeatAt: lease.heartbeat_at || lease.created_at || null
      })
    }
  }
  return out
}

const REGISTRY_DIRS = [
  'cases', 'discoveries', 'plans', 'reports', 'repo-checkpoints',
  'forensics', 'workflows', 'notifications', 'cloud-outbox', 'lessons', 'errors'
]
function collectRegistries(activeBase) {
  const out = {}
  for (const name of REGISTRY_DIRS) {
    const dir = join(activeBase, name)
    try {
      out[name] = existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('.')).length : 0
    } catch {
      out[name] = 0
    }
  }
  return out
}

/**
 * Canonicalize externally-emitted pool lists (co-cli agents/status) using
 * the same single-source alias contract as the Observatory collector:
 * alias entries (e.g. `aider`) merge into their canonical pool
 * (`vercel-aider`) instead of surfacing as duplicate cards (#462).
 */
export function canonicalizeAgentPools(pools, aliasMap, canonicalPools = null) {
  const groups = new Map()
  for (const pool of pools || []) {
    const canonical = aliasMap?.get(pool.pool) || pool.pool
    if (!groups.has(canonical)) groups.set(canonical, [])
    groups.get(canonical).push(pool)
  }
  const out = []
  for (const [canonical, group] of groups) {
    const primary = group.find((p) => p.pool === canonical) || group[0]
    const merged = { ...primary, pool: canonical }
    const aliases = group.map((p) => p.pool).filter((name, i, arr) => name !== canonical && arr.indexOf(name) === i)
    if (aliases.length > 0) merged.aliases = aliases
    // LEGACY invariant (MM-NAMING-AXES): merged alias drift and unknown
    // names stay visibly legacy on the Agents surface, never normalized away.
    const canonicalKnown = !Array.isArray(canonicalPools) || canonicalPools.length === 0 || canonicalPools.includes(canonical)
    if (primary.legacy === true || aliases.length > 0 || !canonicalKnown) merged.legacy = true
    if (group.length > 1) {
      merged.used_5h = group.reduce((sum, p) => sum + (typeof p.used_5h === 'number' ? p.used_5h : 0), 0)
      merged.remaining_ratio = Math.min(...group.map((p) => (typeof p.remaining_ratio === 'number' ? p.remaining_ratio : 1)))
      merged.burn_deficit = Math.max(...group.map((p) => (typeof p.burn_deficit === 'number' ? p.burn_deficit : 0)))
      merged.dispatchable = group.some((p) => p.dispatchable === true)
      merged.available = group.some((p) => p.available === true)
      const resets = group.map((p) => p.reset_in_hours).filter((n) => typeof n === 'number')
      if (resets.length > 0) merged.reset_in_hours = Math.min(...resets)
    }
    out.push(merged)
  }
  return out
}

/**
 * Canonicalize recent_ticks pool labels (rename only; ticks are events,
 * not merged) so historic ledger rows render under canonical pool names.
 */
export function canonicalizeAgentTicks(ticks, aliasMap) {
  if (!Array.isArray(ticks)) return ticks
  return ticks.map((t) => {
    if (!t || typeof t.pool !== 'string') return t
    const canonical = aliasMap?.get(t.pool) || t.pool
    return canonical === t.pool ? t : { ...t, pool: canonical }
  })
}

export async function collectDashboardState({ env = process.env, runScaleGate } = {}) {
  const paths = statePaths(env)
  const resolved = resolveEnv(env)
  const layout = resolveStateLayout(env)
  const activeBase = layout === 'canonical' ? join(paths.root, 'active') : paths.root
  const ovDirs = [paths.overnightDir, join(paths.root, 'overnight')]
  const { aliasMap, canonicalPools } = loadPoolContract(env, resolved)
  const sessions = readJson(paths.sessionsRegistryPath)
  const report = readJson(join(paths.overnightDir, 'overnight-report.json'))
  const lastTick = readText(join(paths.overnightDir, 'last-tick-status.txt'))

  const plist = collectPools(paths, activeBase, aliasMap, canonicalPools, sessions?.quotaObservations || [])
  const gate = await (runScaleGate ? runScaleGate({ env }) : defaultRunScaleGate(env))

  const alerts = []
  if (report && report.consecutiveFailures > 0) alerts.push({ level: 'warn', text: `Consecutive failures: ${report.consecutiveFailures}` })
  if (report && report.ok === false) alerts.push({ level: 'critical', text: `Run not ok (stop: ${report.stopReason})` })
  if (gate?.decision && !gate.decision.allow_dispatch) alerts.push({ level: 'warn', text: `Scale gate blocking dispatch (bottleneck: ${gate.decision.bottleneck})` })
  for (const p of plist) for (const c of p.cooldowns) alerts.push({ level: 'info', text: `${p.pool} cooldown ${c.key} until ${c.until}` })
  for (const e of report?.selfImprove?.errors || []) alerts.push({ level: 'warn', text: String(e) })

  const killSwitch = existsSync(paths.stopSwitchPath)
    || existsSync(join(paths.root, 'STOP_SWARM'))
    || existsSync(join(activeBase, 'STOP_SWARM'))

  return {
    generatedAt: new Date().toISOString(),
    stateRoot: paths.root,
    killSwitch,
    run: report && {
      ok: report.ok, mode: report.mode, stopReason: report.stopReason, ticks: report.ticksExecuted,
      consecutiveFailures: report.consecutiveFailures, discoveryRuns: report.discoveryRuns,
      elapsedMs: report.elapsedMs, writtenAt: report.writtenAt,
      ageMs: report.writtenAt ? Date.now() - Date.parse(report.writtenAt) : null,
      queueStats: report.queueStats, selfImprove: report.selfImprove
    },
    lastTick,
    recentTicks: recentJsonl(ovDirs, 'ticks.jsonl'),
    scaleHistory: recentJsonl(ovDirs, 'scale-events.jsonl'),
    pools: plist,
    queue: collectQueue(paths),
    scaleGate: gate,
    wishlists: collectWishlists(paths, activeBase),
    todos: jsonDir([paths.todosDir, join(activeBase, 'queue', 'todos'), join(paths.root, 'queue', 'todos')], (d, id) => ({
      id: d.todoId || d.id || id, parentTaskId: d.taskId || d.parentTaskId || null,
      state: d.state || d.status || 'pending', title: d.title || id,
      artifacts: Array.isArray(d.artifacts) ? d.artifacts.length : 0
    })),
    mentalModels: jsonDir([join(activeBase, 'mental-models'), join(paths.root, 'mental-models')], (d, id) => ({
      id: d.id || id, domain: d.domain || 'general', title: d.title || d.name || id,
      summary: d.summary || '', invariants: Array.isArray(d.invariants) ? d.invariants.length : 0,
      updatedAt: d.updatedAt || d.updated_at || null
    })),
    registries: collectRegistries(activeBase),
    activePeers: collectActivePeers(resolved.SWARM_WORKSPACE_ROOT),
    preflightRejections5h: collectPreflightRejections5h(ovDirs),
    sessionRotation: collectSessionRotation(paths),
    sessionsUpdatedAt: sessions?.updatedAt || null,
    quotaObservations: (sessions?.quotaObservations || []).map((o) => ({
      ...o,
      quotaPool: aliasMap.get(o.quotaPool) || o.quotaPool
    })),
    alerts
  }
}

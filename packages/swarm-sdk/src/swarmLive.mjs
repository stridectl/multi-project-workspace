/**
 * Framework-free swarmLive collectors for the live swarm-sdk server (#342).
 *
 * Ports of apps/api/src/routes/swarmLive.js semantics for
 * `swarm serve` (packages/swarm-sdk/src/server.mjs), which backs the
 * web dashboard panel (apps/web/src/swarm-panel.js) in production.
 * The Express app on :3001 is not the live :4100 server, so these
 * routes previously 404'd on the panel's only live API.
 *
 * Read-only except applyQueueVerdict, which delegates unchanged to
 * applyPlanReviewVerdict (governed CAS verdict; dry-run unless apply).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'
import {
  applyPlanReviewVerdict,
  queueStats,
  readQueue
} from '../../../apps/api/src/toolchain/dispatch/job-queue.js'

const defaultRunSystemctl = (args) =>
  execFileSync('systemctl', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000
  })

export function parseStatusLine(text) {
  const value = String(text || '').trim()
  const lower = value.toLowerCase()
  if (!value) throw Object.assign(new Error('empty_tick_status'), { code: 'malformed_tick_status' })
  let status = 'done'
  if (/\bfailed\b|\bfail\b/.test(lower)) status = 'failed'
  else if (/deferred/.test(lower)) status = 'deferred'
  else if (/queue_idle|\bidle\b/.test(lower)) status = 'idle'
  return { raw: value, status }
}

export function readLastTickStatus(paths) {
  const statusPath = join(paths.overnightDir, 'last-tick-status.txt')
  if (!existsSync(statusPath)) return { content: null, present: false }
  try {
    const parsed = parseStatusLine(readFileSync(statusPath, 'utf8'))
    return { content: parsed.raw, status: parsed.status, present: true }
  } catch {
    return { content: null, present: true, error: 'malformed' }
  }
}

const TZ_OFFSET_MINUTES = Object.freeze({
  UTC: 0, GMT: 0, IST: 330,
  CET: 60, CEST: 120, EET: 120, EEST: 180,
  EST: -300, EDT: -240, CST: -360, CDT: -300,
  MST: -420, MDT: -360, PST: -480, PDT: -420
})

/**
 * systemd NextElapseUSecRealtime arrives either as epoch microseconds
 * (integer string) or, on this host's systemd, human-local form
 * ("Tue 2026-12-15 16:15:00 IST"). Date.parse rejects the latter, so
 * parse it explicitly; unknown zone abbreviations degrade to null.
 */
export function parseSystemdTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const usec = parseInt(trimmed, 10)
    return usec > 0 ? new Date(Math.round(usec / 1000)).toISOString() : null
  }
  const m = trimmed.match(/^[A-Za-z]{3} (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([A-Za-z]+)$/)
  if (!m) return null
  const offset = TZ_OFFSET_MINUTES[m[7].toUpperCase()]
  if (offset === undefined) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) - offset * 60000
  return new Date(ms).toISOString()
}

export function getTimerInfo({ runSystemctl = defaultRunSystemctl } = {}) {
  try {
    const props = runSystemctl([
      '--user', 'show', 'swarm-overnight.timer', '--no-pager',
      '--property=ActiveState,UnitFileState,NextElapseUSecRealtime'
    ])
    const result = {}
    for (const line of String(props).trim().split('\n')) {
      const eq = line.indexOf('=')
      if (eq > 0) result[line.slice(0, eq)] = line.slice(eq + 1)
    }
    const timerState = result.ActiveState === 'active'
      ? 'active'
      : result.ActiveState === 'inactive' ? 'inactive' : 'unknown'
    const timerEnabled = ['enabled', 'enabled-runtime', 'linked', 'linked-runtime', 'static']
      .includes(result.UnitFileState)
    const nextTrigger = result.NextElapseUSecRealtime || null
    // #342: nextRun is the canonical field the panel reads; nextTrigger kept for compat.
    const nextRun = parseSystemdTimestamp(nextTrigger)
    return { timerState, timerEnabled, nextTrigger, nextRun }
  } catch {
    return { timerState: 'unknown', timerEnabled: false, nextTrigger: null, nextRun: null }
  }
}

export function getDropboxHealth({ runSystemctl = defaultRunSystemctl } = {}) {
  try {
    const props = runSystemctl([
      '--user', 'show', 'dropbox.service', '--no-pager', '--property=ActiveState'
    ])
    const activeState = String(props).trim().split('=')[1] || 'unknown'
    return { status: activeState, healthy: activeState === 'active' }
  } catch (error) {
    return { status: 'unknown', healthy: false, error: error.code || error.message }
  }
}

export function getQueueInfo(paths) {
  const queueDir = paths.queueActiveDir
  const tasks = readQueue(queueDir)
  const stats = queueStats(queueDir)
  const activeTasks = tasks
    .filter((t) => !['done', 'parked'].includes(t.state))
    .map((t) => ({
      taskId: t.taskId,
      state: t.state,
      priority: t.priority ?? null,
      jobs: (t.jobs || []).map((j) => ({
        id: j.id, type: j.type, status: j.status, verdict: j.verdict, reason: j.reason
      })),
      planSha256: t.planSha256 || t.plan_sha256 || t.jobs?.find((j) => j?.result?.planArtifact?.sha256)?.result?.planArtifact?.sha256 || null
    }))
  return { tasks: activeTasks, stats }
}

const stamp = (now) => ({
  generatedAt: new Date(now()).toISOString(),
  readOnly: true
})

export function collectLastTick({ env = process.env, now = Date.now } = {}) {
  return { ...stamp(now), ...readLastTickStatus(statePaths(env)) }
}

export function collectTimerInfo({ now = Date.now, runSystemctl } = {}) {
  return { ...stamp(now), ...getTimerInfo({ runSystemctl }) }
}

export function collectDropboxHealth({ now = Date.now, runSystemctl } = {}) {
  return { ...stamp(now), ...getDropboxHealth({ runSystemctl }) }
}

export function collectQueueActive({ env = process.env, now = Date.now } = {}) {
  return { ...stamp(now), ...getQueueInfo(statePaths(env)) }
}

/**
 * Governed plan-review verdict (panel ACCEPT/REJECT/PARK buttons).
 * Defaults to apply:true at the HTTP layer to mirror the Express route;
 * callers may pass apply:false for a dry run. CAS is enforced inside
 * applyPlanReviewVerdict (expectedRevision required when applying).
 */
export function applyQueueVerdict({
  env = process.env,
  now = Date.now,
  taskId,
  verdict,
  reason = '',
  expectedRevision,
  apply = true
} = {}) {
  const paths = statePaths(env)
  return applyPlanReviewVerdict(paths.queueActiveDir, taskId, {
    verdict,
    reason,
    reviewedAt: new Date(now()).toISOString(),
    expectedRevision,
    apply
  })
}

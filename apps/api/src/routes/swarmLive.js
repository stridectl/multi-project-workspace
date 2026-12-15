// Objective: Read-only swarm dashboard: health rollup, ring state, kill-switch status, and recent checkpoint ledger.
// Requirements: No mutations of any kind; every state path resolves through statePaths() per request so SWARM_STATE_DIR is honoured; missing or corrupt state files degrade to null/empty instead of erroring.
// Decisions: The route composes the existing read-only primitives (computeHealthRollup, readRingState, killSwitchPath) rather than reimplementing them; checkpoint ledger rows are read leniently (blank/malformed lines skipped) and the most recent N rows are returned.
// Relevant Files: apps/api/src/routes/swarmLive.js, apps/api/src/app.js, apps/api/test/swarmLive.test.js, scripts/swarm-state-paths.mjs, scripts/swarm-ring-state.mjs, apps/api/src/toolchain/dispatch/health-rollup.js, apps/api/src/toolchain/dispatch/overnight-supervisor.js
import { Router } from 'express'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computeHealthRollup, readJsonl } from '../toolchain/dispatch/health-rollup.js'
import { readRingState } from '../../../../scripts/swarm-ring-state.mjs'
import { killSwitchPath } from '../toolchain/dispatch/overnight-supervisor.js'
import { statePaths } from '../../../../scripts/swarm-state-paths.mjs'
import { readQueue, queueStats } from '../toolchain/dispatch/job-queue.js'
import { applyPlanReviewVerdict } from '../toolchain/dispatch/job-queue.js'

const MAX_RECENT_CHECKPOINT_ROWS = 50

function parseStatusLine(text) {
  const value = String(text || '').trim()
  const lower = value.toLowerCase()
  if (!value) throw Object.assign(new Error('empty_tick_status'), { code: 'malformed_tick_status' })
  let status = 'done'
  if (/\bfailed\b|\bfail\b/.test(lower)) status = 'failed'
  else if (/deferred/.test(lower)) status = 'deferred'
  else if (/queue_idle|\bidle\b/.test(lower)) status = 'idle'
  return { raw: value, status }
}

function readLastTickStatus(paths) {
  const statusPath = join(paths.overnightDir, 'last-tick-status.txt')
  if (!existsSync(statusPath)) return { content: null, present: false }
  try {
    const content = readFileSync(statusPath, 'utf8')
    const parsed = parseStatusLine(content)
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

// systemd emits NextElapseUSecRealtime as epoch usec or human-local
// ("Tue 2026-12-15 16:15:00 IST"); Date.parse rejects the latter (#342).
function parseSystemdTimestamp(value) {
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

async function getTimerInfo() {
  try {
    const { execFileSync } = await import('node:child_process')
    const props = execFileSync('systemctl', ['--user', 'show', 'swarm-overnight.timer', '--no-pager', '--property=ActiveState,UnitFileState,NextElapseUSecRealtime'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000
    })
    const result = {}
    for (const line of props.trim().split('\n')) {
      const [key, val] = line.split('=')
      if (key) result[key] = val
    }
    const timerState = result.ActiveState === 'active' ? 'active' : result.ActiveState === 'inactive' ? 'inactive' : 'unknown'
    const timerEnabled = ['enabled', 'enabled-runtime', 'linked', 'linked-runtime', 'static'].includes(result.UnitFileState)
    const nextTrigger = result.NextElapseUSecRealtime || null
    // #342: expose nextRun as the canonical field the UI reads; nextTrigger kept for
    // backward compatibility. Handles epoch-usec and human-local systemd formats.
    const nextRun = parseSystemdTimestamp(nextTrigger)
    return { timerState, timerEnabled, nextTrigger, nextRun }
  } catch {
    return { timerState: 'unknown', timerEnabled: false, nextTrigger: null, nextRun: null }
  }
}

async function getDropboxHealth() {
  try {
    const { execFileSync } = await import('node:child_process')
    const props = execFileSync('systemctl', ['--user', 'show', 'dropbox.service', '--no-pager', '--property=ActiveState'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000
    })
    const activeState = props.trim().split('=')[1] || 'unknown'
    return { status: activeState, healthy: activeState === 'active' }
  } catch (error) {
    return { status: 'unknown', healthy: false, error: error.code || error.message }
  }
}

function getQueueInfo(paths) {
  const queueDir = paths.queueActiveDir
  const tasks = readQueue(queueDir)
  const stats = queueStats(queueDir)
  const activeTasks = tasks
    .filter(t => !['done', 'parked'].includes(t.state))
    .map(t => ({
      taskId: t.taskId,
      state: t.state,
      priority: t.priority ?? null,
      jobs: (t.jobs || []).map(j => ({ id: j.id, type: j.type, status: j.status, verdict: j.verdict, reason: j.reason })),
      planSha256: t.planSha256 || t.plan_sha256 || null
    }))
  return { tasks: activeTasks, stats }
}

export function createSwarmLiveRouter({ env = process.env, now = Date.now } = {}) {
  const router = Router()

  router.get('/api/swarm/live', (_request, response) => {
    const paths = statePaths(env)
    const rollup = computeHealthRollup({ paths, nowMs: now() })
    const ledger = readJsonl(paths.checkpointLedgerPath)
    const recentRows = ledger.rows.slice(-MAX_RECENT_CHECKPOINT_ROWS)
    response.json({
      schema: 'swarm-live/v1',
      generatedAt: new Date(now()).toISOString(),
      readOnly: true,
      stateRoot: paths.root,
      health: rollup,
      ring: readRingState(paths.relayDir) ?? null,
      killSwitch: {
        active: existsSync(killSwitchPath(paths.overnightDir)),
        path: paths.stopSwitchPath
      },
      checkpointLedger: {
        path: paths.checkpointLedgerPath,
        present: ledger.present,
        malformedLinesSkipped: ledger.malformedLinesSkipped,
        rows: recentRows,
        returned: recentRows.length
      }
    })
  })

  router.get('/api/swarm/status/last-tick', (_request, response) => {
    const paths = statePaths(env)
    const lastTick = readLastTickStatus(paths)
    response.json({
      schema: 'swarm.last-tick/v1',
      generatedAt: new Date(now()).toISOString(),
      readOnly: true,
      ...lastTick
    })
  })

  router.get('/api/swarm/schedule/timer', async (_request, response) => {
    const timer = await getTimerInfo()
    response.json({
      schema: 'swarm.timer/v1',
      generatedAt: new Date(now()).toISOString(),
      readOnly: true,
      ...timer
    })
  })

  router.get('/api/swarm/health/dropbox', async (_request, response) => {
    const dropbox = await getDropboxHealth()
    response.json({
      schema: 'swarm.dropbox-health/v1',
      generatedAt: new Date(now()).toISOString(),
      readOnly: true,
      ...dropbox
    })
  })

  router.get('/api/swarm/queue/active', (_request, response) => {
    const paths = statePaths(env)
    const queueInfo = getQueueInfo(paths)
    response.json({
      schema: 'swarm.queue-active/v1',
      generatedAt: new Date(now()).toISOString(),
      readOnly: true,
      ...queueInfo
    })
  })

  router.post('/api/swarm/queue/:taskId/verdict', async (request, response) => {
    const paths = statePaths(env)
    const { taskId } = request.params
    const { verdict, reason = '', expectedRevision, apply = true } = request.body
    try {
      const result = applyPlanReviewVerdict(paths.queueActiveDir, taskId, {
        verdict,
        reason,
        reviewedAt: new Date(now()).toISOString(),
        expectedRevision,
        apply
      })
      if (result.ok) {
        response.json({
          schema: 'swarm.verdict/v1',
          generatedAt: new Date(now()).toISOString(),
          ok: true,
          task: result.task,
          verdict: result.verdict,
          applied: result.applied
        })
      } else {
        response.status(400).json({
          schema: 'swarm.verdict/v1',
          generatedAt: new Date(now()).toISOString(),
          ok: false,
          error: result.error || result.reason
        })
      }
    } catch (error) {
      response.status(400).json({
        schema: 'swarm.verdict/v1',
        generatedAt: new Date(now()).toISOString(),
        ok: false,
        error: error.message
      })
    }
  })

  return router
}
#!/usr/bin/env node
/**
 * Read-only 24-hour shadow observer. Freezes a candidate segment schedule at
 * round start, then compares observed leased workload events with the assigned
 * segment. It never dispatches work or mutates quota/queue/provider state.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { buildSegmentSchedule, ROUND_DURATION_MS, SEGMENT_COUNT, SEGMENT_DURATION_MS } from './swarm-segment-scheduler.mjs'
import { buildSegmentTelemetry } from './swarm-segment-telemetry.mjs'
import { statePaths } from './swarm-state-paths.mjs'

export function segmentForTimestamp(atMs, roundStartMs) {
  const offset = Number(atMs) - Number(roundStartMs)
  if (!Number.isFinite(offset) || offset < 0 || offset >= ROUND_DURATION_MS) return null
  const activeMs = SEGMENT_COUNT * SEGMENT_DURATION_MS
  if (offset >= activeMs) return { kind: 'reserve', segment: null }
  return { kind: 'segment', segment: Math.floor(offset / SEGMENT_DURATION_MS) + 1 }
}

export function evaluateShadowEvent(event, assignmentByPool, roundStartMs) {
  const actual = segmentForTimestamp(event.atMs, roundStartMs)
  const expectedSegment = assignmentByPool.get(event.pool) ?? null
  return {
    type: 'observed_event', pool: event.pool, atMs: event.atMs,
    source: event.source, status: event.status,
    actualWindow: actual?.kind ?? 'outside_round',
    actualSegment: actual?.segment ?? null,
    expectedSegment,
    withinAssignedSegment: Boolean(actual?.kind === 'segment' && expectedSegment === actual.segment),
    inReserve: actual?.kind === 'reserve',
    unassignedPool: expectedSegment === null
  }
}

export function summarizeShadowEvents(rows) {
  const events = rows.filter((row) => row.type === 'observed_event')
  return {
    observedEvents: events.length,
    matchedAssignedSegment: events.filter((row) => row.withinAssignedSegment).length,
    outsideAssignedSegment: events.filter((row) => row.actualWindow === 'segment' && !row.withinAssignedSegment).length,
    reserveEvents: events.filter((row) => row.inReserve).length,
    unassignedPoolEvents: events.filter((row) => row.unassignedPool).length,
    outsideRoundEvents: events.filter((row) => row.actualWindow === 'outside_round').length
  }
}

function argsOf(argv) {
  const args = { stateDir: null, round: 1, roundStart: null, durationMs: ROUND_DURATION_MS, pollMs: 60000, output: null }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--state-dir') args.stateDir = argv[++i]
    else if (key === '--round') args.round = Number(argv[++i])
    else if (key === '--round-start') args.roundStart = argv[++i]
    else if (key === '--duration-ms') args.durationMs = Number(argv[++i])
    else if (key === '--poll-ms') args.pollMs = Number(argv[++i])
    else if (key === '--output') args.output = argv[++i]
    else if (key === '--help' || key === '-h') args.help = true
    else throw new Error(`unknown_argument:${key}`)
  }
  return args
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function main() {
  const args = argsOf(process.argv.slice(2))
  if (args.help) {
    process.stdout.write('Usage: node scripts/swarm-segment-shadow-observer.mjs --round-start ISO --output FILE [--state-dir DIR] [--round N] [--duration-ms 86400000] [--poll-ms 60000]\n')
    return
  }
  const roundStartMs = Date.parse(args.roundStart ?? '')
  if (!Number.isFinite(roundStartMs)) throw new Error('round_start_required')
  if (!Number.isFinite(args.durationMs) || args.durationMs <= 0 || args.durationMs > ROUND_DURATION_MS) throw new Error('duration_ms_invalid')
  if (!Number.isFinite(args.pollMs) || args.pollMs < 10000) throw new Error('poll_ms_invalid_min_10000')
  if (!args.output) throw new Error('output_required')
  const output = resolve(args.output)
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
  const paths = statePaths(args.stateDir ? { ...process.env, SWARM_STATE_DIR: args.stateDir } : process.env)
  const telemetryPaths = { reportsDir: paths.reportsDir, poolCallsPath: paths.poolCallsPath, registryPath: paths.sessionsRegistryPath }

  // Wait for the declared round boundary. No provider or queue activity occurs.
  while (Date.now() < roundStartMs) await sleep(Math.min(10000, roundStartMs - Date.now()))
  const initial = buildSegmentTelemetry({ ...telemetryPaths, nowMs: roundStartMs })
  const schedule = buildSegmentSchedule({
    pools: initial.pools, events: initial.events, nowMs: roundStartMs,
    roundNumber: args.round, roundStartAt: new Date(roundStartMs).toISOString()
  })
  const assignmentByPool = new Map(schedule.segments.flatMap((segment) => segment.pools.map((item) => [item.pool, segment.segment])))
  const seen = new Set()
  const rows = []
  const append = (row) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`
    appendFileSync(output, line, { encoding: 'utf8', mode: 0o600 })
    rows.push(row)
  }
  writeFileSync(output, '', { flag: 'wx', mode: 0o600 })
  append({ type: 'shadow_round_started', roundNumber: args.round, roundStartAt: schedule.roundStartAt, roundEndAt: new Date(roundStartMs + args.durationMs).toISOString(), schedule, initialQuality: initial.quality })

  const endMs = roundStartMs + args.durationMs
  let interrupted = false
  const onStop = () => { interrupted = true }
  process.once('SIGINT', onStop)
  process.once('SIGTERM', onStop)
  while (Date.now() < endMs && !interrupted) {
    const nowMs = Date.now()
    const snapshot = buildSegmentTelemetry({ ...telemetryPaths, nowMs })
    for (const event of snapshot.events) {
      if (event.atMs < roundStartMs || event.atMs >= endMs) continue
      const id = event.eventId || `${event.pool}:${event.atMs}:${event.status}`
      if (seen.has(id)) continue
      seen.add(id)
      append(evaluateShadowEvent(event, assignmentByPool, roundStartMs))
    }
    await sleep(Math.min(args.pollMs, Math.max(1000, endMs - Date.now())))
  }
  append({ type: interrupted ? 'shadow_round_interrupted' : 'shadow_round_completed', summary: summarizeShadowEvents(rows), finalQuality: buildSegmentTelemetry({ ...telemetryPaths, nowMs: Date.now() }).quality })
  process.removeListener('SIGINT', onStop)
  process.removeListener('SIGTERM', onStop)
}

const isMain = process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href
if (isMain) main().catch((error) => {
  process.stderr.write(`swarm-segment-shadow-observer: ${error.message}\n`)
  process.exitCode = 1
})

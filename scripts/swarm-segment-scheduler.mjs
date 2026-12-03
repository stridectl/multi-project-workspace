#!/usr/bin/env node
/**
 * Performance-ranked 24-hour swarm segment planner.
 * Pure scheduling policy + JSON-input CLI. No dispatch, probes or state mutation.
 */
import { readFileSync, writeFileSync } from 'node:fs'

export const ROUND_DURATION_MS = 24 * 60 * 60 * 1000
export const SEGMENT_DURATION_MS = 5 * 60 * 60 * 1000
export const SEGMENT_COUNT = 4
export const RESERVE_DURATION_MS = 4 * 60 * 60 * 1000
export const LATENCY_TARGET_MS = 5 * 60 * 1000
export const PERFORMANCE_WINDOW_WEIGHTS = Object.freeze({
  fiveHour: 0.40, daily: 0.30, weekly: 0.20, monthly: 0.10
})
export const PERFORMANCE_COMPONENT_WEIGHTS = Object.freeze({
  success: 0.65, latency: 0.15, timeout: 0.15, retry: 0.05
})
export const PERFORMANCE_PRIOR_SCORE = 0.5
export const PERFORMANCE_PRIOR_SAMPLES = 2

const WINDOWS = Object.freeze([
  ['fiveHour', 5 * 60 * 60 * 1000],
  ['daily', 24 * 60 * 60 * 1000],
  ['weekly', 7 * 24 * 60 * 60 * 1000],
  ['monthly', 30 * 24 * 60 * 60 * 1000]
])
const SUCCESS_STATUSES = new Set([
  'ok', 'success', 'completed', 'ok_no_findings',
  'ok_after_failover', 'ok_after_model_retry'
])
const TIMEOUT_CLASSES = new Set([
  'timeout', 'hard_timeout', 'stall_killed', 'deadline_exceeded',
  'process_timeout', 'task_timeout'
])

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value))

function eventTime(event) {
  const raw = event?.atMs ?? event?.timestampMs ?? event?.at ?? event?.timestamp
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}
function statusOf(event) { return String(event?.status ?? '').trim().toLowerCase() }
function successOf(event) {
  const status = statusOf(event)
  return SUCCESS_STATUSES.has(status) || status.startsWith('ok_')
}
function timeoutOf(event) {
  const failure = String(event?.failureClass ?? event?.failure_class ?? '').toLowerCase()
  return TIMEOUT_CLASSES.has(failure) || TIMEOUT_CLASSES.has(statusOf(event))
}
function retriesOf(event) {
  const n = Number(event?.retryCount ?? event?.retries ?? event?.retry_count ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}
function elapsedOf(event) {
  const n = Number(event?.activeMs ?? event?.elapsedMs ?? event?.durationMs)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function scoreWindow(events, targetMs) {
  const usable = events.filter((event) => statusOf(event) !== '')
  const n = usable.length
  if (!n) return {
    score: PERFORMANCE_PRIOR_SCORE, confidence: 0, samples: 0,
    successRate: null, timeoutRate: null, medianLatencyMs: null, averageRetries: null
  }

  const successes = usable.filter(successOf).length
  const timeouts = usable.filter(timeoutOf).length
  const latencies = usable.map(elapsedOf).filter((v) => v !== null).sort((a, b) => a - b)
  const retries = usable.reduce((sum, event) => sum + retriesOf(event), 0)
  const successRate = successes / n
  const timeoutRate = timeouts / n
  const averageRetries = retries / n
  const medianLatencyMs = latencies.length
    ? (latencies.length % 2
        ? latencies[(latencies.length - 1) / 2]
        : (latencies[latencies.length / 2 - 1] + latencies[latencies.length / 2]) / 2)
    : null

  // Missing latency telemetry is neutral, never interpreted as zero latency.
  const latencyScore = medianLatencyMs === null
    ? PERFORMANCE_PRIOR_SCORE
    : clamp(1 - (medianLatencyMs / Math.max(1, targetMs)) * 0.5)
  const retryScore = 1 / (1 + averageRetries)
  const observed =
    successRate * PERFORMANCE_COMPONENT_WEIGHTS.success +
    latencyScore * PERFORMANCE_COMPONENT_WEIGHTS.latency +
    (1 - timeoutRate) * PERFORMANCE_COMPONENT_WEIGHTS.timeout +
    retryScore * PERFORMANCE_COMPONENT_WEIGHTS.retry
  const confidence = n / (n + PERFORMANCE_PRIOR_SAMPLES)
  const score = (observed * n + PERFORMANCE_PRIOR_SCORE * PERFORMANCE_PRIOR_SAMPLES) /
    (n + PERFORMANCE_PRIOR_SAMPLES)

  return { score, confidence, samples: n, successRate, timeoutRate, medianLatencyMs, averageRetries }
}

/** Score one pool across 5h / 24h / 7d / 30d rolling windows. */
export function scorePoolPerformance(pool, events = [], {
  nowMs = Date.now(), latencyTargetMs = LATENCY_TARGET_MS
} = {}) {
  const poolEvents = events.filter((event) =>
    String(event?.quotaPool ?? event?.pool ?? '') === String(pool))
  const windows = {}
  let score = 0
  for (const [name, durationMs] of WINDOWS) {
    const selected = poolEvents.filter((event) => {
      const at = eventTime(event)
      return at !== null && at <= nowMs && at >= nowMs - durationMs
    })
    windows[name] = scoreWindow(selected, latencyTargetMs)
    score += windows[name].score * PERFORMANCE_WINDOW_WEIGHTS[name]
  }
  const confidence = Object.entries(PERFORMANCE_WINDOW_WEIGHTS)
    .reduce((sum, [name, weight]) => sum + windows[name].confidence * weight, 0)
  return {
    pool: String(pool), score, scorePct: Number((score * 100).toFixed(2)),
    confidence: Number(confidence.toFixed(4)), windows
  }
}

function normalizePools(pools) {
  const seen = new Set()
  const result = []
  for (const value of Array.isArray(pools) ? pools : []) {
    const item = typeof value === 'string' ? { pool: value } : value
    const pool = String(item?.pool ?? item?.quotaPool ?? '').trim()
    if (!pool || seen.has(pool)) continue
    seen.add(pool)
    result.push({
      pool, admitted: item.admitted !== false, available: item.available !== false,
      disabled: item.disabled === true, cooldownUntil: item.cooldownUntil ?? null
    })
  }
  return result
}

/**
 * Rank eligible pools into four performance bands and rotate those bands through
 * the four clock segments each round. Every eligible pool appears exactly once.
 */
export function buildSegmentSchedule({
  pools, events = [], nowMs = Date.now(), roundNumber = 1,
  roundStartAt = new Date(nowMs).toISOString(), latencyTargetMs = LATENCY_TARGET_MS
} = {}) {
  const round = Math.max(1, Math.floor(Number(roundNumber) || 1))
  const startMs = Date.parse(roundStartAt)
  if (!Number.isFinite(startMs)) throw new Error('round_start_invalid')
  const normalized = normalizePools(pools)
  const eligible = []
  const unavailable = []

  for (const item of normalized) {
    const cooling = item.cooldownUntil && Date.parse(item.cooldownUntil) > nowMs
    if (!item.admitted || !item.available || item.disabled || cooling) {
      unavailable.push({
        pool: item.pool,
        reason: !item.admitted ? 'quota_not_admitted'
          : item.disabled ? 'disabled' : cooling ? 'cooldown_active' : 'unavailable'
      })
    } else eligible.push(item)
  }

  const inputOrder = eligible.map((item) => item.pool)
  const offset = inputOrder.length ? (round - 1) % inputOrder.length : 0
  const tieRank = new Map(inputOrder.map((pool, index) =>
    [pool, (index - offset + inputOrder.length) % inputOrder.length]))
  const ranked = eligible.map((item) => ({
    ...item,
    performance: scorePoolPerformance(item.pool, events, { nowMs, latencyTargetMs })
  })).sort((a, b) => {
    const delta = b.performance.score - a.performance.score
    return Math.abs(delta) > 1e-12 ? delta : tieRank.get(a.pool) - tieRank.get(b.pool)
  })

  const segments = Array.from({ length: SEGMENT_COUNT }, (_, index) => ({
    segment: index + 1,
    durationMs: SEGMENT_DURATION_MS,
    startAt: new Date(startMs + index * SEGMENT_DURATION_MS).toISOString(),
    endAt: new Date(startMs + (index + 1) * SEGMENT_DURATION_MS).toISOString(),
    performanceBand: ((index - ((round - 1) % SEGMENT_COUNT) + SEGMENT_COUNT) % SEGMENT_COUNT) + 1,
    pools: []
  }))

  ranked.forEach((item, rankIndex) => {
    const band = Math.min(SEGMENT_COUNT - 1,
      Math.floor(rankIndex * SEGMENT_COUNT / Math.max(1, ranked.length)))
    const segmentIndex = (band + round - 1) % SEGMENT_COUNT
    segments[segmentIndex].pools.push({
      pool: item.pool, rank: rankIndex + 1, performanceBand: band + 1,
      score: item.performance.scorePct, confidence: item.performance.confidence,
      performance: item.performance
    })
  })

  const reserveStart = startMs + SEGMENT_COUNT * SEGMENT_DURATION_MS
  const reserve = {
    durationMs: RESERVE_DURATION_MS,
    startAt: new Date(reserveStart).toISOString(),
    endAt: new Date(startMs + ROUND_DURATION_MS).toISOString(),
    purpose: ['recovery', 'deferred_work', 'overflow', 'checkpoint_and_reconciliation']
  }
  const assigned = segments.flatMap((segment) => segment.pools.map((item) => item.pool))
  if (new Set(assigned).size !== assigned.length) throw new Error('pool_assigned_to_multiple_segments')
  if (assigned.length !== eligible.length) throw new Error('eligible_pool_assignment_incomplete')

  return {
    schema: 'swarm-segment-schedule/v1',
    generatedAt: new Date(nowMs).toISOString(),
    roundNumber: round,
    roundStartAt: new Date(startMs).toISOString(),
    roundEndAt: new Date(startMs + ROUND_DURATION_MS).toISOString(),
    roundDurationMs: ROUND_DURATION_MS,
    segmentDurationMs: SEGMENT_DURATION_MS,
    segmentCount: SEGMENT_COUNT,
    reserve,
    policy: {
      performanceWindows: PERFORMANCE_WINDOW_WEIGHTS,
      componentWeights: PERFORMANCE_COMPONENT_WEIGHTS,
      neutralPriorScore: PERFORMANCE_PRIOR_SCORE,
      neutralPriorSamples: PERFORMANCE_PRIOR_SAMPLES,
      oneSegmentPerPoolPerRound: true,
      unavailablePoolPolicy: 'skip_and_reconsider_next_round',
      segmentPositionRotation: 'rotate_per_round',
      allocation: 'performance_quartiles'
    },
    eligiblePoolCount: eligible.length,
    unavailable,
    segments
  }
}

function parseArgs(argv) {
  const opts = { input: null, output: null, round: 1, roundStart: null, now: Date.now() }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--input') opts.input = argv[++i]
    else if (arg === '--output') opts.output = argv[++i]
    else if (arg === '--round') opts.round = Number(argv[++i])
    else if (arg === '--round-start') opts.roundStart = argv[++i]
    else if (arg === '--now') opts.now = Date.parse(argv[++i])
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error('unknown_argument:' + arg)
  }
  return opts
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write('Usage: node scripts/swarm-segment-scheduler.mjs --input <pools-and-events.json> [--round N] [--round-start ISO] [--output file]\n')
    } else {
      if (!opts.input) throw new Error('input_required')
      if (!Number.isFinite(opts.now)) throw new Error('now_invalid')
      const input = JSON.parse(readFileSync(opts.input, 'utf8'))
      const schedule = buildSegmentSchedule({
        pools: input.pools, events: input.events || [], nowMs: opts.now,
        roundNumber: opts.round, roundStartAt: opts.roundStart || new Date(opts.now).toISOString()
      })
      const output = JSON.stringify(schedule, null, 2) + '\n'
      if (opts.output) writeFileSync(opts.output, output, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      else process.stdout.write(output)
    }
  } catch (error) {
    process.stderr.write(String(error?.message || error) + '\n')
    process.exitCode = 1
  }
}

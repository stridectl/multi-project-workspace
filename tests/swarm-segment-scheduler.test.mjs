// Objective: Cover the pure scheduler policy and JSON CLI of
// scripts/swarm-segment-scheduler.mjs: round geometry, quartile bands,
// per-round rotation, unavailable pools, performance scoring, and CLI I/O
// contracts. Requirements: deterministic fixtures and temp files only; no
// network, no dispatch, no real workspace state.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ROUND_DURATION_MS, SEGMENT_DURATION_MS, SEGMENT_COUNT, RESERVE_DURATION_MS,
  PERFORMANCE_WINDOW_WEIGHTS, PERFORMANCE_COMPONENT_WEIGHTS,
  buildSegmentSchedule, scorePoolPerformance
} from '../scripts/swarm-segment-scheduler.mjs'

const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const CLI = new URL('../scripts/swarm-segment-scheduler.mjs', import.meta.url).pathname
const ISO = (ms) => new Date(ms).toISOString()

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeInput(dir, pools, events = []) {
  const file = join(dir, 'input.json')
  writeFileSync(file, JSON.stringify({ pools, events }))
  return file
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
}

/** Eight pools with descending success counts, so scores rank deterministically. */
function scoredPools() {
  const successes = [10, 9, 8, 7, 6, 5, 4, 3]
  const pools = successes.map((k) => `p-${String(k).padStart(2, '0')}`)
  const events = pools.flatMap((pool, index) => Array.from({ length: 10 }, (_, n) => ({
    pool,
    status: n < successes[index] ? 'ok' : 'exit_2',
    elapsedMs: 60_000,
    retryCount: 0,
    atMs: NOW - n * 60_000
  })))
  return { pools, events }
}

function rankedPools(schedule) {
  return schedule.segments.flatMap((segment) => segment.pools)
    .sort((a, b) => a.rank - b.rank)
}

function segmentForPool(schedule, pool) {
  return schedule.segments.find((segment) => segment.pools.some((item) => item.pool === pool))
}

test('round geometry is four 5h segments followed by a 4h reserve', () => {
  const schedule = buildSegmentSchedule({
    pools: ['a', 'b', 'c', 'd'],
    nowMs: NOW,
    roundNumber: 1,
    roundStartAt: ISO(NOW)
  })

  assert.equal(schedule.schema, 'swarm-segment-schedule/v1')
  assert.equal(schedule.segmentCount, SEGMENT_COUNT)
  assert.equal(schedule.segmentDurationMs, SEGMENT_DURATION_MS)
  assert.equal(schedule.roundDurationMs, ROUND_DURATION_MS)
  assert.equal(schedule.roundEndAt, ISO(NOW + ROUND_DURATION_MS))
  assert.deepEqual(schedule.segments.map((segment) => segment.startAt), [
    ISO(NOW),
    ISO(NOW + 5 * 3600 * 1000),
    ISO(NOW + 10 * 3600 * 1000),
    ISO(NOW + 15 * 3600 * 1000)
  ])
  assert.equal(schedule.segments[3].endAt, ISO(NOW + 20 * 3600 * 1000))
  assert.equal(schedule.reserve.startAt, ISO(NOW + 20 * 3600 * 1000))
  assert.equal(schedule.reserve.endAt, ISO(NOW + ROUND_DURATION_MS))
  assert.equal(schedule.reserve.durationMs, RESERVE_DURATION_MS)
  assert.deepEqual(schedule.reserve.purpose, [
    'recovery', 'deferred_work', 'overflow', 'checkpoint_and_reconciliation'
  ])
  assert.equal(schedule.policy.oneSegmentPerPoolPerRound, true)
  assert.equal(schedule.policy.allocation, 'performance_quartiles')
  for (let i = 1; i < 4; i += 1) assert.equal(schedule.segments[i - 1].endAt, schedule.segments[i].startAt)
})

test('eligible pools are split into four performance quartiles, each pool once', () => {
  const { pools, events } = scoredPools()
  const schedule = buildSegmentSchedule({
    pools, events, nowMs: NOW, roundNumber: 1, roundStartAt: ISO(NOW)
  })

  assert.equal(schedule.eligiblePoolCount, 8)
  assert.equal(schedule.unavailable.length, 0)
  assert.deepEqual(schedule.segments.map((segment) => segment.pools.length), [2, 2, 2, 2])
  assert.deepEqual(schedule.segments.map((segment) => segment.performanceBand), [1, 2, 3, 4])

  const expected = [
    ['p-10', 'p-09'],
    ['p-08', 'p-07'],
    ['p-06', 'p-05'],
    ['p-04', 'p-03']
  ]
  schedule.segments.forEach((segment, index) => {
    assert.deepEqual(segment.pools.map((item) => item.pool), expected[index])
    assert.deepEqual(segment.pools.map((item) => item.rank), [index * 2 + 1, index * 2 + 2])
    assert.deepEqual(segment.pools.map((item) => item.performanceBand), [index + 1, index + 1])
    assert.ok(segment.pools[0].score >= segment.pools[1].score)
  })

  const assigned = schedule.segments.flatMap((segment) => segment.pools.map((item) => item.pool))
  assert.equal(new Set(assigned).size, 8)
})

test('unavailable pools are excluded and reported with reasons', () => {
  const schedule = buildSegmentSchedule({
    pools: [
      'plain-pool',
      { pool: 'object-pool', admitted: true, available: true, disabled: false },
      { pool: 'not-admitted', admitted: false },
      { pool: 'disabled-pool', disabled: true },
      { pool: 'no-capacity', available: false },
      { pool: 'cooling', cooldownUntil: ISO(NOW + 60_000) },
      { pool: 'expired-cooldown', cooldownUntil: ISO(NOW - 60_000) }
    ],
    nowMs: NOW,
    roundStartAt: ISO(NOW)
  })

  assert.equal(schedule.eligiblePoolCount, 3)
  assert.deepEqual(schedule.unavailable.map((entry) => [entry.pool, entry.reason]), [
    ['not-admitted', 'quota_not_admitted'],
    ['disabled-pool', 'disabled'],
    ['no-capacity', 'unavailable'],
    ['cooling', 'cooldown_active']
  ])
  const assigned = schedule.segments.flatMap((segment) => segment.pools.map((item) => item.pool))
  assert.deepEqual([...assigned].sort(), ['expired-cooldown', 'object-pool', 'plain-pool'])
})

test('band-to-segment position rotates every round and wraps at round five', () => {
  const { pools, events } = scoredPools()

  for (let round = 1; round <= 5; round += 1) {
    const schedule = buildSegmentSchedule({
      pools, events, nowMs: NOW, roundNumber: round,
      roundStartAt: ISO(NOW + (round - 1) * ROUND_DURATION_MS)
    })
    const top = schedule.segments.flatMap((segment) => segment.pools).find((item) => item.rank === 1)
    const segment = segmentForPool(schedule, top.pool)
    const expectedSegment = ((round - 1) % 4) + 1

    assert.equal(schedule.roundStartAt, ISO(NOW + (round - 1) * ROUND_DURATION_MS))
    assert.equal(top.performanceBand, 1)
    assert.equal(segment.performanceBand, 1)
    assert.equal(segment.segment, expectedSegment)
    assert.deepEqual(
      schedule.segments.find((candidate) => candidate.segment === expectedSegment).pools.map((item) => item.pool),
      [top.pool, rankedPools(schedule)[1].pool]
    )
  }
})

test('score ties fall back to input order rotated by the round', () => {
  const pools = ['pool-a', 'pool-b', 'pool-c', 'pool-d']
  const expected = [
    ['pool-a', 'pool-b', 'pool-c', 'pool-d'],
    ['pool-b', 'pool-c', 'pool-d', 'pool-a'],
    ['pool-c', 'pool-d', 'pool-a', 'pool-b'],
    ['pool-d', 'pool-a', 'pool-b', 'pool-c']
  ]

  for (let round = 1; round <= 4; round += 1) {
    const schedule = buildSegmentSchedule({
      pools, nowMs: NOW, roundNumber: round, roundStartAt: ISO(NOW)
    })
    assert.deepEqual(rankedPools(schedule).map((item) => item.pool), expected[round - 1])
    assert.ok(rankedPools(schedule).every((item) => item.score === 50))
    assert.ok(rankedPools(schedule).every((item) => Math.abs(item.performance.score - 0.5) < 1e-12))
  }
})

test('performance windows use the documented weights and sample counts', () => {
  const events = [
    { pool: 'windowed', status: 'ok', elapsedMs: 60_000, atMs: NOW - 60_000 },
    { pool: 'windowed', status: 'ok', elapsedMs: 60_000, atMs: NOW - 120_000 },
    { pool: 'windowed', status: 'exit_2', elapsedMs: 60_000, atMs: NOW - 6 * 3600 * 1000 },
    { pool: 'windowed', status: 'exit_2', elapsedMs: 60_000, atMs: NOW - 7 * 3600 * 1000 },
    { pool: 'windowed', status: 'ok', elapsedMs: 60_000, atMs: NOW - 6 * 24 * 3600 * 1000 },
    { pool: 'windowed', status: 'ok', elapsedMs: 60_000, atMs: NOW - 6.5 * 24 * 3600 * 1000 },
    { pool: 'windowed', status: 'exit_1', elapsedMs: 60_000, atMs: NOW - 20 * 24 * 3600 * 1000 },
    { pool: 'windowed', status: 'exit_1', elapsedMs: 60_000, atMs: NOW - 21 * 24 * 3600 * 1000 }
  ]
  const result = scorePoolPerformance('windowed', events, { nowMs: NOW })

  assert.deepEqual(
    Object.fromEntries(Object.entries(result.windows).map(([name, window]) => [name, window.samples])),
    { fiveHour: 2, daily: 4, weekly: 6, monthly: 8 }
  )
  assert.ok(result.windows.fiveHour.score > result.windows.daily.score)

  const weighted = Object.entries(result.windows)
    .reduce((sum, [name, window]) => sum + window.score * PERFORMANCE_WINDOW_WEIGHTS[name], 0)
  assert.ok(Math.abs(result.score - weighted) < 1e-12)
  const weightedConfidence = Object.entries(result.windows)
    .reduce((sum, [name, window]) => sum + window.confidence * PERFORMANCE_WINDOW_WEIGHTS[name], 0)
  assert.ok(Math.abs(result.confidence - weightedConfidence) < 1e-4)
  assert.equal(result.scorePct, Number((result.score * 100).toFixed(2)))

  assert.deepEqual(PERFORMANCE_WINDOW_WEIGHTS, { fiveHour: 0.40, daily: 0.30, weekly: 0.20, monthly: 0.10 })
  assert.deepEqual(Object.values(PERFORMANCE_COMPONENT_WEIGHTS), [0.65, 0.15, 0.15, 0.05])
})

test('missing latency telemetry is neutral and distinct from zero latency', () => {
  const missing = scorePoolPerformance('missing-latency', [
    { pool: 'missing-latency', status: 'ok', atMs: NOW - 60_000, retryCount: 0 }
  ], { nowMs: NOW })
  const fiveHour = missing.windows.fiveHour

  assert.equal(fiveHour.samples, 1)
  assert.equal(fiveHour.medianLatencyMs, null)
  assert.equal(fiveHour.successRate, 1)
  assert.equal(fiveHour.timeoutRate, 0)
  assert.equal(fiveHour.averageRetries, 0)
  assert.equal(missing.scorePct, 64.17)
  assert.ok(missing.score > 0.6 && missing.score < 0.66)

  const zeroLatency = scorePoolPerformance('zero-latency', [
    { pool: 'zero-latency', status: 'ok', elapsedMs: 0, atMs: NOW - 60_000 }
  ], { nowMs: NOW })
  assert.equal(zeroLatency.scorePct, 66.67)
})

test('timeouts and retries are counted from failureClass and retryCount', () => {
  const result = scorePoolPerformance('flaky-pool', [
    {
      pool: 'flaky-pool',
      status: 'exit_2',
      failureClass: 'timeout',
      retryCount: 2,
      elapsedMs: 10_000_000,
      atMs: NOW - 60_000
    }
  ], { nowMs: NOW })

  const fiveHour = result.windows.fiveHour

  assert.equal(fiveHour.successRate, 0)
  assert.equal(fiveHour.timeoutRate, 1)
  assert.equal(fiveHour.averageRetries, 2)
  assert.equal(fiveHour.medianLatencyMs, 10_000_000)
  assert.equal(result.scorePct, 33.89)
  assert.ok(result.score < 0.5)

  const byStatus = scorePoolPerformance('status-timeout', [
    { pool: 'status-timeout', status: 'timeout', elapsedMs: 1_000, atMs: NOW - 60_000 }
  ], { nowMs: NOW })
  assert.equal(byStatus.windows.fiveHour.timeoutRate, 1)
})

test('CLI emits a schedule on stdout and validates its arguments', (t) => {
  const dir = tempDir(t, 'segment-scheduler-cli-')
  const input = writeInput(dir, ['alpha', 'beta'], [
    { pool: 'alpha', status: 'ok', elapsedMs: 60_000, atMs: NOW - 60_000 }
  ])

  const valid = runCli(['--input', input, '--round', '2', '--round-start', ISO(NOW), '--now', ISO(NOW)])
  assert.equal(valid.status, 0, valid.stderr)
  const schedule = JSON.parse(valid.stdout)
  assert.equal(schedule.schema, 'swarm-segment-schedule/v1')
  assert.equal(schedule.roundNumber, 2)
  assert.equal(schedule.roundStartAt, ISO(NOW))
  assert.equal(schedule.eligiblePoolCount, 2)
  assert.equal(schedule.segments.length, 4)
  assert.deepEqual(
    schedule.segments.flatMap((segment) => segment.pools.map((pool) => pool.pool)).sort(),
    ['alpha', 'beta']
  )
  assert.equal(schedule.reserve.startAt, ISO(NOW + 20 * 3600 * 1000))

  const missingInput = runCli(['--now', ISO(NOW)])
  assert.equal(missingInput.status, 1)
  assert.match(missingInput.stderr, /input_required/)

  const unknownArg = runCli(['--input', input, '--bogus', '1'])
  assert.equal(unknownArg.status, 1)
  assert.match(unknownArg.stderr, /unknown_argument:--bogus/)

  const invalidNow = runCli(['--input', input, '--now', 'not-a-date'])
  assert.equal(invalidNow.status, 1)
  assert.match(invalidNow.stderr, /now_invalid/)

  const invalidStart = runCli(['--input', input, '--now', ISO(NOW), '--round-start', 'not-a-date'])
  assert.equal(invalidStart.status, 1)
  assert.match(invalidStart.stderr, /round_start_invalid/)

  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Usage: node scripts\/swarm-segment-scheduler\.mjs/)
})

test('CLI writes a private output file and refuses to overwrite one', (t) => {
  const dir = tempDir(t, 'segment-scheduler-out-')
  const input = writeInput(dir, ['solo'])
  const existing = join(dir, 'existing.json')
  writeFileSync(existing, 'sentinel\n')

  const refused = runCli(['--input', input, '--now', ISO(NOW), '--output', existing])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /EEXIST/)
  assert.equal(readFileSync(existing, 'utf8'), 'sentinel\n')

  const fresh = join(dir, 'fresh.json')
  const written = runCli(['--input', input, '--now', ISO(NOW), '--output', fresh])
  assert.equal(written.status, 0, written.stderr)
  assert.equal(written.stdout, '')
  assert.equal((statSync(fresh).mode & 0o777), 0o600)
  const schedule = JSON.parse(readFileSync(fresh, 'utf8'))
  assert.equal(schedule.eligiblePoolCount, 1)
  assert.equal(schedule.segments.reduce((sum, segment) => sum + segment.pools.length, 0), 1)
})
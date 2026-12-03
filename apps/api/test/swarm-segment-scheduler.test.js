import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ROUND_DURATION_MS, SEGMENT_DURATION_MS, SEGMENT_COUNT, RESERVE_DURATION_MS,
  PERFORMANCE_WINDOW_WEIGHTS, buildSegmentSchedule, scorePoolPerformance
} from '../../../scripts/swarm-segment-scheduler.mjs'

const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const POOLS = Array.from({ length: 20 }, (_, i) => 'pool-' + String(i + 1).padStart(2, '0'))
const makeEvents = (pool, count, status = 'ok', elapsedMs = 60_000) =>
  Array.from({ length: count }, (_, i) => ({
    pool, status, elapsedMs, atMs: NOW - i * 60_000, retryCount: 0
  }))

test('round geometry is four five-hour segments plus four-hour reserve', () => {
  assert.equal(SEGMENT_COUNT * SEGMENT_DURATION_MS + RESERVE_DURATION_MS, ROUND_DURATION_MS)
  assert.equal(ROUND_DURATION_MS, 24 * 60 * 60 * 1000)
})

test('performance windows sum to one and successful pools score above failing pools', () => {
  assert.ok(Math.abs(Object.values(PERFORMANCE_WINDOW_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-12)
  const events = [...makeEvents('strong', 10), ...makeEvents('weak', 10, 'exit_2')]
  assert.ok(scorePoolPerformance('strong', events, { nowMs: NOW }).score >
    scorePoolPerformance('weak', events, { nowMs: NOW }).score)
})

test('events are classified into their correct rolling performance windows', () => {
  const result = scorePoolPerformance('windowed', [
    { pool: 'windowed', status: 'ok', atMs: NOW - 6 * 60 * 60 * 1000 }
  ], { nowMs: NOW })
  assert.equal(result.windows.fiveHour.samples, 0)
  assert.equal(result.windows.daily.samples, 1)
  assert.equal(result.windows.weekly.samples, 1)
  assert.equal(result.windows.monthly.samples, 1)
})

test('20 eligible pools are divided into four performance bands of five', () => {
  const events = POOLS.flatMap((pool, index) => makeEvents(pool, 10, index < 5 ? 'ok' : 'exit_2'))
  const schedule = buildSegmentSchedule({
    pools: POOLS, events, nowMs: NOW, roundNumber: 1,
    roundStartAt: new Date(NOW).toISOString()
  })
  assert.equal(schedule.eligiblePoolCount, 20)
  assert.deepEqual(schedule.segments.map((s) => s.pools.length), [5, 5, 5, 5])
  assert.equal(schedule.reserve.durationMs, 4 * 60 * 60 * 1000)
})

test('each eligible pool receives exactly one segment; unavailable pools are skipped', () => {
  const pools = [
    ...POOLS,
    { pool: 'disabled-pool', disabled: true },
    { pool: 'quota-empty', admitted: false },
    { pool: 'cooling-pool', cooldownUntil: new Date(NOW + 60_000).toISOString() }
  ]
  const schedule = buildSegmentSchedule({ pools, nowMs: NOW, roundStartAt: new Date(NOW).toISOString() })
  const assigned = schedule.segments.flatMap((s) => s.pools.map((item) => item.pool))
  assert.equal(assigned.length, 20)
  assert.equal(new Set(assigned).size, 20)
  assert.deepEqual(schedule.unavailable.map((x) => x.pool).sort(),
    ['cooling-pool', 'disabled-pool', 'quota-empty'])
})

test('segment positions rotate between rounds for the same performance band', () => {
  const events = POOLS.flatMap((pool, index) => makeEvents(pool, 5, index < 5 ? 'ok' : 'exit_2'))
  const first = buildSegmentSchedule({
    pools: POOLS, events, nowMs: NOW, roundNumber: 1, roundStartAt: new Date(NOW).toISOString()
  })
  const second = buildSegmentSchedule({
    pools: POOLS, events, nowMs: NOW, roundNumber: 2,
    roundStartAt: new Date(NOW + ROUND_DURATION_MS).toISOString()
  })
  const top = first.segments.flatMap((s) => s.pools).find((item) => item.performanceBand === 1).pool
  assert.equal(first.segments.find((s) => s.pools.some((x) => x.pool === top)).segment, 1)
  assert.equal(second.segments.find((s) => s.pools.some((x) => x.pool === top)).segment, 2)
  assert.equal(second.segments.find((s) => s.pools.some((x) => x.pool === top)).performanceBand, 1)
})

test('new pools receive a neutral prior, not a fabricated failure score', () => {
  const result = scorePoolPerformance('new-pool', [], { nowMs: NOW })
  assert.ok(Math.abs(result.score - 0.5) < 1e-12)
  assert.equal(result.scorePct, 50)
  assert.equal(result.confidence, 0)
})

test('duplicate aliases of the same quota pool produce one assignment', () => {
  const schedule = buildSegmentSchedule({
    pools: ['shared-pool', 'shared-pool', 'other-pool'],
    nowMs: NOW, roundStartAt: new Date(NOW).toISOString()
  })
  const assigned = schedule.segments.flatMap((s) => s.pools.map((item) => item.pool))
  assert.equal(assigned.filter((pool) => pool === 'shared-pool').length, 1)
  assert.equal(assigned.length, 2)
})

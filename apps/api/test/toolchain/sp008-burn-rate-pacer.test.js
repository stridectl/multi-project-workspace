import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluatePoolPacing, rankPoolsByPacing, evaluateFiveHourCap } from '../../src/toolchain/dispatch/burn-rate-pacer.js'

const NOW = Date.parse('2026-11-22T12:00:00Z')

test('rate-limit-only pool is available when under concurrency and not cooling down', () => {
  const res = evaluatePoolPacing({ quotaPool: 'cline-free', cadence: 'rate_limit_only', activeConcurrency: 0, maxConcurrency: 1 }, NOW)
  assert.equal(res.verdict, 'rate_limit_only')
  assert.equal(res.admitted, true)
  const cooling = evaluatePoolPacing({ quotaPool: 'cline-free', cadence: 'rate_limit_only', cooldownUntil: '2026-11-22T12:05:00Z' }, NOW)
  assert.equal(cooling.admitted, false)
  assert.equal(cooling.nextEligibleAt, '2026-11-22T12:05:00.000Z')
})

test('positive remaining quota is available regardless of weekly/monthly burn pace', () => {
  const res = evaluatePoolPacing({
    quotaPool: 'agy-gemini', cadence: 'weekly', remainingPct: 1,
    resetAt: new Date(NOW + 10 * 3600 * 1000).toISOString(), observedBurnRatePerHour: 999
  }, NOW)
  assert.equal(res.admitted, true)
  assert.equal(res.verdict, 'available')
  assert.equal(res.nextEligibleAt, null)
})

test('provider-exhausted pool defers until its reported reset timestamp', () => {
  const resetIso = new Date(NOW + 48 * 3600 * 1000).toISOString()
  const res = evaluatePoolPacing({ quotaPool: 'agy-claude-gpt', cadence: 'weekly', remainingPct: 0, resetAt: resetIso }, NOW)
  assert.equal(res.verdict, 'exhausted')
  assert.equal(res.admitted, false)
  assert.equal(res.nextEligibleAt, resetIso)
})

test('rankPoolsByPacing preserves registry order among available pools', () => {
  const ranked = rankPoolsByPacing([
    { quotaPool: 'agy-claude-gpt', cadence: 'weekly', remainingPct: 0, resetAt: new Date(NOW + 48 * 3600 * 1000).toISOString() },
    { quotaPool: 'agy-gemini', cadence: 'weekly', remainingPct: 10, observedBurnRatePerHour: 10 },
    { quotaPool: 'cline-free', cadence: 'rate_limit_only' },
    { quotaPool: 'github-copilot', cadence: 'monthly', remainingPct: 60, observedBurnRatePerHour: 0.5 }
  ], NOW)
  assert.deepEqual(ranked.map((row) => row.quotaPool), ['agy-gemini', 'cline-free', 'github-copilot', 'agy-claude-gpt'])
  assert.equal(ranked[0].admitted, true)
  assert.equal(ranked[3].nextEligibleAt, new Date(NOW + 48 * 3600 * 1000).toISOString())
})

test('evaluateFiveHourCap has no synthetic per-pool call caps', () => {
  for (const pool of ['github-copilot', 'agy-gemini', 'agy-claude-gpt', 'cline-free']) {
    assert.equal(evaluateFiveHourCap({ quotaPool: pool, callsInWindow: 100 }).admitted, true)
  }
})

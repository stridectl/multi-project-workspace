/**
 * SP-008: Provider availability tracker.
 *
 * Eligibility follows provider-reported remaining quota, reset timestamps,
 * concurrency, and transient cooldowns. Allocation fairness belongs to the
 * round-robin scheduler, not cadence tiers or synthetic burn-rate pacing.
 */
import { parseIsoStrict } from './portability.js'

export const WINDOW_DURATION_MS = Object.freeze({
  '5h': 5 * 60 * 60 * 1000,
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000
})

function toMs(iso) {
  if (!iso) return null
  if (typeof iso === 'number' && Number.isFinite(iso)) return iso
  const parsed = parseIsoStrict(iso)
  if (typeof parsed === 'number' && Number.isFinite(parsed)) return parsed
  return parsed?.ok && Number.isFinite(parsed.ms) ? parsed.ms : null
}

/**
 * Evaluate pacing state for a single quota pool.
 *
 * @param {object} pool
 * @param {string} pool.quotaPool
 * @param {'5h'|'daily'|'weekly'|'monthly'|'rate_limit_only'} [pool.cadence='rate_limit_only']
 * @param {number|null} [pool.remainingPct] - 0..100 for resetting pools
 * @param {string|number|null} [pool.resetAt] - ISO-8601 (with offset) or epoch ms
 * @param {number} [pool.observedBurnRatePerHour=0] - pct points burned per hour
 * @param {number} [pool.activeConcurrency=0]
 * @param {number} [pool.maxConcurrency=1]
 * @param {string|number|null} [pool.cooldownUntil]
 * @param {number} [nowMs=Date.now()]
 * @param {object} [opts]
 */
export function evaluatePoolPacing(pool, nowMs = Date.now(), opts = {}) {
  const cadence = pool?.cadence || 'rate_limit_only'
  const quotaPool = String(pool?.quotaPool || 'unknown')
  const cooldownMs = toMs(pool?.cooldownUntil)
  if (cooldownMs !== null && cooldownMs > nowMs) {
    return {
      quotaPool, cadence, verdict: 'cooldown', admitted: false,
      allowedRatePerHour: null,
      nextEligibleAt: new Date(cooldownMs).toISOString(),
      reason: 'endpoint_cooldown_active'
    }
  }
  const active = Number(pool?.activeConcurrency || 0)
  const maxConc = Number(pool?.maxConcurrency ?? 1)
  if (active >= maxConc) {
    return {
      quotaPool, cadence, verdict: 'throttled', admitted: false,
      allowedRatePerHour: null, nextEligibleAt: null,
      reason: 'endpoint_concurrency_cap_reached'
    }
  }
  const resetMs = toMs(pool?.resetAt)
  if (typeof pool?.remainingPct === 'number' && pool.remainingPct <= 0) {
    return {
      quotaPool, cadence, verdict: 'exhausted', admitted: false,
      allowedRatePerHour: null,
      nextEligibleAt: resetMs !== null && resetMs > nowMs ? new Date(resetMs).toISOString() : null,
      reason: 'provider_quota_exhausted'
    }
  }
  return {
    quotaPool,
    cadence,
    verdict: cadence === 'rate_limit_only' ? 'rate_limit_only' : 'available',
    admitted: true,
    allowedRatePerHour: null,
    nextEligibleAt: null,
    reason: 'provider_quota_available'
  }
}

/** Availability-first ordering; preserve registry order among eligible pools. */
export function rankPoolsByPacing(pools, nowMs = Date.now(), opts = {}) {
  return (Array.isArray(pools) ? pools : [])
    .map((pool, index) => ({ ...evaluatePoolPacing(pool, nowMs, opts), _index: index }))
    .sort((a, b) => Number(b.admitted) - Number(a.admitted) || a._index - b._index)
    .map(({ _index, ...result }) => result)
}

// Compatibility hook only; default policy has no synthetic per-pool call caps.
export const DEFAULT_FIVE_HOUR_CAPS = Object.freeze({})

export function evaluateFiveHourCap({ quotaPool, callsInWindow = 0, caps = DEFAULT_FIVE_HOUR_CAPS } = {}) {
  const pool = String(quotaPool || 'unknown')
  const cap = Object.prototype.hasOwnProperty.call(caps, pool) ? caps[pool] : null
  const used = Math.max(0, Number(callsInWindow || 0))
  if (cap === null) {
    return { quotaPool: pool, cap: null, callsInWindow: used, admitted: true, remainingInWindow: null, reason: 'uncapped_in_5h_window' }
  }
  const admitted = used < cap
  return {
    quotaPool: pool,
    cap,
    callsInWindow: used,
    admitted,
    remainingInWindow: Math.max(0, cap - used),
    reason: admitted ? 'within_5h_window_cap' : 'five_hour_window_cap_reached'
  }
}

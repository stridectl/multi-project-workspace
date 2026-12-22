/**
 * Provider-agnostic quota accounting.
 *
 * A model can carry several limiters at once (for example per-minute requests
 * plus a daily token pool). A limiter describes shape only:
 *   - unit:   requests | tokens | compute_seconds
 *   - window: second | minute | hour | session | day | week | month | none
 *   - reset:  rolling (in-memory sliding window)
 *             fixed   (persisted bucket aligned to a clock boundary)
 *             pool    (persisted depleting bucket, no automatic reset)
 *
 * Values come from AI_QUOTA_PROFILES or the legacy *_MAX_REQUESTS_PER_DAY
 * variables. No vendor table lives in source, and HTTP 429 stays authoritative.
 * A model's billing category (free, pay-as-you-go, or monthly subscription)
 * never bypasses these limiters: TPS/TPM, RPM/RPD, and session/daily/weekly
 * resets apply the same way regardless of how the provider bills.
 *
 * Observation layers a separate ledger on top for models whose limits are not
 * configured: every request counts into an observed-requests day bucket, and a
 * 429 with a retry delay records a marker plus a cooldown. The smallest
 * used-at-failure seen today becomes a learned cap that tightens only and
 * never overwrites configured profiles; token usage is never guessed, so
 * recordUsage stays gated on configured metered limits.
 */
import { agyQuotaPoolForScope } from './toolchain/dispatch/model-scope-core.js'

const MINUTE = 60000
export const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const WEEK = 7 * DAY
export const RETENTION_MS = 400 * DAY
const WINDOW_MS = { second: 1000, minute: MINUTE, hour: HOUR, day: DAY, week: WEEK }
const UNIT_NAMES = new Set(['requests', 'tokens', 'compute_seconds', 'usd_micros'])
const WINDOW_NAMES = new Set([
  'second', 'minute', 'hour', 'session', 'day', 'week', 'month', 'none'
])
const RESET_NAMES = new Set(['rolling', 'fixed', 'pool'])
// Observation ledger policies live in the same ai_quota rows but under their
// own names, so learned behavior can never collide with configured profiles.
export const OBSERVED_REQUESTS_POLICY = 'observed-requests'
export const OBSERVED_429_POLICY = 'observed-429'
export const OBSERVED_COOLDOWN_POLICY = 'observed-cooldown'
export const SYNCED_WEEK_RESET_POLICY = 'synced-week-reset'
export const SYNCED_AT_POLICY = 'synced-at'
export const GOOGLE_API_DEFAULT_TIMEZONE = 'America/Los_Angeles'
// The observed ledger buckets on UTC day boundaries; the learned cap is
// applied as its own limiter shape when a cap exists.
export const OBSERVED_DAY = {
  policy: 'observed-day',
  unit: 'requests',
  limit: Infinity,
  window: 'day',
  reset: 'fixed',
  timezone: 'UTC',
  windowMs: DAY,
  usage: 'total'
}
const zoneFormats = new Map()
const LEGACY_LIMITS = [
  ['serverless', 'SERVERLESS_AI_MAX_REQUESTS_PER_DAY'],
  ['colab-3b', 'COLAB_AI_MAX_REQUESTS_PER_DAY'],
  ['kaggle-3b', 'KAGGLE_AI_MAX_REQUESTS_PER_DAY'],
  ['opencode', 'OPENCODE_AI_MAX_REQUESTS_PER_DAY'],
  ['agy', 'AGY_AI_MAX_REQUESTS_PER_DAY'],
  ['ollama', 'OLLAMA_AI_MAX_REQUESTS_PER_DAY'],
  ['lightning', 'LIGHTNING_AI_MAX_REQUESTS_PER_DAY']
]

function readLimit(env, key) {
  const value = env[key]
  if (value === undefined || value === '') return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number.`)
  }
  return Math.floor(parsed)
}

function readCount(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return Math.floor(parsed)
}

export function dayKey(now) {
  return new Date(now).toISOString().slice(0, 10)
}

function partsInZone(ms, timeZone) {
  let format = zoneFormats.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    zoneFormats.set(timeZone, format)
  }
  const parts = {}
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return parts
}

function zoneOffset(ms, timeZone) {
  const at = Math.floor(ms / 1000) * 1000
  const parts = partsInZone(at, timeZone)
  return Date.UTC(
    parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second
  ) - at
}

// Convert a wall-clock date in a time zone to an epoch. Two passes settle the
// offset across a daylight-saving transition.
function zonedEpoch(year, month, day, timeZone) {
  const guess = Date.UTC(year, month - 1, day)
  const first = guess - zoneOffset(guess, timeZone)
  return guess - zoneOffset(first, timeZone)
}

export function startOfFixedWindow(at, limit) {
  if (limit.window === 'second') return Math.floor(at / 1000) * 1000
  if (limit.window === 'hour') {
    const offset = zoneOffset(at, limit.timezone)
    return Math.floor((at + offset) / HOUR) * HOUR - offset
  }
  const parts = partsInZone(at, limit.timezone)
  if (limit.window === 'month') {
    return zonedEpoch(parts.year, parts.month, 1, limit.timezone)
  }
  if (limit.window === 'day') {
    return zonedEpoch(parts.year, parts.month, parts.day, limit.timezone)
  }
  // Weeks start on Monday in the configured time zone.
  const localDate = Date.UTC(parts.year, parts.month - 1, parts.day)
  const dayOfWeek = new Date(localDate).getUTCDay()
  const daysSinceMonday = (dayOfWeek + 6) % 7
  const monday = new Date(localDate - daysSinceMonday * DAY)
  return zonedEpoch(
    monday.getUTCFullYear(),
    monday.getUTCMonth() + 1,
    monday.getUTCDate(),
    limit.timezone
  )
}

export function nextFixedBoundary(bucket, limit) {
  if (limit.window === 'session') return bucket + limit.windowMs
  if (limit.window === 'second') return bucket + 1000
  if (limit.window === 'hour') return bucket + HOUR
  const parts = partsInZone(bucket, limit.timezone)
  if (limit.window === 'month') {
    return zonedEpoch(parts.year, parts.month + 1, 1, limit.timezone)
  }
  if (limit.window === 'day') {
    return zonedEpoch(parts.year, parts.month, parts.day + 1, limit.timezone)
  }
  return zonedEpoch(parts.year, parts.month, parts.day + 7, limit.timezone)
}

function normalizeLimits(id, raw) {
  if (!Array.isArray(raw)) {
    throw new Error(`The quota profile for ${id} must be an array of limiters.`)
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Quota limiter ${index} for ${id} must be an object.`)
    }
    let unit = entry.unit ?? 'requests'
    let rawLimit = entry.limit
    if (unit === 'usd') {
      unit = 'usd_micros'
      const parsedUsd = Number(rawLimit)
      rawLimit = Number.isFinite(parsedUsd) && parsedUsd >= 0
        ? Math.round(parsedUsd * 1_000_000)
        : NaN
    }
    if (!UNIT_NAMES.has(unit)) {
      throw new Error(`Quota limiter ${index} for ${id} has an unknown unit.`)
    }
    const reset = entry.reset ?? 'fixed'
    if (!RESET_NAMES.has(reset)) {
      throw new Error(`Quota limiter ${index} for ${id} has an unknown reset mode.`)
    }
    const window = entry.window ?? (reset === 'pool' ? 'none' : 'day')
    if (!WINDOW_NAMES.has(window)) {
      throw new Error(`Quota limiter ${index} for ${id} has an unknown window.`)
    }
    if (reset === 'rolling' && !['second', 'minute', 'hour'].includes(window)) {
      throw new Error(
        `Quota limiter ${index} for ${id} cannot roll a ${window} window; use a fixed reset.`
      )
    }
    if (window === 'none' && reset !== 'pool') {
      throw new Error(
        `Quota limiter ${index} for ${id} needs a window unless it is a pool.`
      )
    }
    const limit = readCount(rawLimit)
    if (limit === null) {
      throw new Error(`Quota limiter ${index} for ${id} needs a non-negative numeric limit.`)
    }
    const timezone = entry.timezone ?? 'UTC'
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    } catch {
      throw new Error(`Quota limiter ${index} for ${id} has an unknown time zone "${timezone}".`)
    }
    let windowMs
    if (window === 'session') {
      windowMs = Number(entry.windowMs ?? Number(entry.hours) * HOUR)
      if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new Error(
          `Quota limiter ${index} for ${id} needs windowMs or hours for a session window.`
        )
      }
    } else if (WINDOW_MS[window]) {
      windowMs = WINDOW_MS[window]
    }
    return {
      policy: String(entry.id ?? entry.policy ?? `${index}:${unit}:${window}:${reset}`),
      unit,
      limit,
      window,
      reset,
      timezone,
      windowMs,
      usage: entry.usage ?? 'total'
    }
  })
}

function parseProfileJson(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('AI_QUOTA_PROFILES must be valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI_QUOTA_PROFILES must be a JSON object keyed by model id.')
  }
  const result = new Map()
  for (const [id, limits] of Object.entries(parsed)) {
    result.set(id, normalizeLimits(id, limits))
  }
  return result
}

function buildComputeAndRequestLimits(env, entries) {
  const specs = []
  for (const spec of entries) {
    const limit = readLimit(env, spec.key)
    if (limit === null) continue
    const hours = spec.hoursEnv
      ? Number(env[spec.hoursEnv] === undefined || env[spec.hoursEnv] === '' ? spec.defaultHours : env[spec.hoursEnv])
      : undefined
    if (spec.hoursEnv && (!Number.isFinite(hours) || hours <= 0)) {
      throw new Error(`${spec.hoursEnv} must be a positive number.`)
    }
    const timezone = spec.timezoneEnv && env[spec.timezoneEnv]?.trim()
      ? env[spec.timezoneEnv].trim()
      : (spec.timezone ?? 'UTC')
    specs.push({
      unit: spec.unit,
      limit,
      window: spec.window,
      reset: spec.reset ?? 'fixed',
      timezone,
      ...(hours !== undefined ? { hours } : {})
    })
  }
  return specs
}

export function isConsoleGoogleScope(scope) {
  return scope === 'console-google' || (typeof scope === 'string' && scope.startsWith('console-google/'))
}

function readPositiveFloat(env, key) {
  const value = env[key]
  if (value === undefined || value === '') return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number.`)
  }
  return parsed
}

/**
 * Estimate USD microdollars ($1 = 1,000,000 micros) for Paid Tier-1 Gemini
 * calls so `modelBudget` trips a deterministic local spend circuit-breaker
 * ahead of upstream Cloud Billing reporting latency. `completionTokens` from
 * `modelClient` already includes `total_thought_tokens`.
 */
export function estimateGeminiPaidCostMicros(usage, scope = '', env) {
  if (!usage || typeof usage !== 'object') return 0
  const explicitUsd = Number(usage.costUsd ?? usage.estimatedUsd)
  if (Number.isFinite(explicitUsd) && explicitUsd >= 0) {
    return Math.round(explicitUsd * 1_000_000)
  }
  const prompt = Math.max(0, Number(usage.promptTokens ?? usage.prompt_tokens ?? 0) || 0)
  const completion = Math.max(0, Number(usage.completionTokens ?? usage.completion_tokens ?? 0) || 0)
  const total = Math.max(0, Number(usage.totalTokens ?? usage.total_tokens ?? 0) || 0)
  const effectivePrompt = prompt > 0 ? prompt : 0
  const effectiveCompletion = completion > 0
    ? completion
    : Math.max(0, total - effectivePrompt)
  if (effectivePrompt + effectiveCompletion <= 0) return 0

  const normalizedScope = String(scope || '').toLowerCase()
  const isHighTier = normalizedScope.includes('argon') || normalizedScope.includes('pro')
  const defaultInputPer1M = isHighTier ? 2.0 : 0.5
  const defaultOutputPer1M = isHighTier ? 12.0 : 3.0

  const rawEnvInput = env?.GEMINI_API_PAID_INPUT_USD_PER_1M_TOKENS
  const envInput = Number(rawEnvInput)
  const inputPer1M = rawEnvInput !== undefined && rawEnvInput !== '' && Number.isFinite(envInput) && envInput >= 0
    ? envInput
    : defaultInputPer1M

  const rawEnvOutput = env?.GEMINI_API_PAID_OUTPUT_USD_PER_1M_TOKENS
  const envOutput = Number(rawEnvOutput)
  const outputPer1M = rawEnvOutput !== undefined && rawEnvOutput !== '' && Number.isFinite(envOutput) && envOutput >= 0
    ? envOutput
    : defaultOutputPer1M

  return Math.max(1, Math.ceil(effectivePrompt * inputPer1M + effectiveCompletion * outputPer1M))
}

export function resolveQuotaTarget(configs, id, scope) {
  if (id === 'agy' && scope) {
    const exactKey = `agy@${scope}`
    if (configs?.has(exactKey)) {
      return { ledgerId: exactKey, limits: configs.get(exactKey), pool: agyQuotaPoolForScope(scope) }
    }
    const pool = agyQuotaPoolForScope(scope)
    if (pool) {
      const poolKey = `agy@${pool}`
      return {
        ledgerId: poolKey,
        limits: configs?.get(poolKey) ?? configs?.get('agy'),
        pool
      }
    }
  }

  // Google AI Studio / Gemini API keys on OpenCode (console-google/*) serialize
  // swarm concurrency per GCP project (`opencode:console-google`) while keeping
  // per-model ledgers (`opencode@console-google/<model>`) so a 429 on one model
  // can fail over cleanly until midnight US Pacific Time (America/Los_Angeles).
  if (id === 'opencode' && isConsoleGoogleScope(scope)) {
    const ledgerId = `opencode@${scope}`
    let limits = configs?.get(ledgerId)
      ?? configs?.get('opencode@console-google')
      ?? configs?.get('console-google')
    if (!limits && configs?.has('opencode')) {
      limits = configs.get('opencode').map((entry) => (
        entry.window === 'day' && entry.timezone === 'UTC'
          ? { ...entry, timezone: GOOGLE_API_DEFAULT_TIMEZONE }
          : entry
      ))
    }
    return { ledgerId, limits, pool: 'console-google' }
  }

  // Dedicated `gemini-api` CLI executions share one GCP project quota domain
  // (`gemini-api:gcp-project`) while keeping per-model ledgers
  // (`gemini-api@<model>`) with US Pacific Time (America/Los_Angeles) resets.
  if (id === 'gemini-api') {
    const normalizedScope = typeof scope === 'string' ? scope.trim() : ''
    const ledgerId = normalizedScope ? `gemini-api@${normalizedScope}` : 'gemini-api'
    let limits = configs?.get(ledgerId) ?? configs?.get('gemini-api')
    if (limits) {
      limits = limits.map((entry) => (
        entry.window === 'day' && (!entry.timezone || entry.timezone === 'UTC')
          ? { ...entry, timezone: GOOGLE_API_DEFAULT_TIMEZONE }
          : entry
      ))
    }
    return { ledgerId, limits, pool: 'gcp-project' }
  }

  // Opt-in Prepay Tier-1 project (`gemini-api-paid`): rate limits and the
  // depleting token/USD spend cap share one project-level ledger (`gemini-api-paid`).
  if (id === 'gemini-api-paid') {
    const normalizedScope = typeof scope === 'string' ? scope.trim() : ''
    const exactKey = normalizedScope ? `gemini-api-paid@${normalizedScope}` : 'gemini-api-paid'
    let limits = (normalizedScope ? configs?.get(exactKey) : null) ?? configs?.get('gemini-api-paid')
    if (limits) {
      limits = limits.map((entry) => (
        entry.window === 'day' && (!entry.timezone || entry.timezone === 'UTC')
          ? { ...entry, timezone: GOOGLE_API_DEFAULT_TIMEZONE }
          : entry
      ))
    }
    return { ledgerId: 'gemini-api-paid', limits, pool: 'gcp-project-paid' }
  }

  const ledgerId = scope ? `${id}@${scope}` : id
  if (!configs) return { ledgerId, limits: undefined, pool: null }
  if (scope) {
    if (configs.has(`${id}@${scope}`)) {
      return { ledgerId, limits: configs.get(`${id}@${scope}`), pool: null }
    }
    if (configs.has(scope)) {
      return { ledgerId, limits: configs.get(scope), pool: null }
    }
    const slash = String(scope).indexOf('/')
    if (slash > 0) {
      const provider = scope.slice(0, slash)
      if (configs.has(`${id}@${provider}`)) {
        return { ledgerId, limits: configs.get(`${id}@${provider}`), pool: null }
      }
      if (configs.has(provider)) {
        return { ledgerId, limits: configs.get(provider), pool: null }
      }
    }
  }
  return { ledgerId, limits: configs.get(id), pool: null }
}

export function resolveLimitsForScope(configs, id, scope) {
  return resolveQuotaTarget(configs, id, scope).limits
}

/**
 * Normalize the active quota profiles from an explicit registry profile map,
 * AI_QUOTA_PROFILES, and the legacy daily/compute shorthands. Returns a Map
 * keyed by model (or scoped `model@submodel`) id; callers can use it for
 * diagnostics without creating a budget.
 */
export function resolveQuotaProfiles({ env, profiles } = {}) {
  let result
  if (profiles instanceof Map) {
    result = new Map()
    for (const [id, limits] of profiles) {
      result.set(id, normalizeLimits(id, limits))
    }
  } else if (profiles && typeof profiles === 'object') {
    result = new Map()
    for (const [id, limits] of Object.entries(profiles)) {
      result.set(id, normalizeLimits(id, limits))
    }
  } else {
    result = new Map()
  }

  if (env.AI_QUOTA_PROFILES) {
    for (const [id, limits] of parseProfileJson(env.AI_QUOTA_PROFILES)) {
      if (!result.has(id)) result.set(id, limits)
    }
  }

  if (!result.has('colab-3b')) {
    const colabLimits = buildComputeAndRequestLimits(env, [
      {
        key: 'COLAB_AI_MAX_COMPUTE_SECONDS_PER_SESSION',
        unit: 'compute_seconds',
        window: 'session',
        hoursEnv: 'COLAB_AI_SESSION_HOURS',
        defaultHours: 12
      },
      { key: 'COLAB_AI_MAX_COMPUTE_SECONDS_PER_DAY', unit: 'compute_seconds', window: 'day' },
      { key: 'COLAB_AI_MAX_REQUESTS_PER_DAY', unit: 'requests', window: 'day' }
    ])
    if (colabLimits.length > 0) result.set('colab-3b', normalizeLimits('colab-3b', colabLimits))
  }

  if (!result.has('kaggle-3b')) {
    const kaggleLimits = buildComputeAndRequestLimits(env, [
      { key: 'KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_WEEK', unit: 'compute_seconds', window: 'week' },
      { key: 'KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_DAY', unit: 'compute_seconds', window: 'day' },
      { key: 'KAGGLE_AI_MAX_REQUESTS_PER_DAY', unit: 'requests', window: 'day' }
    ])
    if (kaggleLimits.length > 0) result.set('kaggle-3b', normalizeLimits('kaggle-3b', kaggleLimits))
  }

  if (!result.has('agy')) {
    const agyLimits = buildComputeAndRequestLimits(env, [
      {
        key: 'AGY_AI_MAX_REQUESTS_PER_5H',
        unit: 'requests',
        window: 'session',
        hoursEnv: 'AGY_AI_SESSION_HOURS',
        defaultHours: 5
      },
      { key: 'AGY_AI_MAX_REQUESTS_PER_WEEK', unit: 'requests', window: 'week' },
      { key: 'AGY_AI_MAX_REQUESTS_PER_DAY', unit: 'requests', window: 'day' }
    ])
    if (agyLimits.length > 0) result.set('agy', normalizeLimits('agy', agyLimits))
  }

  for (const [poolId, req5hKey, tok5hKey, reqWeekKey, tokWeekKey] of [
    [
      'agy@gemini',
      'AGY_AI_GEMINI_MAX_REQUESTS_PER_5H',
      'AGY_AI_GEMINI_MAX_TOKENS_PER_5H',
      'AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK',
      'AGY_AI_GEMINI_MAX_TOKENS_PER_WEEK'
    ],
    [
      'agy@claude-gpt',
      'AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H',
      'AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_5H',
      'AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK',
      'AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_WEEK'
    ]
  ]) {
    if (result.has(poolId)) continue
    const poolLimits = buildComputeAndRequestLimits(env, [
      {
        key: req5hKey,
        unit: 'requests',
        window: 'session',
        hoursEnv: 'AGY_AI_SESSION_HOURS',
        defaultHours: 5
      },
      {
        key: tok5hKey,
        unit: 'tokens',
        window: 'session',
        hoursEnv: 'AGY_AI_SESSION_HOURS',
        defaultHours: 5
      },
      { key: reqWeekKey, unit: 'requests', window: 'week' },
      { key: tokWeekKey, unit: 'tokens', window: 'week' }
    ])
    if (poolLimits.length > 0) result.set(poolId, normalizeLimits(poolId, poolLimits))
  }

  if (!result.has('opencode@console-google')) {
    const googleLimits = buildComputeAndRequestLimits(env, [
      {
        key: 'OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_MINUTE',
        unit: 'requests',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'OPENCODE_AI_GOOGLE_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'OPENCODE_AI_GOOGLE_MAX_TOKENS_PER_MINUTE',
        unit: 'tokens',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'OPENCODE_AI_GOOGLE_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY',
        unit: 'requests',
        window: 'day',
        reset: 'fixed',
        timezoneEnv: 'OPENCODE_AI_GOOGLE_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      }
    ])
    if (googleLimits.length > 0) {
      result.set('opencode@console-google', normalizeLimits('opencode@console-google', googleLimits))
    }
  }

  if (!result.has('gemini-api')) {
    const geminiApiLimits = buildComputeAndRequestLimits(env, [
      {
        key: 'GEMINI_API_MAX_REQUESTS_PER_MINUTE',
        unit: 'requests',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'GEMINI_API_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'GEMINI_API_MAX_TOKENS_PER_MINUTE',
        unit: 'tokens',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'GEMINI_API_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'GEMINI_API_MAX_REQUESTS_PER_DAY',
        unit: 'requests',
        window: 'day',
        reset: 'fixed',
        timezoneEnv: 'GEMINI_API_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      }
    ])
    if (geminiApiLimits.length > 0) {
      result.set('gemini-api', normalizeLimits('gemini-api', geminiApiLimits))
    }
  }

  if (!result.has('gemini-api-paid')) {
    const paidTz = env.GEMINI_API_PAID_TIMEZONE?.trim() || GOOGLE_API_DEFAULT_TIMEZONE
    const paidLimits = buildComputeAndRequestLimits(env, [
      {
        key: 'GEMINI_API_PAID_MAX_REQUESTS_PER_MINUTE',
        unit: 'requests',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'GEMINI_API_PAID_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'GEMINI_API_PAID_MAX_TOKENS_PER_MINUTE',
        unit: 'tokens',
        window: 'minute',
        reset: 'rolling',
        timezoneEnv: 'GEMINI_API_PAID_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      },
      {
        key: 'GEMINI_API_PAID_MAX_REQUESTS_PER_DAY',
        unit: 'requests',
        window: 'day',
        reset: 'fixed',
        timezoneEnv: 'GEMINI_API_PAID_TIMEZONE',
        timezone: GOOGLE_API_DEFAULT_TIMEZONE
      }
    ])
    const maxPaidTokens = readLimit(env, 'GEMINI_API_PAID_MAX_TOKENS')
    if (maxPaidTokens !== null) {
      paidLimits.push({
        id: 'paid:tokens:pool',
        unit: 'tokens',
        limit: maxPaidTokens,
        window: 'none',
        reset: 'pool',
        timezone: paidTz
      })
    }
    const explicitMaxUsd = readPositiveFloat(env, 'GEMINI_API_PAID_MAX_USD')
    const prepayBalanceUsd = readPositiveFloat(env, 'GEMINI_API_PAID_PREPAY_BALANCE_USD')
    const explicitSafetyRatio = readPositiveFloat(env, 'GEMINI_API_PAID_SAFETY_RATIO')
    if (explicitSafetyRatio !== null && (explicitSafetyRatio <= 0 || explicitSafetyRatio > 1)) {
      throw new Error('GEMINI_API_PAID_SAFETY_RATIO must be > 0 and <= 1.')
    }
    let effectiveUsdCap = null
    if (explicitMaxUsd !== null) {
      effectiveUsdCap = explicitSafetyRatio !== null ? explicitMaxUsd * explicitSafetyRatio : explicitMaxUsd
    } else if (prepayBalanceUsd !== null) {
      effectiveUsdCap = prepayBalanceUsd * (explicitSafetyRatio ?? 0.8)
    }
    if (effectiveUsdCap !== null) {
      paidLimits.push({
        id: 'paid:usd_micros:pool',
        unit: 'usd_micros',
        limit: Math.round(effectiveUsdCap * 1_000_000),
        window: 'none',
        reset: 'pool',
        timezone: paidTz
      })
    }
    if (paidLimits.length > 0) {
      result.set('gemini-api-paid', normalizeLimits('gemini-api-paid', paidLimits))
    }
  }

  for (const [id, key] of LEGACY_LIMITS) {
    if (result.has(id)) continue
    const limit = readLimit(env, key)
    if (limit !== null) {
      result.set(id, [{
        policy: '0:requests:day:fixed',
        unit: 'requests',
        limit,
        window: 'day',
        reset: 'fixed',
        timezone: 'UTC',
        windowMs: DAY,
        usage: 'total'
      }])
    }
  }

  return result
}

export function collectSyncAuditWarnings(
  budget,
  targets = [],
  { includeUncalibrated = false, formatAge = (seconds) => `${Math.floor(seconds / 3600)}h` } = {}
) {
  const expiredResets = []
  const stalePools = []

  for (const entry of targets) {
    const hr = budget?.headroom?.(entry.id, entry.scope)
    if (!hr?.configured) continue
    const audit = hr.syncAudit
    if (audit?.syncedWeekResetExpired || audit?.syncedSessionResetExpired) {
      expiredResets.push(entry.target)
    }
    if (audit?.needsSync || audit?.staleCalibration) {
      const reason = audit.syncedWeekResetExpired
        ? 'synced weekly reset timer elapsed; re-run `./workspace ai quota sync`'
        : audit.syncedSessionResetExpired
          ? 'synced 5h window reset timer elapsed; re-run `./workspace ai quota sync`'
          : `calibrated ${formatAge(audit.syncAgeSeconds ?? 0)} ago (>24h); re-run \`./workspace ai quota sync\``
      stalePools.push({
        target: entry.target,
        label: entry.label,
        reason,
        syncAudit: audit
      })
    } else if (!audit && includeUncalibrated) {
      stalePools.push({
        target: entry.target,
        label: entry.label,
        reason: 'never calibrated via `./workspace ai quota sync`',
        syncAudit: null
      })
    }
  }

  return {
    expiredResets,
    stalePools: stalePools.map((entry) => entry.target),
    details: stalePools,
    needsSync: stalePools.length > 0,
    warnings: stalePools.map((entry) => `${entry.target}: ${entry.reason}`)
  }
}

// --- Window math (MODEL-BUDGET-PORT-001 Tier 1) ----------------------------
// Pure decision algebra extracted from createModelBudget. Callers supply any
// persisted values (latest session bucket, synced week end, 429 rows); these
// functions never touch a store, clock or env.

// A request needs room for one more; tokens and compute only need headroom.
export function withinLimit(used, limit) {
  return limit.unit === 'requests'
    ? used + 1 <= limit.limit
    : used < limit.limit
}

export function observedDayShape(observedId, limits, env = {}) {
  const dayLimit = (limits ?? []).find((entry) => entry.window === 'day' && entry.reset === 'fixed')
  if (dayLimit?.timezone && dayLimit.timezone !== 'UTC') {
    return { ...OBSERVED_DAY, timezone: dayLimit.timezone }
  }
  if (observedId === 'opencode@console-google' || observedId.startsWith('opencode@console-google/')) {
    const tz = env.OPENCODE_AI_GOOGLE_TIMEZONE?.trim() || GOOGLE_API_DEFAULT_TIMEZONE
    return { ...OBSERVED_DAY, timezone: tz }
  }
  if (observedId === 'gemini-api' || observedId.startsWith('gemini-api@')) {
    const tz = env.GEMINI_API_TIMEZONE?.trim() || GOOGLE_API_DEFAULT_TIMEZONE
    return { ...OBSERVED_DAY, timezone: tz }
  }
  if (observedId === 'gemini-api-paid' || observedId.startsWith('gemini-api-paid@')) {
    const tz = env.GEMINI_API_PAID_TIMEZONE?.trim() || GOOGLE_API_DEFAULT_TIMEZONE
    return { ...OBSERVED_DAY, timezone: tz }
  }
  return OBSERVED_DAY
}

// Learned cap: the smallest observed request count at which a 429 struck
// today. Markers from earlier days never apply, so a new day starts fresh.
export function observedCapFromRows(rows, at, dayShape = OBSERVED_DAY) {
  const dayStart = startOfFixedWindow(at, dayShape)
  const dayEnd = nextFixedBoundary(dayStart, dayShape)
  let cap = null
  for (const row of rows) {
    const bucket = Number(row.bucket)
    if (!Number.isFinite(bucket) || bucket < dayStart || bucket >= dayEnd) continue
    const usedAtFailure = Number(row.used)
    if (!Number.isFinite(usedAtFailure)) continue
    if (cap === null || usedAtFailure < cap) cap = usedAtFailure
  }
  return cap
}

// In-place prune of events that fell out of the rolling window; returns the
// same array so callers keep their identity-based state.
export function pruneRollingEvents(events, limit, at) {
  const cutoff = at - limit.windowMs
  while (events.length > 0 && events[0].at <= cutoff) events.shift()
  return events
}

export function rollingUsed(events) {
  return events.reduce((sum, event) => sum + event.amount, 0)
}

export function rollingRetryAt(events, limit, at) {
  let used = rollingUsed(events)
  if (withinLimit(used, limit)) return at
  for (const event of events) {
    used -= event.amount
    if (withinLimit(used, limit)) return event.at + limit.windowMs
  }
  return null
}

export function bucketForWindow(limit, at, { latestSessionStart = null, syncedWeekEnd = null } = {}) {
  if (limit.reset === 'pool') return 0
  if (limit.reset === 'rolling') return null
  if (limit.window === 'session') {
    if (latestSessionStart !== null && at < latestSessionStart + limit.windowMs) return latestSessionStart
    return at
  }
  if (limit.window === 'week' && limit.reset === 'fixed' && syncedWeekEnd !== null) {
    return syncedWeekEnd - WEEK
  }
  return startOfFixedWindow(at, limit)
}

export function nextRetryAt({ limit, at, bucket, syncedWeekEnd = null, rollingEvents = [] }) {
  if (limit.reset === 'rolling') return rollingRetryAt(rollingEvents, limit, at)
  if (limit.reset === 'pool') return null
  if (limit.window === 'week' && limit.reset === 'fixed' && syncedWeekEnd !== null) return syncedWeekEnd
  return nextFixedBoundary(bucket, limit)
}

export function resetSecondsFromRetryAt(at, retryAt) {
  if (retryAt === null) return null
  return Math.max(0, Math.ceil((retryAt - at) / 1000))
}

export function evaluateWeeklyPacingCore({
  limitConfigs,
  mappedLimiters,
  at,
  syncedWeekResetAt = null,
  lastSyncedAt = null,
  latestSessionStartByPolicy = new Map()
}) {
  const rawSyncedResetAt = syncedWeekResetAt
  const syncedWeekResetExpired = Boolean(rawSyncedResetAt !== null && rawSyncedResetAt <= at)
  const syncedSessionResetExpired = Boolean(
    lastSyncedAt !== null
    && limitConfigs?.some((limit) => {
      if (limit?.window !== 'session' || !limit.windowMs) return false
      const latestSession = latestSessionStartByPolicy.get(limit.policy) ?? null
      return latestSession !== null && latestSession <= lastSyncedAt && at >= latestSession + limit.windowMs
    })
  )
  const syncAgeSeconds = lastSyncedAt !== null
    ? Math.max(0, Math.floor((at - lastSyncedAt) / 1000))
    : null
  const staleCalibration = Boolean(
    syncedWeekResetExpired
    || syncedSessionResetExpired
    || (lastSyncedAt !== null && at - lastSyncedAt > 24 * HOUR)
  )
  const syncAudit = (lastSyncedAt !== null || rawSyncedResetAt !== null)
    ? {
      ...(lastSyncedAt !== null ? { lastSyncedAt, syncAgeSeconds } : {}),
      ...(rawSyncedResetAt !== null ? { syncedResetAt: rawSyncedResetAt } : {}),
      syncedWeekResetExpired,
      syncedSessionResetExpired,
      staleCalibration,
      needsSync: staleCalibration
    }
    : undefined

  const finitePairs = []
  for (let index = 0; index < mappedLimiters.length; index += 1) {
    const limiter = mappedLimiters[index]
    if (!Number.isFinite(limiter.limit) || limiter.limit <= 0) continue
    finitePairs.push({ limiter, rule: limitConfigs?.[index] ?? null })
  }
  if (finitePairs.length === 0) {
    return {
      pacedHeadroom: 1,
      pacing: undefined,
      sessionWindow: undefined,
      harvestableSession: false,
      ...(syncAudit ? { syncAudit } : {})
    }
  }

  const syncedWeekEnd = rawSyncedResetAt !== null && rawSyncedResetAt > at ? rawSyncedResetAt : null
  let worstWeekly = null
  let worstSession = null
  const scoredRatios = []

  for (const { limiter, rule } of finitePairs) {
    const rawRatio = Math.max(0, limiter.remaining / limiter.limit)
    if (limiter.window === 'week' && rule && limiter.bucket !== null) {
      const endMs = syncedWeekEnd !== null ? syncedWeekEnd : nextFixedBoundary(limiter.bucket, rule)
      const startMs = syncedWeekEnd !== null ? syncedWeekEnd - WEEK : limiter.bucket
      const spanMs = Math.max(1, endMs - startMs)
      const elapsedFraction = Math.min(1, Math.max(0.05, (at - startMs) / spanMs))
      const targetAllowance = Math.min(1, elapsedFraction + 0.15)
      const usedFraction = limiter.used / limiter.limit
      const aheadOfPace = usedFraction > targetAllowance
      const pacedRatio = aheadOfPace
        ? rawRatio * (targetAllowance / usedFraction)
        : rawRatio
      const resetsInSeconds = Math.max(0, Math.ceil((endMs - at) / 1000))
      scoredRatios.push({ window: 'week', pacedRatio })
      if (!worstWeekly || usedFraction > worstWeekly.usedFraction) {
        worstWeekly = {
          window: 'week',
          elapsedFraction,
          usedFraction,
          aheadOfPace,
          resetsInSeconds
        }
      }
      continue
    }
    if (limiter.window === 'session') {
      const resetsInSeconds = limiter.bucket !== null && rule?.windowMs
        ? Math.max(0, Math.ceil((limiter.bucket + rule.windowMs - at) / 1000))
        : 0
      const harvestable = rawRatio > 0.2
      scoredRatios.push({ window: 'session', pacedRatio: rawRatio })
      if (!worstSession || rawRatio < worstSession.remainingRatio) {
        worstSession = {
          remainingRatio: rawRatio,
          resetsInSeconds,
          harvestable
        }
      }
      continue
    }
    scoredRatios.push({ window: limiter.window, pacedRatio: rawRatio })
  }

  const harvestableSession = Boolean(worstSession?.harvestable && !(worstWeekly?.aheadOfPace))
  const filtered = harvestableSession && scoredRatios.some((entry) => entry.window !== 'session')
    ? scoredRatios.filter((entry) => entry.window !== 'session')
    : scoredRatios
  const pacedHeadroom = Math.min(...filtered.map((entry) => entry.pacedRatio))

  return {
    pacedHeadroom,
    ...(worstWeekly ? { pacing: worstWeekly } : {}),
    ...(worstSession ? { sessionWindow: worstSession } : {}),
    harvestableSession,
    ...(syncAudit ? { syncAudit } : {})
  }
}

// --- Reservation algebra (MODEL-BUDGET-PORT-001 Tier 2) --------------------
// Pure over plain reservation records. The adapter keeps ownership of the
// reservations Map and the reservation sequence; these helpers only decide
// what the state transitions mean.

/**
 * Split reservation entries into the ones that still match a dispatch target
 * and the expired ids a caller must delete. `entries` is any iterable of
 * [reservationId, reservation] pairs (a Map works directly). Expired entries
 * are reported, not deleted, so the owner decides when to mutate.
 */
export function partitionReservations(entries, { at, id, scope = '', ledgerId = null } = {}) {
  const scoped = scope ?? ''
  const pending = []
  const expired = []
  for (const [reservationId, reservation] of entries) {
    if (reservation.expiresAt <= at) {
      expired.push(reservationId)
      continue
    }
    const matchesTarget = (ledgerId && reservation.ledgerId === ledgerId)
      || (reservation.modelId === id && (reservation.scope ?? '') === scoped)
    if (!matchesTarget) continue
    pending.push(reservation)
  }
  return { pending, expired }
}

export function pendingAmountOf(pending, limit) {
  let amount = 0
  for (const reservation of pending) {
    if (limit.unit === 'requests') amount += reservation.calls
    else if (limit.unit === 'tokens') amount += reservation.tokens
    else if (limit.unit === 'compute_seconds') amount += reservation.computeSeconds
    else if (limit.unit === 'usd_micros') amount += reservation.usdMicros ?? 0
  }
  return amount
}

export function pendingCallsOf(pending) {
  return pending.reduce((sum, reservation) => sum + reservation.calls, 0)
}

/**
 * Wait reported when in-flight reservations are the only reason a limiter is
 * blocked. Rolling limits report one full window; pool limits have no retry;
 * otherwise the caller supplies the already-computed retryAt (or null).
 */
export function pendingWaitFromRetryAt(limit, at, retryAt) {
  if (limit.reset === 'rolling') return Math.max(1, Math.ceil(limit.windowMs / 1000))
  if (limit.reset === 'pool') return null
  return retryAt === null ? null : Math.max(1, Math.ceil((retryAt - at) / 1000))
}

/**
 * Normalize a reserve() request into the stored reservation fields. The id,
 * model/scope/ledger identity and the Map insert stay with the adapter.
 */
export function normalizeReservationRequest({
  at,
  calls = 1,
  tokens = 0,
  computeSeconds = 0,
  usdMicros = 0,
  costUsd = 0,
  ttlMs = 5 * 60 * 1000,
  minTtlMs = 1000,
  maxTtlMs = 60 * 60 * 1000,
  defaultTtlMs = 5 * 60 * 1000
} = {}) {
  const requestedCalls = Number(calls)
  const requestedTokens = Number(tokens)
  const requestedCompute = Number(computeSeconds)
  const explicitMicros = Number(usdMicros)
  const explicitCostUsd = Number(costUsd)
  const resolvedMicros = Number.isFinite(explicitMicros) && explicitMicros > 0
    ? Math.ceil(explicitMicros)
    : (Number.isFinite(explicitCostUsd) && explicitCostUsd > 0
      ? Math.ceil(explicitCostUsd * 1_000_000)
      : 0)
  const ttl = Number(ttlMs)
  return {
    calls: Number.isFinite(requestedCalls) && requestedCalls > 0
      ? Math.floor(requestedCalls)
      : 1,
    tokens: Number.isFinite(requestedTokens) && requestedTokens > 0
      ? Math.floor(requestedTokens)
      : 0,
    computeSeconds: Number.isFinite(requestedCompute) && requestedCompute > 0
      ? requestedCompute
      : 0,
    usdMicros: resolvedMicros,
    expiresAt: at + (Number.isFinite(ttl)
      ? Math.min(maxTtlMs, Math.max(minTtlMs, ttl))
      : defaultTtlMs)
  }
}

/** Calls to record on settle: an explicit positive count wins, else the reserved calls. */
export function settledCallCount(reservation, calls) {
  const count = Number(calls)
  return Number.isFinite(count) && count > 0
    ? Math.floor(count)
    : reservation.calls
}

// --- Snapshot / headroom shaping (MODEL-BUDGET-PORT-001 Tier 3) ------------
// Pure object shaping for the budget snapshot and headroom views. The adapter
// computes store-backed values (used, waits, buckets) and passes them in.

export function combineWaits(realWait, pendingWait) {
  return realWait === null
    ? pendingWait
    : (pendingWait === null ? realWait : Math.max(realWait, pendingWait))
}

export function shapeLimiter({ limit, used, resetsInSeconds, bucket, supportedUsage }) {
  return {
    policy: limit.policy,
    unit: limit.unit,
    window: limit.window,
    reset: limit.reset,
    limit: limit.limit,
    used,
    remaining: Math.max(0, limit.limit - used),
    ok: withinLimit(used, limit),
    resetsInSeconds,
    bucket,
    ...(limit.unit === 'usd_micros'
      ? {
        usedUsd: Number((used / 1_000_000).toFixed(6)),
        limitUsd: Number((limit.limit / 1_000_000).toFixed(6)),
        remainingUsd: Number((Math.max(0, limit.limit - used) / 1_000_000).toFixed(6))
      }
      : {}),
    ...(limit.unit !== 'requests' && supportedUsage !== undefined
      ? { usageSupported: supportedUsage }
      : {})
  }
}

// The learned daily-cap limiter gates after configured ones: once today's
// observed requests reach the cap, the model waits for the next day boundary.
export function shapeObservedLimiter({ requests, cap, dayBucket, at, dayShape = OBSERVED_DAY }) {
  const used = requests
  const ok = used + 1 <= cap
  return {
    policy: OBSERVED_DAY.policy,
    unit: 'requests',
    window: 'day',
    reset: 'fixed',
    limit: cap,
    used,
    remaining: Math.max(0, cap - used),
    ok,
    resetsInSeconds: ok
      ? 0
      : Math.max(1, Math.ceil((nextFixedBoundary(dayBucket, dayShape) - at) / 1000)),
    bucket: dayBucket,
    observed: true
  }
}

export function cooldownSecondsAt(cooldownUntil, at) {
  return cooldownUntil > at
    ? Math.max(1, Math.ceil((cooldownUntil - at) / 1000))
    : 0
}

export function retryAfterSeconds(cooldownSeconds, waits) {
  if (cooldownSeconds > 0) return cooldownSeconds
  if (waits.length === 0) return 0
  if (waits.some((value) => value === null)) return null
  return Math.max(...waits)
}

// Least-constrained limiter; zero-limit entries sort as fully consumed.
export function selectPrimaryLimiter(limiters) {
  return [...limiters].sort((a, b) => {
    const ratioA = a.limit === 0 ? -1 : a.remaining / a.limit
    const ratioB = b.limit === 0 ? -1 : b.remaining / b.limit
    return ratioA - ratioB
  })[0]
}

export function headroomRatio(scored) {
  return scored.length === 0
    ? 1
    : Math.min(...scored.map((limiter) => limiter.remaining / limiter.limit))
}

// Token/compute usage normalized once per recordUsage call.
export function resolveUsageAmounts(usage) {
  const prompt = Number(usage?.promptTokens ?? usage?.prompt_tokens)
  const completion = Number(usage?.completionTokens ?? usage?.completion_tokens)
  const total = Number(usage?.totalTokens ?? usage?.total_tokens)
  const compute = Number(usage?.computeSeconds ?? usage?.compute_seconds)
  return {
    prompt,
    completion,
    total,
    compute,
    haveTokens: Number.isFinite(total) || (Number.isFinite(prompt) && Number.isFinite(completion)),
    haveCompute: Number.isFinite(compute)
  }
}

export function tokenAmountFor(limit, amounts) {
  if (limit.usage === 'input') return amounts.prompt
  if (limit.usage === 'output') return amounts.completion
  return Number.isFinite(amounts.total) ? amounts.total : amounts.prompt + amounts.completion
}

// --- Reconciliation and the quota store port (Tier 4) ---------------------
// Final port tier: the store contract is named here, and the reconciliation
// decisions (sync calibration, 429 learning, cooldown restore, retention) are
// pure. The adapter still performs every read and write.

/**
 * quota-store/v1 - the persistence port createModelBudget consumes. Any host
 * object with these methods (SQLite today) can back the budget. Additive
 * contract: new optional methods may appear, existing ones must not change
 * meaning.
 *
 * @typedef {Object} QuotaStoreV1
 * @property {(id: string, policy: string, bucket: number) => (number|undefined)} getQuota
 * @property {(id: string, policy: string, bucket: number, amount: number) => number} addQuota
 * @property {(id: string, policy: string, bucket: number, used: number) => number} setQuota
 * @property {(id: string, policy: string) => void} deleteQuotaPolicy
 * @property {(id: string, policy: string) => ([number, number]|undefined)} getLatestQuota
 * @property {(id: string, policy: string) => Array<{ model: string, policy: string, bucket: number, used: number }>} listQuota
 * @property {(policy: string) => Array<{ model: string, policy: string, bucket: number, used: number }>} listQuotaByPolicy
 * @property {(before: number) => void} [pruneQuotaBefore]
 */

export function retentionCutoff(at) {
  return at - RETENTION_MS
}

export function normalizeRetryAfterSeconds(retryAfter) {
  const seconds = Math.ceil(Number(retryAfter))
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

export function nextCooldownUntil(currentUntil, newUntil) {
  return Math.max(currentUntil ?? 0, newUntil)
}

// Persisted 429 cooldown rows that still apply, as { id, until } entries.
export function restoreCooldownEntries(rows, at) {
  const entries = []
  for (const row of rows) {
    const until = Number(row.bucket)
    if (!Number.isFinite(until) || until <= at) continue
    entries.push({ id: String(row.model), until })
  }
  return entries
}

// Used amount implied by an authoritative remaining percentage.
export function syncedPercentUsage(limit, percent) {
  const pct = Math.min(100, Math.max(0, Number(percent)))
  if (!Number.isFinite(pct)) return null
  return Math.round(limit.limit * (1 - pct / 100))
}

// Session calibration: where to anchor the bucket and whether to write it.
export function sessionSyncPlan(limit, at, { sessionRemainingPercent, sessionResetSeconds } = {}) {
  const pct = sessionRemainingPercent !== undefined
    ? Math.min(100, Math.max(0, Number(sessionRemainingPercent)))
    : 100
  if (!Number.isFinite(pct)) return null
  const targetUsed = Math.round(limit.limit * (1 - pct / 100))
  const parsedSessionReset = Number(sessionResetSeconds)
  const hasTimer = Number.isFinite(parsedSessionReset) && parsedSessionReset > 0 && Boolean(limit.windowMs)
  const anchorBucket = hasTimer
    ? Math.floor(at - Math.max(0, limit.windowMs - parsedSessionReset * 1000))
    : at
  return { targetUsed, anchorBucket, hasTimer, shouldWrite: targetUsed > 0 || hasTimer }
}

// Pool calibration: policy reset plus absolute usd/token counters.
export function poolCalibration(limit, { resetPool = false, poolUsdSpent, poolTokensUsed } = {}) {
  const plan = { reset: resetPool === true, usdUsed: null, tokensUsed: null }
  if (limit.unit === 'usd_micros' && poolUsdSpent !== undefined) {
    const parsedUsd = Number(poolUsdSpent)
    if (Number.isFinite(parsedUsd) && parsedUsd >= 0) plan.usdUsed = Math.round(parsedUsd * 1_000_000)
  }
  if (limit.unit === 'tokens' && poolTokensUsed !== undefined) {
    const parsedTokens = Number(poolTokensUsed)
    if (Number.isFinite(parsedTokens) && parsedTokens >= 0) plan.tokensUsed = Math.round(parsedTokens)
  }
  return plan
}

/**
 * Freeze the environment a budget instance resolves against. Shallow copy:
 * current values are primitives, so nested freezing is unnecessary.
 */
export function snapshotEnv(env) {
  return Object.freeze({ ...(env ?? {}) })
}

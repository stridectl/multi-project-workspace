// Objective: Pure model-client algebra - retry/rate-limit classification, error text, token estimates and prompt joining.
// Requirements: Zero host I/O. The clock is an injected parameter and no environment is read.
// Relevant Files: apps/api/src/modelClient.js (adapter), apps/api/src/modelClientCore.js
// Important Context: Extracted from the user file modelClient.js without behavior change.
export function stripAnsi(value) {
  return String(value ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
}

export function errorText(error) {
  return String(error?.message || error || '').toLowerCase()
}

export function isCapacityError(error) {
  const message = errorText(error)
  return (
    message.includes('service unavailable')
    || message.includes('503')
    || message.includes('capacity')
    || message.includes('resource exhausted')
    || message.includes('try again later')
  )
}

export function isEntitlementError(error) {
  const message = errorText(error)
  return (
    message.includes('rejected accelerator')
    || message.includes('quota or entitlement')
    || message.includes('not have quota')
    || message.includes('entitlement')
  )
}

export function parseRetryAfter(value, now) {
  if (value === null || value === undefined || value === '') return undefined
  const text = String(value).trim()
  const seconds = Number(text)
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds))
  const timestamp = Date.parse(text)
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.ceil((timestamp - now) / 1000))
  }
  return undefined
}

// Providers describe retry delays inconsistently: numeric fields, compact
// "retryDelay":"69235s" JSON, and human "retry in 19h13m55s" prose. Read only
// what the error itself reports - never a vendor table - and fail soft.
export function retrySecondsFromText(text) {
  if (typeof text !== 'string' || !text) return null
  const compact = text.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i)
  if (compact) {
    const seconds = Number(compact[1])
    if (Number.isFinite(seconds) && seconds > 0) return seconds
  }
  const human = text.match(
    /retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)h(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?/i
  )
  if (human) {
    const total = (Number(human[1]) || 0) * 3600 +
      (Number(human[2]) || 0) * 60 +
      (Number(human[3]) || 0)
    if (total > 0) return total
  }
  const secondsOnly = text.match(/retry\s+(?:in|after)\s+(?:about\s+)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i)
  if (secondsOnly) {
    const seconds = Number(secondsOnly[1])
    if (Number.isFinite(seconds) && seconds > 0) return seconds
  }
  return null
}

export function isRateLimitText(text) {
  return /\b429\b|rate.?limit|quota.?exhausted|RESOURCE_EXHAUSTED|too many requests|\b(?:tokens|requests)\s+per\s+(?:minute|hour|day)\b|\b(?:TPM|RPM|TPD|RPD)\b[\s\S]{0,40}\bLimit\b/i.test(String(text ?? ''))
}

export function estimateTokens(text) {
  const value = String(text ?? '')
  return value ? Math.max(1, Math.ceil(value.length / 4)) : 0
}

export function joinMessagesForPrompt(messages = []) {
  return messages
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n\n')
}

// Existing probe detection (allowConfigSource): a lane with an explicit
// isolated config (configHome and/or --no-keyring) keeps its credential in
// that config, so the parent GEMINI_API_KEY must not leak into the child.
// The default lane has no such config: pass GEMINI_API_KEY through when
// present so env-configured setups work alongside keyring ones (#474 X11).
// Only env var names are considered here; values are never logged.

export function isFreeTierVerificationError(text) {
  return /FREE_TIER_VERIFICATION_REQUIRED|free_tier_verification_required/i.test(String(text ?? ''))
}

export function parseCliRetryDelaySeconds(error) {
  if (!error || typeof error !== 'object') return undefined
  const direct = Number(error.retryAfter ?? error.retry_after)
  if (Number.isFinite(direct) && direct > 0) return direct
  const message = typeof error.message === 'string' ? error.message : ''
  const body = typeof error.response?.body === 'string' ? error.response.body : ''
  return retrySecondsFromText(message) ?? retrySecondsFromText(body) ?? undefined
}

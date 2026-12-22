// Objective: Pure swarm-relay failure classification - provider error patterns and their decisions.
// Requirements: Zero host I/O. Patterns classify stderr/stdout text; retry eligibility fails closed on shared limits.
// Relevant Files: scripts/swarm-relay.mjs (adapter), scripts/swarm-relay-core.mjs
// Important Context: Extracted from the user file swarm-relay.mjs without behavior change.

export const RPM_THROTTLE_PATTERN = /429|resource_exhausted|rate.?limit|too many requests|quota.*(exceed|exhaust)|exhausted.*quota/i
export const AUTH_FAILURE_PATTERN = /401|403|unauthenticated|unauthorized|invalid api key|api key (not valid|expired|invalid)/i
// A provider can return a 404 when a free model has been retired or its free period ended.
// Classify that exact model-level condition before the generic 'unavailable' transient match.
export const MODEL_UNAVAILABLE_PATTERN = /\bHTTP\s*404\b[^\r\n]{0,200}\b(?:model|free period)\b|\b(?:model|free period)\b[^\r\n]{0,160}\b(?:not found|free period has ended|retired|deprecated)\b/i
export const TRANSIENT_PATTERN = /500|502|503|504|unavailable|timeout|timed out|connection reset|econnreset|socket hang up|internal error/i

export function classifyFailure({ exitCode, stderr = '', stdout = '' }) {
  if (exitCode === 0 || exitCode === null) return null
  const text = `${stderr}\n${stdout}`
  if (RPM_THROTTLE_PATTERN.test(text)) return 'rpm_throttled'
  if (AUTH_FAILURE_PATTERN.test(text)) return 'auth_failure'
  if (MODEL_UNAVAILABLE_PATTERN.test(text)) return 'model_unavailable'
  if (TRANSIENT_PATTERN.test(text)) return 'transient'
  return 'real_failure'
}

const FAILURE_TAIL_MAX_CHARS = 400

export function classifyFailureTail({ exitCode, stderr = '', stdout = '' }) {
  if (exitCode === 0 || exitCode === null) return ''
  const text = `${stderr}\n${stdout}`.trim()
  if (!text) return ''
  return text.length <= FAILURE_TAIL_MAX_CHARS ? text : text.slice(-FAILURE_TAIL_MAX_CHARS)
}

// A weekly AGY pool quota is shared across the models in that pool. A retry is
// safe only when the provider explicitly attributes a quota/availability failure
// to the exact model we just called; generic 429s and pool/account limits fail closed.
const AGY_SHARED_LIMIT_PATTERN = /\b(?:weekly|daily|account|project|organization|org|subscription|shared|pool|workspace|global|overall)\b[^\r\n]{0,48}\b(?:quota|limit|budget|allowance|rate[\s_-]*limit)\b|\b(?:quota|limit|budget|allowance|rate[\s_-]*limit)\b[^\r\n]{0,48}\b(?:weekly|daily|account|project|organization|org|subscription|shared|pool|workspace|global|overall)\b|\b(?:current|total|overall)\s+(?:provider\s+)?quota\b|\byou have exceeded (?:your|the) (?:current )?quota\b/i
const AGY_MODEL_FAILURE_SIGNAL = '(?:quota\\s+(?:is\\s+)?(?:exhausted|exceeded|unavailable|limit(?:ed)?|reached)|rate[\\s_-]*limit(?:ed|\\s+(?:exceeded|reached))|resource[_ -]exhausted|unavailable|overloaded|capacity(?:\\s+(?:is\\s+)?(?:exhausted|unavailable|exceeded)))'

export function isEligibleAgyModelRetry({ failureClass, stderr = '', stdout = '', model = null } = {}) {
  if (!model || !['rpm_throttled', 'transient'].includes(failureClass)) return false
  const text = `${stderr}\n${stdout}`
  if (AGY_SHARED_LIMIT_PATTERN.test(text)) return false

  const escapedModel = String(model).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const modelScope = `(?:\\bmodel(?:\\s+(?:id|name))?\\s*[:=]?\\s*[\"']?${escapedModel}[\"']?|[\"']?${escapedModel}[\"']?\\s+model\\b)`
  const modelFirst = new RegExp(`${modelScope}[^\\r\\n]{0,120}\\b${AGY_MODEL_FAILURE_SIGNAL}\\b`, 'i')
  const signalFirst = new RegExp(`\\b${AGY_MODEL_FAILURE_SIGNAL}\\b[^\\r\\n]{0,120}(?:for|on|against)\\s+${modelScope}`, 'i')
  return modelFirst.test(text) || signalFirst.test(text)
}

export function buildOpenCodeResolutionTelemetry(result) {
  if (!result || typeof result !== 'object') return null
  return {
    ok: result.ok === true,
    ...(result.binPath ? { binPath: result.binPath } : {}),
    ...(result.realPath ? { realPath: result.realPath } : {}),
    ...(result.source ? { source: result.source } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.checked ? { checked: result.checked } : {}),
    ...(result.skipped ? { skipped: result.skipped } : {})
  }
}

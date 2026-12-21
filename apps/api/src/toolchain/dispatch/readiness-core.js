/**
 * Pure readiness algebra (MPW-READINESS-CORE-001).
 *
 * Zero host I/O: inputs are values and time is an explicit argument. The
 * adapter in scripts/swarm-readiness.mjs owns filesystem, CLI probes, and the
 * clock defaults.
 */

export const READINESS_SCHEMA = 'swarm.readiness/v1'

const AGY_USAGE_LABELS = Object.freeze({
  'agy-gemini': 'gemini models',
  'agy-claude-gpt': 'claude and gpt models'
})
const DEFERRABLE_EVIDENCE_STATES = new Set(['missing', 'stale'])

/**
 * Normalize session-registry model display labels (e.g. "Gemini 4 Neon (Low)")
 * to canonical lowercase hyphenated slugs (e.g. "gemini-4-neon-low").
 * Preserves provider prefixes separated by `/`.
 */
export function normalizeModelIdentity(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  return trimmed
    .split('/')
    .map(segment => segment
      .trim()
      .toLowerCase()
      .replace(/\(([^)]*)\)/g, '-$1')
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, ''))
    .filter(Boolean)
    .join('/')
}

/**
 * Classify a blocked readiness report as either a pool-scoped deferral
 * (missing or stale quota/provider evidence with no hard safety blocker)
 * or a genuine hard blocker (exhaustion, cooldown, billing, auth, workspace,
 * kill-switch, session binding, CLI/policy).
 */
export function classifyReadinessDeferral(report) {
  if (!report || report.dispatchEligible === true || report.verdict === 'PASS') {
    return { deferrable: false, reason: null, pool: report?.target?.quotaPool || null, causes: [] }
  }
  const pool = report.target?.quotaPool || null
  const checks = Array.isArray(report.checks) ? report.checks : []
  const blocked = checks.filter(c => c && c.state === 'BLOCKED')
  if (!blocked.length) {
    return { deferrable: false, reason: 'readiness_gate_blocked', pool, causes: [] }
  }
  const causes = []
  const hardChecks = []
  const quotaEvidence = report.evidenceFreshness?.quota || {}
  const modelState = report.evidenceFreshness?.providerModel?.model?.state || null
  const providerState = report.evidenceFreshness?.providerModel?.provider?.state || null
  for (const check of blocked) {
    if (check.id === 'quota_freshness') {
      const detail = String(check.detail || '').toLowerCase()
      const hardQuota = quotaEvidence.exhausted === true
        || quotaEvidence.policy === 'conserve'
        || quotaEvidence.state === 'restrictive'
        || quotaEvidence.state === 'future_timestamp'
        || /\b(exhausted|cooldown|billing|restrictive|limit reached)\b/.test(detail)
      if (!hardQuota && DEFERRABLE_EVIDENCE_STATES.has(quotaEvidence.state)) {
        causes.push(`quota_${quotaEvidence.state}`)
      } else {
        hardChecks.push(check.id)
      }
    } else if (check.id === 'provider_model_health') {
      const mOk = !modelState || modelState === 'fresh_healthy' || DEFERRABLE_EVIDENCE_STATES.has(modelState)
      const pOk = !providerState || providerState === 'fresh_healthy' || DEFERRABLE_EVIDENCE_STATES.has(providerState)
      if (mOk && pOk && (DEFERRABLE_EVIDENCE_STATES.has(modelState) || DEFERRABLE_EVIDENCE_STATES.has(providerState))) {
        if (DEFERRABLE_EVIDENCE_STATES.has(modelState)) causes.push(`model_${modelState}`)
        if (DEFERRABLE_EVIDENCE_STATES.has(providerState)) causes.push(`provider_${providerState}`)
      } else {
        hardChecks.push(check.id)
      }
    } else {
      hardChecks.push(check.id)
    }
  }
  if (hardChecks.length > 0 || !causes.length) {
    return { deferrable: false, reason: 'readiness_gate_blocked', pool, causes, hardChecks }
  }
  return { deferrable: true, reason: 'pool_deferred', pool, causes, hardChecks: [] }
}

export function parseAgyUsage(text, pool, observedAt) {
  const label = AGY_USAGE_LABELS[pool]
  if (!label || typeof text !== 'string') return null
  const values = {}
  const row = /^(.*?)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d{1,3})\s*%\s+(.+)$/i
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(row)
    if (!match || match[1].trim().toLowerCase() !== label) continue
    const pct = Number(match[3])
    if (Number.isInteger(pct) && pct >= 0 && pct <= 100 && match[4].trim()) {
      values[match[2].toLowerCase().startsWith('weekly') ? 'weeklyRemainingPct' : 'fiveHourRemainingPct'] = pct
    }
  }
  if (values.weeklyRemainingPct === undefined || values.fiveHourRemainingPct === undefined) return null
  return { ...values, observedAt, healthy: values.weeklyRemainingPct > 0 && values.fiveHourRemainingPct > 0 }
}

export function canBootstrapProviderHealth({ allowed = false, cli, sessionMode, auth, quota, modelState, providerState } = {}) {
  return allowed === true && cli === 'agy' && sessionMode === 'select_or_create' &&
    auth?.state === 'authenticated' && quota?.state === 'healthy' &&
    modelState === 'missing' && providerState === 'missing'
}

export function evaluateSwarmReadiness(input = {}, nowMs) {
  const checks = []
  const add = (id, pass, detail) => checks.push({ id, state: pass ? 'PASS' : 'BLOCKED', critical: true, detail })
  add('cli_runtime', input.cliAvailable === true, input.cliAvailable ? 'CLI executable found' : 'CLI executable missing')
  const canSelectOrCreate = input.sessionMode === 'select_or_create'
  add('session_registration', canSelectOrCreate || input.sessionFound === true, canSelectOrCreate ? 'No session ID is pinned; dispatcher may reuse an exact match or create a new CLI session' : input.sessionFound ? 'Pinned session found' : 'Pinned session missing')
  add('session_binding', canSelectOrCreate || input.sessionBinding?.valid === true, canSelectOrCreate ? 'No existing session is being asserted; dispatcher must enforce the exact CLI/provider/model/pool during selection or creation' : input.sessionBinding?.detail || 'Pinned CLI/provider/model/pool do not match the registered session')
  add('model_fallback_policy', input.modelFallbackPolicy?.state === 'strict', input.modelFallbackPolicy?.detail || 'Model fallback policy is unverified')
  add('authentication', input.auth?.state === 'authenticated', input.auth?.detail || 'Authentication unverified')
  const providerHealthy = input.provider?.state === 'healthy' || (input.provider?.state === 'bootstrap' && input.allowProviderBootstrap === true)
  add('provider_model_health', providerHealthy, input.provider?.detail || 'Provider/model health unverified')
  add('quota_freshness', input.quota?.state === 'healthy', input.quota?.detail || 'Quota observation missing or stale')
  add('operator_authority', input.authority?.state === 'valid', input.authority?.detail || 'Operator authority unverified')
  add('workspace_identity', input.workspace?.state === 'valid', input.workspace?.detail || 'Workspace identity unverified')
  add('kill_switch', input.killSwitchArmed !== true, input.killSwitchArmed ? 'STOP_SWARM is present' : 'STOP_SWARM is clear')
  const blockedCount = checks.filter(c => c.state === 'BLOCKED').length
  return { schema: READINESS_SCHEMA, evaluatedAt: new Date(nowMs).toISOString(), verdict: blockedCount ? 'BLOCKED' : 'PASS', dispatchEligible: blockedCount === 0, blockedCount, checks }
}

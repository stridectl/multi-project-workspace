// Objective: Pure swarm-readiness algebra - provider observation evaluation and age policy constants.
// Requirements: Zero host I/O. Observations, sessions and the clock are values; the adapter owns collection and files.
// Relevant Files: scripts/swarm-readiness.mjs (adapter), scripts/swarm-readiness-core.mjs
// Important Context: Extracted from the user file swarm-readiness.mjs without behavior change.
import { normalizeModelIdentity } from '../apps/api/src/toolchain/dispatch/readiness-core.js'

export const DEFAULT_MAX_OBSERVATION_AGE_MS = 6 * 60 * 60 * 1000
// poolUsagePolicy v2026-12-11.1: pool-usage (quota) evidence must be <=5h old, tier-independent.

export const POOL_USAGE_POLICY_VERSION = '2026-12-11.1'

export const DEFAULT_POOL_USAGE_MAX_AGE_MS = 5 * 60 * 60 * 1000

export const time = v => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : null }

export function evaluateProviderObservation({ scope, target, leaseStoreObservations, sessionObservations, registrySessions, targetProvider, targetModel, cli, pool, sessionId, nowMs, maxAgeMs, maxFutureSkewMs }) {
  if (target === undefined || target === null || String(target).trim() === '') {
    return { scope, target: target ?? null, state: 'missing', source: null, observedAt: null, ageMs: null, kind: null, candidateCount: 0, detail: `Expected ${scope} target is not pinned` }
  }

  const expectedTarget = String(target)
  const expectedModelKey = scope === 'model' ? normalizeModelIdentity(expectedTarget) : null
  const targetsMatch = candidateTarget => scope === 'model'
    ? normalizeModelIdentity(String(candidateTarget ?? '')) === expectedModelKey
    : String(candidateTarget ?? '') === expectedTarget
  const hasPool = typeof pool === 'string' && pool.trim().length > 0
  const poolMatches = observation => typeof observation?.pool === 'string' && observation.pool.trim() === pool.trim()
  const matchingLeaseObservations = leaseStoreObservations
    .filter(observation => observation?.scope === scope && targetsMatch(observation?.target))
  const validLeaseObservation = observation => observation?.probeScope === scope
    && (scope !== 'model' || (typeof observation?.pool === 'string' && observation.pool.trim() && observation.pool === pool))
  const exactLeaseObservations = matchingLeaseObservations
    .filter(validLeaseObservation)
    .map(observation => ({ ...observation, source: 'lease-store' }))
  const rejectedLeaseObservationCount = matchingLeaseObservations.length - exactLeaseObservations.length
  // Session-registry health is only admissible when it carries the same explicit
  // probe provenance as lease-store evidence. A generic lastProbeAt/health flag
  // must not be relabelled as a provider or model observation by this reader.
  const matchingSessionObservations = sessionObservations
    .filter(observation => observation?.scope === scope
      && observation?.probeScope === scope
      && targetsMatch(observation?.target)
      && (scope !== 'model' || (typeof observation?.pool === 'string' && observation.pool.trim() && observation.pool === pool)))
    .map(observation => ({
      scope,
      target: expectedTarget,
      kind: observation.kind,
      observedAt: observation.observedAt,
      source: 'session-registry-session',
      sessionId: observation.sessionId
    }))
  const candidates = [...exactLeaseObservations, ...matchingSessionObservations]
  // Scope mismatch detection strictly to the selected pool so observations from
  // unrelated pools (e.g., OpenCode, Nvidia, OpenRouter) never classify missing
  // evidence for the selected pool as target_mismatch.
  const mismatchedLeaseTarget = leaseStoreObservations.some(observation =>
    observation?.scope === scope
    && (!hasPool || poolMatches(observation))
    && !targetsMatch(observation?.target)
  )
  const mismatchedSessionTarget = registrySessions.some(candidate => {
    const pinnedSession = sessionId && candidate?.sessionId === sessionId
    // An unpinned task may select a different model/provider within the same
    // CLI and quota pool (notably AGY's Gemini and Claude/GPT model families).
    // Only a specifically pinned session can make another session a mismatch.
    return pinnedSession && (
      (targetProvider && candidate?.provider && candidate.provider !== targetProvider) ||
      (targetModel && candidate?.model && normalizeModelIdentity(candidate.model) !== normalizeModelIdentity(targetModel))
    )
  })

  if (!candidates.length) {
    const mismatch = mismatchedLeaseTarget || mismatchedSessionTarget
    return {
      scope,
      target: expectedTarget,
      state: mismatch ? 'target_mismatch' : 'missing',
      source: null,
      observedAt: null,
      ageMs: null,
      kind: null,
      candidateCount: 0,
      rejectedObservationCount: rejectedLeaseObservationCount,
      detail: mismatch
        ? `No observation matches ${scope}:${expectedTarget}; available evidence targets differ`
        : rejectedLeaseObservationCount
          ? `Matching ${scope}:${expectedTarget} lease-store observations rejected: explicit probe scope and exact quota pool are required`
          : `No observation exists for ${scope}:${expectedTarget}`
    }
  }

  const parsed = candidates.map(candidate => ({ candidate, at: time(candidate.observedAt) }))
  const invalidTimestamp = parsed.find(entry => entry.at === null)
  if (invalidTimestamp) {
    return {
      scope,
      target: expectedTarget,
      state: 'invalid_timestamp',
      source: invalidTimestamp.candidate.source,
      observedAt: invalidTimestamp.candidate.observedAt ?? null,
      ageMs: null,
      kind: invalidTimestamp.candidate.kind ?? null,
      candidateCount: candidates.length,
      detail: `Matching ${scope}:${expectedTarget} evidence has no valid observedAt timestamp`
    }
  }

  parsed.sort((a, b) => {
    const newestFirst = b.at - a.at
    if (newestFirst !== 0) return newestFirst
    const aUnhealthy = a.candidate.kind !== 'ok'
    const bUnhealthy = b.candidate.kind !== 'ok'
    return Number(bUnhealthy) - Number(aUnhealthy)
  })
  const latest = parsed[0]
  const ageMs = nowMs - latest.at
  let state = 'fresh_healthy'
  let detail = `Fresh healthy ${scope} observation for exact target ${expectedTarget}`
  if (latest.at > nowMs + maxFutureSkewMs) {
    state = 'future_timestamp'
    detail = `${scope} observation timestamp is in the future: observedAt=${new Date(latest.at).toISOString()}; now=${new Date(nowMs).toISOString()}; allowedSkewMs=${maxFutureSkewMs}`
  } else if (ageMs > maxAgeMs) {
    state = 'stale'
    detail = `${scope} observation stale: observedAt=${new Date(latest.at).toISOString()}; ageMs=${ageMs}; maxAgeMs=${maxAgeMs}`
  } else if (latest.candidate.kind !== 'ok') {
    state = 'unhealthy'
    detail = `${scope} observation is not healthy: kind=${String(latest.candidate.kind ?? 'unknown')}`
  }

  return {
    scope,
    target: expectedTarget,
    state,
    source: latest.candidate.source,
    observedAt: new Date(latest.at).toISOString(),
    ageMs,
    kind: latest.candidate.kind ?? null,
    candidateCount: candidates.length,
    detail
  }
}

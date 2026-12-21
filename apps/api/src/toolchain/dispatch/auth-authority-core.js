/**
 * Pure authorization decision machine (AUTH-001 S2).
 *
 * Zero host I/O: the authority document and the current time are inputs.
 * The adapter in auth-authority.js owns file loading, protected writes,
 * environment resolution, and session issuance.
 */

export const AUTHORITY_SCHEMA = 'auth-authority/v1'

export const ACTION_CLASSES = Object.freeze(['read', 'register', 'mutate', 'publish', 'admin'])
const CLASS_RANK = Object.freeze({ read: 0, register: 1, mutate: 2, publish: 3, admin: 4 })

const toMs = (value) => (
  value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value))
)

/**
 * Mechanical verdict over an in-memory authority document. Deterministic;
 * never throws.
 *
 * Checks, in order: operator identity -> delegation existence -> action class
 * (ranked: granted class must cover the requested class) -> resource scope
 * (prefix match; '*' covers all) -> expiry (active at `nowMs`).
 */
export function evaluateAuthorizationDecision({
  authority,
  subjectId,
  actionClass = 'read',
  resource = null,
  nowMs
} = {}) {
  const subject = String(subjectId || '').trim()
  if (!subject) return { authorized: false, reason: 'subject_required', subjectId: null }

  // The operator is the root of trust: full authority, no expiry.
  if (subject === authority.operator.id) {
    return { authorized: true, reason: 'operator_identity', subjectId: subject, actionClass }
  }

  const requested = CLASS_RANK[actionClass] ?? -1
  if (requested < 0) return { authorized: false, reason: `invalid_action_class:${actionClass}`, subjectId: subject }

  const delegations = Array.isArray(authority.delegations) ? authority.delegations : []
  const match = delegations.find((d) => d.subjectId === subject)
  if (!match) return { authorized: false, reason: 'no_delegation', subjectId: subject, actionClass }

  const granted = CLASS_RANK[match.actionClass] ?? -1
  if (granted < requested) {
    return { authorized: false, reason: `action_class_insufficient:${match.actionClass}`, subjectId: subject, actionClass }
  }

  if (resource && match.resourceScope !== '*') {
    const scope = String(match.resourceScope || '')
    if (!resource.startsWith(scope)) {
      return { authorized: false, reason: 'resource_scope_mismatch', subjectId: subject, actionClass, resource }
    }
  }

  if (match.expiresAt) {
    const exp = Date.parse(match.expiresAt)
    const at = toMs(nowMs)
    if (!Number.isFinite(exp) || at >= exp) {
      return { authorized: false, reason: 'delegation_expired', subjectId: subject, actionClass, expiresAt: match.expiresAt }
    }
  }

  return { authorized: true, reason: 'delegation_active', subjectId: subject, actionClass }
}

/** Split supervisor sessions into active and expired at `nowMs`. */
export function filterActiveSupervisorSessions(sessions, nowMs) {
  const at = toMs(nowMs)
  const list = Array.isArray(sessions) ? sessions : []
  const active = list.filter((s) => Date.parse(s.expiresAt) > at)
  return { active, expiredCount: list.length - active.length }
}

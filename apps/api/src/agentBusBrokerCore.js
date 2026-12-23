// Objective: Pure agent-bus broker algebra - actor authority, recipient targeting and message-edge decisions.
// Requirements: Zero host I/O. Store read results, runs and agents are plain values; the adapter owns every lookup and error envelope.
// Decisions: An explicit agent id wins over a bearer token; a token is only eligible at 20+ characters; an actor never exposes its token hash; the star topology has exactly one parent per run, so role edges already imply the primary-parent target.
// Relevant Files: apps/api/src/agentBus.js (adapter), apps/api/src/agentBusBrokerCore.js, apps/api/src/agentBusCore.js, apps/api/src/agentProtocol.js
// Important Context: Extracted from the user file agentBus.js without behavior change (AGENTBUS-BROKER-PORT-001 Tier 1).
import { allowedAgentEdge } from './agentProtocol.js'
import { errorResult } from './agentBusCore.js'

/**
 * A bearer token is only worth looking up when it could ever match a stored
 * hash. The adapter uses this before hashing so short or missing tokens stay a
 * cheap no-op.
 */
export function tokenEligible(token) {
  return typeof token === 'string' && token.length >= 20
}

/**
 * Resolve the acting agent from an explicit agent id or a bearer token.
 *
 * The adapter passes the store reads it already performed as values:
 * `agentById` is the getAgent(agentId) result and `agentByTokenHash` is the
 * getAgentByTokenHash(hashToken(token)) result. An explicit agent id wins over
 * a token, and the token is only consulted when it is eligible. Returns the
 * actor without its token hash, or null when nothing resolved.
 */
export function authorizeActor({ token, agentId, agentById = null, agentByTokenHash = null } = {}) {
  const actor = typeof agentId === 'string' && agentId
    ? agentById
    : tokenEligible(token)
      ? agentByTokenHash
      : null
  return actor ? { ...actor, tokenHash: undefined } : null
}

/**
 * Authorize a resolved actor against the run it claims to work in. The error
 * precedence is part of the contract: unauthenticated (401) before a foreign
 * run (403) before a missing run (404).
 */
export function authorizeRunActor({ actor, runId, run } = {}) {
  if (!actor) return errorResult(401, 'A valid agent token is required.')
  if (actor.runId !== runId) {
    return errorResult(403, 'The agent token does not belong to this run.')
  }
  if (!run) return errorResult(404, 'Agent run not found.')
  return { agent: actor, run }
}

/**
 * Resolve a message recipient selector against the agents of one run.
 * `parent` and `reviewer` address the run's primary and reviewer agents; every
 * other selector is an agent id (only when it belongs to the run) or an agent
 * name.
 */
export function resolveRecipientTarget({ run, selector, agents = [] } = {}) {
  if (typeof selector !== 'string' || !selector.trim()) return null
  const value = selector.trim()
  if (value === 'parent') {
    return run.primaryAgentId
      ? agents.find((agent) => agent.id === run.primaryAgentId) ?? null
      : null
  }
  if (value === 'reviewer') {
    return run.reviewerAgentId
      ? agents.find((agent) => agent.id === run.reviewerAgentId) ?? null
      : null
  }
  const byId = agents.find((agent) => agent.id === value)
  if (byId && byId.runId === run.id) return byId
  return agents.find((agent) => agent.name === value) ?? null
}

/**
 * Decide whether a sender may address a recipient for a message kind. Returns
 * `{ ok: true }` or a denial carrying the exact status and message the broker
 * has always returned, so the adapter keeps its error envelope unchanged.
 */
export function canMessageAgent({ kind, sender, recipient, parentAgentId = null } = {}) {
  if (!sender || !recipient) {
    return deny(404, 'Recipient agent was not found in this run.')
  }
  if (recipient.id === sender.id) {
    return deny(400, 'An agent cannot message itself.')
  }
  if (!allowedAgentEdge(kind, sender.role, recipient.role)) {
    return deny(403, `Edge ${sender.role} -> ${recipient.role} is not allowed for ${kind}.`)
  }
  // Star topology: a worker only ever reaches the primary parent. The edge
  // table already restricts workers to the parent role and a run has exactly
  // one parent, so this stays a fail-closed guard against a malformed store.
  if (parentAgentId && sender.role === 'worker' && recipient.role === 'parent' && recipient.id !== parentAgentId) {
    return deny(403, `Edge ${sender.role} -> ${recipient.role} is not allowed for ${kind}.`)
  }
  return { ok: true }
}

function deny(status, message) {
  return { ok: false, status, message }
}

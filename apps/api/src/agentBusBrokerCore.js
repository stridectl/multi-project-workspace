// Objective: Pure agent-bus broker algebra - actor authority, recipient targeting, message-edge and dispatch-gate decisions.
// Requirements: Zero host I/O. Store read results, runs, agents and quota snapshots are plain values; the adapter owns every lookup, the modelBudget call and the error envelope.
// Decisions: An explicit agent id wins over a bearer token; a token is only eligible at 20+ characters; an actor never exposes its token hash; the star topology has exactly one parent per run, so role edges already imply the primary-parent target; the run budget is checked before any quota consultation, and preReserved never consults modelBudget.
// Relevant Files: apps/api/src/agentBus.js (adapter), apps/api/src/agentBusBrokerCore.js, apps/api/src/agentBusCore.js, apps/api/src/agentProtocol.js
// Important Context: Extracted from the user file agentBus.js without behavior change (AGENTBUS-BROKER-PORT-001 Tier 1).
import { AGENT_RUN_STATES, allowedAgentEdge, isTerminalRunState } from './agentProtocol.js'
import { RUN_TRANSITIONS, errorResult } from './agentBusCore.js'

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

/**
 * Decide whether the adapter should consult modelBudget.check for this
 * assignment. The check is a port call, so its call condition is itself part of
 * the contract: never for an exhausted run, never without a model, never when
 * the caller already reserved a slot, and never when no checker is configured.
 */
export function needsQuotaCheck({ budgetState, model, preReserved = false, hasBudgetCheck = true } = {}) {
  if (!hasBudgetCheck) return false
  if (!model) return false
  if (preReserved) return false
  return !budgetState?.exhausted
}

/**
 * Decide whether a new assignment may be dispatched, in the broker's order:
 * run budget, then provider quota, then per-provider concurrency.
 *
 * The adapter passes the read results it already gathered as values:
 * `budgetState` is runBudgetState(run), `model` is the resolved recipient
 * model, `quota` is the modelBudget.check result when needsQuotaCheck allowed
 * the call, `providerAssignments` is the active assignment count for the
 * provider and `providerLimit` is the configured parallelism.
 *
 * Returns `{ allowed: true }` or `{ allowed: false, reason, ...data }` with a
 * reason of `run-budget-exhausted`, `provider-quota-exhausted` or
 * `provider-parallel-limit`. The adapter maps reasons to the unchanged error
 * envelopes.
 */
export function evaluateDispatchGate({
  budgetState,
  model = null,
  quota = null,
  providerAssignments = 0,
  providerLimit = 1,
  preReserved = false
} = {}) {
  if (budgetState?.exhausted) {
    return {
      allowed: false,
      reason: 'run-budget-exhausted',
      budget: {
        exhausted: budgetState.exhausted,
        budget: budgetState.budget,
        usage: budgetState.usage,
        remaining: budgetState.remaining
      }
    }
  }
  // Without a resolvable model the recipient has no provider to gate.
  if (!model) return { allowed: true }
  if (!preReserved && quota && quota.ok === false) {
    return { allowed: false, reason: 'provider-quota-exhausted', model, quota }
  }
  if (providerAssignments >= providerLimit) {
    return {
      allowed: false,
      reason: 'provider-parallel-limit',
      provider: model.provider,
      activeAssignments: providerAssignments,
      parallelLimit: providerLimit
    }
  }
  return { allowed: true }
}

/**
 * The agent state a terminal run state forces on every agent that is not
 * already terminal. Non-terminal run states leave agents alone (null).
 */
export function agentStateForRunState(runState) {
  if (runState === 'completed') return 'done'
  if (runState === 'cancelled') return 'cancelled'
  if (runState === 'failed') return 'failed'
  return null
}

/**
 * Decide whether a run may move from one state to another and what the move
 * persists. Mirrors transitionRun exactly: an unknown target is 400, an edge
 * outside RUN_TRANSITIONS is 409, and a valid move returns the store patch, the
 * terminal agent state to fan out (null when not terminal) and the event data.
 *
 * All inputs are values: `from` is the stored run state, `startedAt` is the
 * stored start timestamp (undefined when the run never started), `error` and
 * `result` are the caller's optional payloads, and `at` is the clock reading.
 */
export function evaluateRunTransition({
  from,
  to,
  startedAt,
  error,
  result,
  at
} = {}) {
  if (!AGENT_RUN_STATES.has(to)) {
    return errorResult(400, `Run state must be one of: ${[...AGENT_RUN_STATES].join(', ')}.`)
  }
  if (!RUN_TRANSITIONS[from]?.has(to)) {
    return errorResult(409, `Cannot transition an agent run from ${from} to ${to}.`)
  }
  const terminal = isTerminalRunState(to)
  return {
    state: to,
    terminal,
    patch: {
      state: to,
      startedAt: startedAt === undefined && to !== 'draft' ? at : undefined,
      finishedAt: terminal ? at : undefined,
      error: error ?? (to === 'failed' ? 'Run failed.' : undefined),
      result,
      updatedAt: at
    },
    agentState: agentStateForRunState(to),
    event: { from, to, error: error ?? null }
  }
}

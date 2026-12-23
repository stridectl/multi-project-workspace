import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  agentStateForRunState,
  authorizeActor,
  authorizeRunActor,
  canMessageAgent,
  classifyMessageOutcome,
  evaluateDispatchGate,
  evaluateInboxClaim,
  evaluateRunTransition,
  inboxClaimEffects,
  needsQuotaCheck,
  resolveRecipientTarget,
  tokenEligible
} from '../src/agentBusBrokerCore.js'

const parent = { id: 'agt_parent', runId: 'run_1', role: 'parent', name: 'parent', tokenHash: 'hash-parent' }
const reviewer = { id: 'agt_reviewer', runId: 'run_1', role: 'reviewer', name: 'reviewer', tokenHash: 'hash-reviewer' }
const worker = { id: 'agt_worker', runId: 'run_1', role: 'worker', name: 'worker-a', tokenHash: 'hash-worker' }
const foreign = { id: 'agt_foreign', runId: 'run_2', role: 'worker', name: 'worker-x', tokenHash: 'hash-foreign' }
const run = { id: 'run_1', state: 'running', primaryAgentId: parent.id, reviewerAgentId: reviewer.id }
const agents = [parent, reviewer, worker]

test('tokenEligible only accepts strings of at least 20 characters', () => {
  assert.equal(tokenEligible('agent_short'), false)
  assert.equal(tokenEligible('agent_0123456789abcdef'), true)
  assert.equal(tokenEligible(undefined), false)
  assert.equal(tokenEligible(42), false)
})

test('authorizeActor prefers an explicit agent id over a token', () => {
  const actor = authorizeActor({
    token: 'agent_0123456789abcdef',
    agentId: worker.id,
    agentById: worker,
    agentByTokenHash: parent
  })
  assert.equal(actor.id, worker.id)
  assert.equal(actor.tokenHash, undefined)
})

test('authorizeActor resolves a token only when it is eligible', () => {
  assert.equal(authorizeActor({ token: 'agent_short', agentByTokenHash: parent }), null)
  const actor = authorizeActor({ token: 'agent_0123456789abcdef', agentByTokenHash: parent })
  assert.equal(actor.id, parent.id)
  assert.equal(actor.tokenHash, undefined)
  assert.equal(authorizeActor({ token: 'agent_0123456789abcdef' }), null)
  assert.equal(authorizeActor({}), null)
})

test('authorizeRunActor keeps the 401, 403, 404 precedence', () => {
  assert.equal(authorizeRunActor({ actor: null, runId: run.id, run }).error.status, 401)
  assert.equal(
    authorizeRunActor({ actor: foreign, runId: run.id, run }).error.status,
    403
  )
  assert.equal(
    authorizeRunActor({ actor: worker, runId: run.id, run: null }).error.status,
    404
  )
  assert.deepEqual(authorizeRunActor({ actor: worker, runId: run.id, run }), { agent: worker, run })
})

test('resolveRecipientTarget resolves roles, ids and names within the run', () => {
  assert.equal(resolveRecipientTarget({ run, selector: 'parent', agents }).id, parent.id)
  assert.equal(resolveRecipientTarget({ run, selector: ' reviewer ', agents }).id, reviewer.id)
  assert.equal(resolveRecipientTarget({ run, selector: worker.id, agents }).id, worker.id)
  assert.equal(resolveRecipientTarget({ run, selector: 'worker-a', agents }).id, worker.id)
  assert.equal(resolveRecipientTarget({ run, selector: 'ghost', agents }), null)
  assert.equal(resolveRecipientTarget({ run, selector: '   ', agents }), null)
  assert.equal(resolveRecipientTarget({ run, selector: 42, agents }), null)
})

test('resolveRecipientTarget does not leak agents from another run', () => {
  assert.equal(resolveRecipientTarget({ run, selector: foreign.id, agents: [foreign] }), null)
  // A selector that is a foreign id can still match a local agent name.
  const named = { ...worker, id: 'agt_local', name: foreign.id }
  assert.equal(
    resolveRecipientTarget({ run, selector: foreign.id, agents: [named] }).id,
    named.id
  )
})

test('canMessageAgent rejects self-messages and every worker-to-worker edge', () => {
  const self = canMessageAgent({ kind: 'progress', sender: worker, recipient: worker })
  assert.equal(self.ok, false)
  assert.equal(self.status, 400)
  assert.equal(self.message, 'An agent cannot message itself.')

  const peer = canMessageAgent({ kind: 'result', sender: worker, recipient: { ...parent, id: 'agt_peer', role: 'worker' } })
  assert.equal(peer.status, 403)
  assert.equal(peer.message, 'Edge worker -> worker is not allowed for result.')

  const reviewerEdge = canMessageAgent({ kind: 'question', sender: worker, recipient: reviewer })
  assert.equal(reviewerEdge.status, 403)
  assert.equal(reviewerEdge.message, 'Edge worker -> reviewer is not allowed for question.')

  const missing = canMessageAgent({ kind: 'progress', sender: worker, recipient: null })
  assert.equal(missing.status, 404)
  assert.equal(missing.message, 'Recipient agent was not found in this run.')
})

test('canMessageAgent allows the star edges and guards the primary parent', () => {
  assert.deepEqual(canMessageAgent({ kind: 'progress', sender: worker, recipient: parent }), { ok: true })
  assert.deepEqual(canMessageAgent({ kind: 'assign', sender: parent, recipient: worker }), { ok: true })
  assert.deepEqual(canMessageAgent({ kind: 'verdict', sender: reviewer, recipient: parent }), { ok: true })
  assert.equal(canMessageAgent({ kind: 'handoff', sender: parent, recipient: reviewer }).ok, true)
  // A worker addressing a stray parent that is not the run's primary parent fails closed.
  const stray = { ...parent, id: 'agt_stray' }
  assert.equal(
    canMessageAgent({ kind: 'progress', sender: worker, recipient: stray, parentAgentId: parent.id }).status,
    403
  )
  assert.equal(
    canMessageAgent({ kind: 'progress', sender: worker, recipient: parent, parentAgentId: parent.id }).ok,
    true
  )
})

const budgetState = {
  budget: { maxTokens: 100, maxCalls: 5, maxMs: 1000 },
  usage: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, durationMs: 20 },
  elapsedMs: 100,
  remaining: { tokens: 85, calls: 4, ms: 900 },
  exhausted: false
}
const exhaustedState = {
  ...budgetState,
  remaining: { tokens: 0, calls: 4, ms: 900 },
  exhausted: true
}
const model = { id: 'test-model', label: 'Test Model', provider: 'provider-a' }
const deniedQuota = { ok: false, retryAfter: 30, budget: { remaining: 0 } }

test('needsQuotaCheck mirrors the gate order before the modelBudget port call', () => {
  assert.equal(needsQuotaCheck({ budgetState, model }), true)
  assert.equal(needsQuotaCheck({ budgetState: exhaustedState, model }), false)
  assert.equal(needsQuotaCheck({ budgetState, model: null }), false)
  assert.equal(needsQuotaCheck({ budgetState, model, preReserved: true }), false)
  assert.equal(needsQuotaCheck({ budgetState, model, hasBudgetCheck: false }), false)
})

test('evaluateDispatchGate lets the run budget win over every later gate', () => {
  const decision = evaluateDispatchGate({
    budgetState: exhaustedState,
    model,
    quota: deniedQuota,
    providerAssignments: 9,
    providerLimit: 1
  })
  assert.equal(decision.allowed, false)
  assert.equal(decision.reason, 'run-budget-exhausted')
  assert.deepEqual(decision.budget, {
    exhausted: true,
    budget: exhaustedState.budget,
    usage: exhaustedState.usage,
    remaining: exhaustedState.remaining
  })
})

test('evaluateDispatchGate allows when the recipient has no model', () => {
  assert.deepEqual(
    evaluateDispatchGate({ budgetState, model: null, providerAssignments: 5, providerLimit: 1 }),
    { allowed: true }
  )
})

test('evaluateDispatchGate blocks on quota before concurrency', () => {
  const decision = evaluateDispatchGate({
    budgetState,
    model,
    quota: deniedQuota,
    providerAssignments: 1,
    providerLimit: 1
  })
  assert.equal(decision.reason, 'provider-quota-exhausted')
  assert.equal(decision.model, model)
  assert.equal(decision.quota, deniedQuota)
})

test('evaluateDispatchGate skips quota when the slot is pre-reserved', () => {
  const decision = evaluateDispatchGate({
    budgetState,
    model,
    quota: deniedQuota,
    preReserved: true,
    providerAssignments: 0,
    providerLimit: 1
  })
  assert.deepEqual(decision, { allowed: true })
})

test('evaluateDispatchGate enforces the per-provider parallel limit', () => {
  const decision = evaluateDispatchGate({
    budgetState,
    model,
    quota: { ok: true },
    providerAssignments: 2,
    providerLimit: 2
  })
  assert.equal(decision.reason, 'provider-parallel-limit')
  assert.equal(decision.provider, 'provider-a')
  assert.equal(decision.activeAssignments, 2)
  assert.equal(decision.parallelLimit, 2)
  assert.deepEqual(
    evaluateDispatchGate({ budgetState, model, quota: { ok: true }, providerAssignments: 1, providerLimit: 2 }),
    { allowed: true }
  )
})

test('agentStateForRunState maps only terminal run states', () => {
  assert.equal(agentStateForRunState('completed'), 'done')
  assert.equal(agentStateForRunState('cancelled'), 'cancelled')
  assert.equal(agentStateForRunState('failed'), 'failed')
  assert.equal(agentStateForRunState('running'), null)
  assert.equal(agentStateForRunState('draft'), null)
})

test('evaluateRunTransition rejects unknown and disallowed states', () => {
  const unknown = evaluateRunTransition({ from: 'draft', to: 'nonsense', at: 1000 })
  assert.equal(unknown.error.status, 400)
  assert.equal(
    unknown.error.body.error,
    'Run state must be one of: draft, planning, dispatching, running, reviewing, completed, failed, cancelled.'
  )
  const disallowed = evaluateRunTransition({ from: 'draft', to: 'running', at: 1000 })
  assert.equal(disallowed.error.status, 409)
  assert.equal(disallowed.error.body.error, 'Cannot transition an agent run from draft to running.')
})

test('evaluateRunTransition stamps a first start on a non-draft move', () => {
  const decision = evaluateRunTransition({
    from: 'draft',
    to: 'planning',
    startedAt: undefined,
    at: 1000
  })
  assert.equal(decision.error, undefined)
  assert.equal(decision.state, 'planning')
  assert.equal(decision.terminal, false)
  assert.equal(decision.agentState, null)
  assert.deepEqual(Object.keys(decision.patch), [
    'state', 'startedAt', 'finishedAt', 'error', 'result', 'updatedAt'
  ])
  assert.equal(decision.patch.startedAt, 1000)
  assert.equal(decision.patch.finishedAt, undefined)
  assert.equal(decision.patch.updatedAt, 1000)
  assert.deepEqual(decision.event, { from: 'draft', to: 'planning', error: null })
})

test('evaluateRunTransition never overwrites an existing start timestamp', () => {
  const decision = evaluateRunTransition({
    from: 'planning',
    to: 'running',
    startedAt: 500,
    at: 1000
  })
  assert.equal(decision.patch.startedAt, undefined)
})

test('evaluateRunTransition defaults the failure reason and carries payloads', () => {
  const plain = evaluateRunTransition({ from: 'running', to: 'failed', at: 1000 })
  assert.equal(plain.patch.error, 'Run failed.')
  assert.equal(plain.agentState, 'failed')
  assert.equal(plain.terminal, true)
  assert.equal(plain.patch.finishedAt, 1000)

  const carried = evaluateRunTransition({
    from: 'running',
    to: 'failed',
    error: 'boom',
    result: { partial: true },
    at: 1000
  })
  assert.equal(carried.patch.error, 'boom')
  assert.deepEqual(carried.patch.result, { partial: true })
  assert.deepEqual(carried.event, { from: 'running', to: 'failed', error: 'boom' })
})

test('evaluateRunTransition maps terminal agent fan-out', () => {
  assert.equal(evaluateRunTransition({ from: 'reviewing', to: 'completed', at: 1000 }).agentState, 'done')
  assert.equal(evaluateRunTransition({ from: 'running', to: 'cancelled', at: 1000 }).agentState, 'cancelled')
  const cancelled = evaluateRunTransition({ from: 'running', to: 'cancelled', at: 1000 })
  assert.equal(cancelled.patch.error, undefined)
  assert.deepEqual(cancelled.event, { from: 'running', to: 'cancelled', error: null })
})

test('evaluateInboxClaim normalizes the request and the lease deadline', () => {
  assert.deepEqual(
    evaluateInboxClaim({ nowMs: 1000 }),
    { limit: 10, leaseMs: 30000, leaseUntil: 31000 }
  )
  assert.deepEqual(
    evaluateInboxClaim({ limit: 5, leaseMs: 1000, nowMs: 1000, maxClaimLimit: 20 }),
    { limit: 5, leaseMs: 1000, leaseUntil: 2000 }
  )
})

test('evaluateInboxClaim rejects out-of-range limits and leases', () => {
  for (const limit of [0, 21, 1.5, 'many']) {
    const denied = evaluateInboxClaim({ limit, nowMs: 1000 })
    assert.equal(denied.error.status, 400)
    assert.equal(denied.error.body.error, 'Inbox limit must be between 1 and 20.')
  }
  for (const leaseMs of [999, 300001, 'soon']) {
    const denied = evaluateInboxClaim({ leaseMs, nowMs: 1000 })
    assert.equal(denied.error.status, 400)
    assert.equal(denied.error.body.error, 'Lease must be between 1000 and 300000 milliseconds.')
  }
})

test('inboxClaimEffects orders the agent patch and the event fan-out', () => {
  const effects = inboxClaimEffects({
    claim: {
      expired: 1,
      requeued: 2,
      messages: [
        { id: 'msg_1', kind: 'assign', fromAgentId: 'agt_p' },
        { id: 'msg_2', kind: 'result', fromAgentId: 'agt_w' }
      ]
    },
    nowMs: 1000,
    leaseUntil: 5000
  })
  assert.deepEqual(effects.agentPatch, { state: 'running', heartbeatAt: 1000, leaseUntil: 5000 })
  assert.deepEqual(effects.events, [
    { type: 'messages_expired', data: { count: 1 } },
    { type: 'messages_requeued', data: { count: 2 } },
    { type: 'message_delivered', data: { messageId: 'msg_1', kind: 'assign', from: 'agt_p' } },
    { type: 'message_delivered', data: { messageId: 'msg_2', kind: 'result', from: 'agt_w' } }
  ])
  const quiet = inboxClaimEffects({ claim: { expired: 0, requeued: 0, messages: [] }, nowMs: 1, leaseUntil: 2 })
  assert.deepEqual(quiet.events, [])
})

test('classifyMessageOutcome advances retryable failures until the dead letter', () => {
  const first = classifyMessageOutcome({ error: 'transient', attempts: 0, maxAttempts: 3 })
  assert.equal(first.outcome, 'fail')
  assert.equal(first.state, 'queued')
  assert.equal(first.attempts, 1)
  assert.equal(first.retry, true)

  const last = classifyMessageOutcome({ error: 'transient', attempts: 2, maxAttempts: 3 })
  assert.equal(last.state, 'dead_letter')
  assert.equal(last.attempts, 3)
  assert.equal(last.retry, false)

  const fatal = classifyMessageOutcome({ error: 'fatal', retryable: false, attempts: 0, maxAttempts: 3 })
  assert.equal(fatal.state, 'failed')
  assert.equal(fatal.retryable, false)
  assert.equal(fatal.retry, false)
})

test('classifyMessageOutcome trims and caps the failure reason', () => {
  const capped = classifyMessageOutcome({ error: `  ${'x'.repeat(2500)}  ` })
  assert.equal(capped.reason.length, 2000)
  assert.equal(classifyMessageOutcome({ error: '   ' }).error.status, 400)
  assert.equal(classifyMessageOutcome({ error: '   ' }).error.body.error, 'A failure reason is required.')
})

test('classifyMessageOutcome accepts only JSON-object completions', () => {
  assert.deepEqual(classifyMessageOutcome({ result: { ok: true } }), { outcome: 'complete', result: { ok: true } })
  assert.deepEqual(classifyMessageOutcome({}), { outcome: 'complete', result: undefined })
  for (const result of [null, ['nope'], 'text']) {
    const denied = classifyMessageOutcome({ result })
    assert.equal(denied.error.status, 400)
    assert.equal(denied.error.body.error, 'Completion result must be a JSON object.')
  }
})

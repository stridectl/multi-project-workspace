import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  authorizeActor,
  authorizeRunActor,
  canMessageAgent,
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

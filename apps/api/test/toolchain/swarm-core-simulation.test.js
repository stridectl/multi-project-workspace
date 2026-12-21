import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTIVE_STATES,
  CONTRACTS,
  RESTING_STATES,
  TERMINAL_STATES,
  WORK_STORES,
  canonicalContentHash,
  deriveIdempotencyKey,
  evaluateInFlight,
  isActive,
  isReconcilable,
  isResting,
  isTerminal,
  normalizeWorkReference
} from '../../src/toolchain/dispatch/core/index.js'

const NOW = Date.parse('2026-12-21T00:00:00.000Z')
const FUTURE = '2026-12-21T01:00:00.000Z'
const PAST = '2026-12-20T23:00:00.000Z'

test('idempotency keys are deterministic and model-independent', () => {
  const base = { workItem: '105', role: 'worker', repository: '/repo' }
  const k1 = deriveIdempotencyKey(base)
  const k2 = deriveIdempotencyKey({ ...base })
  assert.equal(k1, k2)
  assert.match(k1, /^[0-9a-f]{64}$/)
  assert.notEqual(deriveIdempotencyKey({ ...base, attemptScope: 'retry-2' }), k1)
  assert.notEqual(deriveIdempotencyKey({ ...base, role: 'reviewer' }), k1)
  assert.equal(deriveIdempotencyKey({}), null)
})

test('in-flight evaluation follows the documented precedence', () => {
  const key = 'k1'
  const running = { idempotencyKey: key, status: 'running', leaseExpiresAt: FUTURE }
  assert.equal(evaluateInFlight([running], key, NOW).outcome, 'await')
  assert.equal(evaluateInFlight([running], key, NOW).nextEligibleAtMs, Date.parse(FUTURE))

  const succeeded = { idempotencyKey: key, status: 'succeeded' }
  assert.equal(evaluateInFlight([succeeded], key, NOW).outcome, 'completed')
  assert.equal(evaluateInFlight([succeeded], key, NOW, { forceRetry: true }).outcome, 'none')

  const expired = { idempotencyKey: key, status: 'running', leaseExpiresAt: PAST }
  assert.equal(evaluateInFlight([expired], key, NOW).outcome, 'expired_retry')

  const failed = { idempotencyKey: key, status: 'failed', compositeKey: 'repo:105' }
  const failedResult = evaluateInFlight([failed], key, NOW)
  assert.equal(failedResult.outcome, 'failed')
  assert.equal(failedResult.failedCompositeKeys.size, 1)

  assert.equal(evaluateInFlight([], key, NOW).outcome, 'none')
})

test('canonical content hash is order-independent and content-sensitive', () => {
  const a = canonicalContentHash({ b: 2, a: 1, nested: { y: true, x: [1, 2] } })
  const b = canonicalContentHash({ nested: { x: [1, 2], y: true }, a: 1, b: 2 })
  assert.equal(a, b)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.notEqual(canonicalContentHash({ a: 1 }), canonicalContentHash({ a: 2 }))
  // contentHash/updatedAt are deliberately excluded from canonicalization
  assert.equal(canonicalContentHash({ a: 1, updatedAt: 'X' }), canonicalContentHash({ a: 1, updatedAt: 'Y' }))
})

test('CAS state predicates partition the documented state lists', () => {
  for (const state of RESTING_STATES) assert.equal(isResting(state), true, state)
  for (const state of ACTIVE_STATES) assert.equal(isActive(state), true, state)
  for (const state of TERMINAL_STATES) assert.equal(isTerminal(state), true, state)
  assert.equal(isResting('RUNNING'), false)
  assert.equal(isReconcilable('queued'), true)
  assert.equal(isReconcilable('RUNNING'), false)
})

test('work reference normalization is exact and fail-closed', () => {
  const ref = normalizeWorkReference({ kind: 'task', id: '105' })
  assert.deepEqual(ref, {
    schema: CONTRACTS.workReference,
    kind: 'task',
    id: '105',
    sourceStore: WORK_STORES.task,
    projectId: null,
    revision: null
  })
  assert.throws(() => normalizeWorkReference({ kind: 'task', id: '105', sourceStore: WORK_STORES.case }), TypeError)
  assert.throws(() => normalizeWorkReference({ kind: 'nope', id: '1' }), TypeError)
})

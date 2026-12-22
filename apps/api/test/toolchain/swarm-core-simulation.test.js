import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTIVE_STATES,
  CONTRACTS,
  RESTING_STATES,
  TERMINAL_STATES,
  WORK_STORES,
  buildQueueDescriptor,
  buildSegmentSchedule,
  canBootstrapProviderHealth,
  canonicalContentHash,
  classifyReadinessDeferral,
  compositeKeyFor,
  deriveIdempotencyKey,
  eligibleBoardTask,
  evaluate,
  evaluateAuthorizationDecision,
  evaluateInFlight,
  evaluateProgressiveLoop,
  evaluateSwarmReadiness,
  filterActiveSupervisorSessions,
  FAILURE_CLASS_REMEDIATION,
  isActive,
  isReconcilable,
  isResting,
  isTerminal,
  normalizeModelIdentity,
  normalizePriority,
  normalizeCompositeKey,
  normalizeReference,
  normalizeWorkReference,
  parseAgyUsage,
  PERFORMANCE_PRIOR_SCORE,
  PROGRESSIVE_LOOP_SCHEMA,
  ROUND_DURATION_MS,
  SEGMENT_COUNT,
  scorePoolPerformance,
  sessionIdOfCompositeKey,
  validateProjectSlug,
  DEFAULT_IMPROVE_THRESHOLDS,
  allowedAgentEdge,
  canonicalJson,
  describeFallback,
  fallbackAllowed,
  fallbackCandidates,
  isFallbackEligible,
  isValidAgentName,
  parseFallbackChain,
  redactSecrets,
  createAdaptiveCpuLimit,
  createModelMetrics,
  normalizeIntent,
  resolveScript,
  scoreScriptIntent,
  validateScriptInput,
  classifyOutcome,
  pinnedQuotaPoolOf,
  rankTasks,
  scoreTask,
  selectParallelBatch,
  evaluatePoolPacing,
  rankPoolsByPacing,
  evaluateFiveHourCap,
  WINDOW_DURATION_MS,
  CAPABILITY_MANIFEST_OWNER,
  AGY_POOL_DEFAULT_MODELS,
  AGY_QUOTA_POOLS,
  EXTERNAL_MODEL_DEFINITIONS,
  GEMINI_API_FREE_TIER_MODELS,
  LOCAL_MODEL_DEFINITIONS,
  OPENCODE_PROVIDERS,
  SERVERLESS_MODEL_DEFINITION,
  BILLING_RANK,
  billingRank,
  compareRosterCandidates,
  modelProviderKey,
  quotaScopeForModel,
  estimateGeminiPaidCostMicros,
  resolveQuotaProfiles,
  snapshotEnv,
  CAPABILITY_MANIFEST_SCHEMA,
  CLI_COMMAND_SPECS,
  CLI_VERIFIED_AT,
  buildCapabilityManifest,
  buildCliCommand,
  isCliBinaryAvailableCore,
  resolveCliBinaryCore,
  assertSwarmAgentAuthorization,
  createSwarmModelAuthorization,
  buildWorkerHandoffPrefix,
  computeCacheFingerprint,
  detectCacheDrift,
  formatCompactHandoffPrefix,
  getLatestSessionHandoff,
  DEFAULT_COMPACT_THRESHOLDS,
  applyCompactPrefix,
  compactTurns,
  contextBudget,
  isCanonicalEnvelope,
  parseJsonl,
  verifyCompactionIntegrity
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

const AUTHORITY = {
  operator: { id: 'operator-1' },
  delegations: [
    { subjectId: 'worker', actionClass: 'mutate', resourceScope: 'server/', expiresAt: '2026-12-22T00:00:00.000Z' },
    { subjectId: 'expired', actionClass: 'admin', resourceScope: '*', expiresAt: '2026-12-20T00:00:00.000Z' },
    { subjectId: 'reader', actionClass: 'read', resourceScope: '*', expiresAt: null }
  ]
}
const verdict = (overrides) => evaluateAuthorizationDecision({ authority: AUTHORITY, nowMs: NOW, ...overrides })

test('authorization: operator is root of trust', () => {
  assert.equal(verdict({ subjectId: 'operator-1', actionClass: 'admin' }).reason, 'operator_identity')
})

test('authorization: subject is required', () => {
  assert.equal(verdict({ subjectId: '' }).reason, 'subject_required')
})

test('authorization: action class ranking and scope', () => {
  assert.equal(verdict({ subjectId: 'worker', actionClass: 'read', resource: 'server/x.js' }).authorized, true)
  assert.equal(verdict({ subjectId: 'worker', actionClass: 'admin' }).reason, 'action_class_insufficient:mutate')
  assert.equal(verdict({ subjectId: 'worker', actionClass: 'mutate', resource: 'apps/x.js' }).reason, 'resource_scope_mismatch')
  assert.equal(verdict({ subjectId: 'worker', actionClass: 'warp' }).reason, 'invalid_action_class:warp')
})

test('authorization: expiry is mechanical', () => {
  assert.equal(verdict({ subjectId: 'expired', actionClass: 'read' }).reason, 'delegation_expired')
  assert.equal(verdict({ subjectId: 'reader', actionClass: 'read' }).authorized, true)
})

test('authorization: unknown subject has no delegation', () => {
  assert.equal(verdict({ subjectId: 'ghost' }).reason, 'no_delegation')
})

test('authorization: supervisor sessions split at now', () => {
  const result = filterActiveSupervisorSessions([
    { expiresAt: '2026-12-21T01:00:00.000Z' },
    { expiresAt: '2026-12-20T00:00:00.000Z' }
  ], NOW)
  assert.equal(result.active.length, 1)
  assert.equal(result.expiredCount, 1)
})

const BOARD_TASK = {
  id: 7,
  title: 'Fix the thing',
  description: 'desc',
  objectives: 'obj',
  status: 'todo',
  priority: 'high',
  project: 'curl-ai-bridge',
  task_type: 'bug',
  governed: false,
  acceptance_criteria: 'a\n b ',
  requirements: 'r1',
  decisions: 'd1',
  important_context: 'ctx',
  work_completed: '',
  next_move: 'do it',
  relevant_files: 'f1\nf2',
  updated_at: '2026-12-20T00:00:00.000Z'
}

test('board→queue: descriptor is exact and deterministic', () => {
  const options = { repository: '/repo', project: 'curl-ai-bridge', nowIso: '2026-12-21T00:00:00.000Z' }
  const d = buildQueueDescriptor(BOARD_TASK, options)
  assert.equal(d.taskId, 'board-7')
  assert.equal(d.state, 'queued')
  assert.equal(d.priority, 'P1')
  assert.equal(d.source, 'workspace_board_sync')
  assert.equal(d.summary, 'Fix the thing')
  assert.equal(d.objective, 'obj')
  assert.equal(d.reason, 'do it')
  assert.equal(d.repository, '/repo')
  assert.equal(d.project, 'curl-ai-bridge')
  assert.equal(d.governanceOnly, false)
  assert.equal(d.executionAuthorized, undefined)
  assert.equal(d.evidence.capturedAt, '2026-12-21T00:00:00.000Z')
  assert.equal(d.evidence.boardTaskId, 7)
  assert.deepEqual(d.acceptanceCriteria, ['a', 'b'])
  assert.deepEqual(d.constraints, ['r1'])
  assert.deepEqual(d.scope, ['f1', 'f2'])
  assert.equal(d.jobs.length, 3)
  assert.deepEqual(d, buildQueueDescriptor({ ...BOARD_TASK }, options))
})

test('board→queue: governed tasks are non-executable', () => {
  const d = buildQueueDescriptor({ ...BOARD_TASK, governed: true }, { repository: '/repo', project: 'p', nowIso: 'X' })
  assert.equal(d.governanceOnly, true)
  assert.equal(d.executionAuthorized, false)
})

test('board→queue: eligibility matrix', () => {
  assert.deepEqual(eligibleBoardTask({ id: 1, status: 'todo' }), { ok: true })
  assert.equal(eligibleBoardTask({ id: 0, status: 'todo' }).reason, 'board_task_id_invalid')
  assert.equal(eligibleBoardTask({ id: 1, status: 'done' }).reason, 'board_task_not_active')
  assert.equal(eligibleBoardTask({ id: 1, status: 'todo', agent_run_id: 'r' }).reason, 'board_task_already_assigned')
  assert.equal(eligibleBoardTask({ id: 1, status: 'todo', work_active: 'x' }).reason, 'board_task_has_active_work')
  assert.equal(eligibleBoardTask({ id: 1, status: 'todo', work_blocked: 'x' }).reason, 'board_task_blocked')
})

test('board→queue: priority normalization and slug validation', () => {
  assert.equal(normalizePriority('urgent'), 'P0')
  assert.equal(normalizePriority('high'), 'P1')
  assert.equal(normalizePriority('medium'), 'P2')
  assert.equal(normalizePriority('low'), 'P3')
  assert.equal(normalizePriority('P3'), 'P3')
  assert.equal(normalizePriority(''), 'P2')
  assert.deepEqual(validateProjectSlug('curl-ai-bridge'), { ok: true })
  for (const bad of ['..', '.', 'a/b', '', null]) assert.equal(validateProjectSlug(bad).ok, false)
})

test('readiness: model identity normalization', () => {
  assert.equal(normalizeModelIdentity('Gemini 4 Neon (Low)'), 'gemini-4-neon-low')
  assert.equal(normalizeModelIdentity('opencode/Gemini 4 Neon (Low)'), 'opencode/gemini-4-neon-low')
  assert.equal(normalizeModelIdentity('  a__b  c '), 'a-b-c')
  assert.equal(normalizeModelIdentity(42), '')
  assert.equal(normalizeModelIdentity('  '), '')
})

test('readiness: deferral classification', () => {
  const base = { dispatchEligible: false, verdict: 'BLOCKED', target: { quotaPool: 'p1' } }
  assert.equal(classifyReadinessDeferral({ ...base, verdict: 'PASS' }).deferrable, false)
  assert.equal(classifyReadinessDeferral({ ...base, checks: [] }).deferrable, false)

  const deferrable = classifyReadinessDeferral({
    ...base,
    checks: [{ id: 'quota_freshness', state: 'BLOCKED' }],
    evidenceFreshness: { quota: { state: 'missing' } }
  })
  assert.equal(deferrable.deferrable, true)
  assert.equal(deferrable.reason, 'pool_deferred')
  assert.deepEqual(deferrable.causes, ['quota_missing'])
  assert.equal(deferrable.pool, 'p1')

  const hard = classifyReadinessDeferral({
    ...base,
    checks: [{ id: 'quota_freshness', state: 'BLOCKED' }],
    evidenceFreshness: { quota: { exhausted: true } }
  })
  assert.equal(hard.deferrable, false)
  assert.deepEqual(hard.hardChecks, ['quota_freshness'])

  const modelStale = classifyReadinessDeferral({
    ...base,
    checks: [{ id: 'provider_model_health', state: 'BLOCKED' }],
    evidenceFreshness: { providerModel: { model: { state: 'stale' }, provider: { state: 'fresh_healthy' } } }
  })
  assert.equal(modelStale.deferrable, true)
  assert.deepEqual(modelStale.causes, ['model_stale'])
})

test('readiness: agy usage parsing is exact', () => {
  const observedAt = '2026-12-21T00:00:00.000Z'
  const text = [
    'Gemini Models          Weekly Limit Remaining     72%  2026-12-13 14:00 IST',
    'Gemini Models          Five Hour Limit Remaining  93%  2026-12-07 19:55 IST'
  ].join('\n')
  assert.deepEqual(parseAgyUsage(text, 'agy-gemini', observedAt), {
    weeklyRemainingPct: 72, fiveHourRemainingPct: 93, observedAt, healthy: true
  })
  const zero = text.replace('72%', '0%')
  assert.equal(parseAgyUsage(zero, 'agy-gemini', observedAt).healthy, false)
  assert.equal(parseAgyUsage(text, 'agy-claude-gpt', observedAt), null)
  assert.equal(parseAgyUsage('garbage', 'agy-gemini', observedAt), null)
})

test('readiness: provider bootstrap predicate is exact', () => {
  const base = {
    allowed: true, cli: 'agy', sessionMode: 'select_or_create',
    auth: { state: 'authenticated' }, quota: { state: 'healthy' },
    modelState: 'missing', providerState: 'missing'
  }
  assert.equal(canBootstrapProviderHealth(base), true)
  assert.equal(canBootstrapProviderHealth({ ...base, allowed: false }), false)
  assert.equal(canBootstrapProviderHealth({ ...base, quota: { state: 'stale' } }), false)
  assert.equal(canBootstrapProviderHealth({ ...base, providerState: 'healthy' }), false)
})

test('readiness: verdict replay with a fixed clock', () => {
  const at = Date.parse('2026-12-21T00:00:00.000Z')
  const passing = {
    cliAvailable: true,
    sessionMode: 'select_or_create',
    modelFallbackPolicy: { state: 'strict' },
    auth: { state: 'authenticated' },
    provider: { state: 'healthy' },
    quota: { state: 'healthy' },
    authority: { state: 'valid' },
    workspace: { state: 'valid' },
    killSwitchArmed: false
  }
  const report = evaluateSwarmReadiness(passing, at)
  assert.equal(report.verdict, 'PASS')
  assert.equal(report.dispatchEligible, true)
  assert.equal(report.blockedCount, 0)
  assert.equal(report.evaluatedAt, '2026-12-21T00:00:00.000Z')
  assert.equal(report.checks.length, 10)

  const blocked = evaluateSwarmReadiness({ ...passing, killSwitchArmed: true }, at)
  assert.equal(blocked.verdict, 'BLOCKED')
  assert.equal(blocked.dispatchEligible, false)
  assert.equal(blocked.checks.find((c) => c.id === 'kill_switch').state, 'BLOCKED')
})

const SEG_NOW = Date.parse('2026-12-21T00:00:00.000Z')
const SEG_START = '2026-12-21T00:00:00.000Z'

test('segment scheduler: empty-event scoring is the neutral prior', () => {
  const perf = scorePoolPerformance('p1', [], { nowMs: SEG_NOW })
  assert.ok(Math.abs(perf.score - 0.5) < 1e-9, String(perf.score))
  assert.equal(perf.scorePct, 50)
  assert.equal(perf.confidence, 0)
  for (const window of Object.values(perf.windows)) {
    assert.equal(window.samples, 0)
    assert.equal(window.score, PERFORMANCE_PRIOR_SCORE)
  }
})

test('segment scheduler: perfect events score deterministically', () => {
  const events = [1, 2].map(() => ({ quotaPool: 'p1', status: 'ok', activeMs: 0, atMs: SEG_NOW }))
  const perf = scorePoolPerformance('p1', events, { nowMs: SEG_NOW })
  assert.ok(Math.abs(perf.score - 0.75) < 1e-9, String(perf.score))
  assert.equal(perf.scorePct, 75)
  assert.equal(perf.confidence, 0.5)
  assert.equal(perf.windows.fiveHour.successRate, 1)
})

test('segment scheduler: pools ranked and rotated across rounds', () => {
  const base = {
    pools: [{ pool: 'p1' }, { pool: 'p2' }],
    nowMs: SEG_NOW,
    roundStartAt: SEG_START
  }
  const round1 = buildSegmentSchedule({ ...base, roundNumber: 1 })
  assert.equal(round1.segments.length, SEGMENT_COUNT)
  assert.equal(round1.eligiblePoolCount, 2)
  assert.deepEqual(round1.segments.flatMap((s) => s.pools.map((p) => p.pool)).sort(), ['p1', 'p2'])
  assert.equal(round1.segments[0].pools[0].pool, 'p1')
  assert.equal(round1.segments[2].pools[0].pool, 'p2')
  assert.equal(round1.reserve.endAt, new Date(SEG_NOW + ROUND_DURATION_MS).toISOString())

  const round2 = buildSegmentSchedule({ ...base, roundNumber: 2 })
  assert.equal(round2.segments[1].pools[0].pool, 'p2')
  assert.equal(round2.segments[3].pools[0].pool, 'p1')
})

test('segment scheduler: unavailable pools are reported, never scheduled', () => {
  const schedule = buildSegmentSchedule({
    pools: [{ pool: 'p1', disabled: true }, { pool: 'p2', cooldownUntil: '2026-12-21T01:00:00.000Z' }],
    nowMs: SEG_NOW,
    roundStartAt: SEG_START
  })
  assert.equal(schedule.eligiblePoolCount, 0)
  assert.deepEqual(
    schedule.unavailable.map((x) => [x.pool, x.reason]),
    [['p1', 'disabled'], ['p2', 'cooldown_active']]
  )
  assert.equal(schedule.segments.flatMap((s) => s.pools).length, 0)
})

test('adaptive cpu limit: overload decays and recovery climbs with hysteresis', () => {
  let t = 0
  const observe = createAdaptiveCpuLimit({ minLoad: 0.2, maxLoad: 1.0, getTime: () => t })
  assert.equal(observe(2.0), 1.0) // t=0: overload starts
  t = 5000
  assert.equal(observe(2.0), 1.0) // 5s: not yet 10s
  t = 10000
  assert.equal(observe(2.0), 0.9) // 10s: decrease by 0.1
  t = 15000
  assert.equal(observe(2.0), 0.9) // 5s since last decrease
  t = 20000
  assert.equal(observe(2.0), 0.8)
  t = 25000
  assert.equal(observe(0.1), 0.8) // recovery starts (below 0.8 - 0.15)
  t = 40000
  assert.equal(observe(0.1), 0.8) // 15s < 30s
  t = 55000
  assert.equal(observe(0.1), 0.85) // 30s: increase by 0.05
  t = 60000
  assert.equal(observe(0.7), 0.85) // inside the hysteresis band: no change
  t = 61000
  assert.equal(observe(0.7), 0.85) // observation interval gate
  assert.equal(observe(NaN), 0.85) // non-finite loads are ignored
})

test('adaptive cpu limit: constructor validates bounds', () => {
  assert.throws(() => createAdaptiveCpuLimit({ minLoad: -1, maxLoad: 1 }), /non-negative number/)
  assert.throws(() => createAdaptiveCpuLimit({ minLoad: 0.5, maxLoad: 0.2 }), /at least the minimum/)
})

test('model metrics: counters, snapshots, and clock injection', () => {
  let t = 100
  const metrics = createModelMetrics({ now: () => t })
  assert.equal(metrics.snapshot('m1'), undefined)
  metrics.recordStart('m1')
  metrics.recordSuccess('m1', { durationMs: 12 })
  assert.deepEqual(metrics.snapshot('m1'), { requests: 1, failures: 0, lastUsedAt: 100, lastDurationMs: 12 })
  t = 200
  metrics.recordError('m1', new Error('boom'))
  assert.deepEqual(metrics.snapshot('m1'), {
    requests: 1, failures: 1, lastUsedAt: 100, lastDurationMs: 12, lastError: 'boom', lastErrorAt: 200
  })
  t = 300
  metrics.recordSuccess('m1')
  assert.equal(metrics.snapshot('m1').lastError, undefined)
  assert.equal(metrics.snapshot('m1').lastUsedAt, 300)
  const copy = metrics.snapshot('m1')
  copy.requests = 99
  assert.equal(metrics.snapshot('m1').requests, 1)
})

test('agent protocol: edge matrix is star-topology only', () => {
  assert.equal(allowedAgentEdge('assign', 'parent', 'worker'), true)
  assert.equal(allowedAgentEdge('progress', 'worker', 'parent'), true)
  assert.equal(allowedAgentEdge('verdict', 'reviewer', 'parent'), true)
  assert.equal(allowedAgentEdge('handoff', 'parent', 'reviewer'), true)
  assert.equal(allowedAgentEdge('assign', 'worker', 'worker'), false)
  assert.equal(allowedAgentEdge('progress', 'parent', 'worker'), false)
  assert.equal(allowedAgentEdge('unknown', 'parent', 'worker'), false)
})

test('agent protocol: canonical json and secret redaction', () => {
  assert.equal(canonicalJson({ b: 2, a: [1, { d: 4, c: 3 }] }), '{"a":[1,{"c":3,"d":4}],"b":2}')
  assert.equal(canonicalJson(null), 'null')
  assert.deepEqual(
    redactSecrets({ api_key: 'value', nested: { token: 't', ok: 'visible' } }),
    { api_key: '[redacted]', nested: { token: '[redacted]', ok: 'visible' } }
  )
  assert.equal(redactSecrets('Bearer abcdefghijklmnop'), '[redacted]')
  assert.equal(redactSecrets('sk-abcdefghijkl'), '[redacted]')
  assert.deepEqual(redactSecrets(['sk-abcdefghijkl', 42]), ['[redacted]', 42])
})

test('agent protocol: names are bounded', () => {
  assert.equal(isValidAgentName('builder-1'), true)
  assert.equal(isValidAgentName('Builder'), false)
  assert.equal(isValidAgentName('1builder'), false)
  assert.equal(isValidAgentName(''), false)
  assert.equal(isValidAgentName('a'.repeat(51)), false)
  assert.equal(isValidAgentName('a'.repeat(50)), true)
})

test('model fallback: chain parsing and candidates', () => {
  assert.deepEqual(parseFallbackChain(' a > b > a > c '), ['a', 'b', 'c'])
  assert.deepEqual(parseFallbackChain(null), [])
  assert.deepEqual(fallbackCandidates('a>b>c', 'b'), ['c'])
  assert.deepEqual(fallbackCandidates('a>b>c', 'z'), ['a', 'b', 'c'])
  assert.deepEqual(fallbackCandidates(['a', 'b'], 'a'), ['b'])
})

test('model fallback: eligibility and session policy', () => {
  assert.equal(isFallbackEligible(null), false)
  assert.equal(isFallbackEligible({ code: 'gpu_unavailable' }), true)
  for (const status of [429, 503, 504]) assert.equal(isFallbackEligible({ status }), true)
  assert.equal(isFallbackEligible({ status: 500 }), false)
  assert.equal(describeFallback(new Error('x'.repeat(600))).length, 500)
  assert.equal(describeFallback(null), 'unknown error')
  assert.equal(fallbackAllowed({ chain: ['a'] }), true)
  assert.equal(fallbackAllowed({ chain: ['a'], sessionBound: true }), false)
  assert.equal(fallbackAllowed({ chain: ['a'], sessionBound: true, allowSessions: true }), true)
  assert.equal(fallbackAllowed({ chain: [] }), false)
})

const AUTHORITY_REF = {
  ref: 'ref-1', level: 'A2', permissionClass: 'MUTATE', scope: ['case/1'],
  source: 'operator', provenanceClass: 'authenticated', grantedBy: 'op',
  expiresAt: '2026-12-22T00:00:00.000Z'
}
const AUTHORITY_NOW = Date.parse('2026-12-21T00:00:00.000Z')

test('authority policy: reference normalization is canonical', () => {
  assert.deepEqual(normalizeReference(AUTHORITY_REF), AUTHORITY_REF)
  assert.deepEqual(
    normalizeReference({ ref: 'r', level: 'A0', permissionClass: 'READ', scope: ['a'], source: 'policy', provenanceClass: 'system' }),
    { ref: 'r', level: 'A0', permissionClass: 'READ', scope: ['a'], source: 'policy', provenanceClass: 'system', grantedBy: null, expiresAt: null }
  )
  for (const [broken, message] of [
    [null, /authorization_reference_required/],
    [{ ...AUTHORITY_REF, ref: '' }, /authorization_ref_required/],
    [{ ...AUTHORITY_REF, level: 'A9' }, /invalid_level:A9/],
    [{ ...AUTHORITY_REF, permissionClass: 'WRITE' }, /invalid_permission_class:WRITE/],
    [{ ...AUTHORITY_REF, scope: [1] }, /scope_must_be_non_empty_array_of_strings/],
    [{ ...AUTHORITY_REF, source: 'root' }, /invalid_source:root/],
    [{ ...AUTHORITY_REF, provenanceClass: 'root' }, /invalid_provenance:root/]
  ]) {
    assert.throws(() => normalizeReference(broken), message)
  }
})

test('authority policy: evaluation matrix', () => {
  const base = {
    ref: normalizeReference(AUTHORITY_REF),
    requestedLevel: 'A2',
    requestedPermissionClass: 'MUTATE',
    requestedScope: ['case/1'],
    nowMs: AUTHORITY_NOW
  }
  assert.equal(evaluate(base).reason, 'granted')
  assert.equal(evaluate({ ...base, requestedLevel: 'A0', requestedPermissionClass: 'READ' }).reason, 'granted')
  assert.equal(evaluate({ ...base, ref: null }).reason, 'reference_required')
  assert.equal(evaluate({ ...base, requestedLevel: 'A9' }).reason, 'invalid_requested_level')
  assert.equal(evaluate({ ...base, requestedPermissionClass: 'WRITE' }).reason, 'invalid_requested_permission_class')
  assert.equal(evaluate({ ...base, requestedScope: 'x' }).reason, 'requested_scope_invalid')

  const lowLevel = normalizeReference({ ...AUTHORITY_REF, level: 'A0' })
  assert.equal(evaluate({ ...base, ref: lowLevel, requestedLevel: 'A2' }).reason, 'level_too_high')
  const lowClass = normalizeReference({ ...AUTHORITY_REF, permissionClass: 'READ' })
  assert.equal(evaluate({ ...base, ref: lowClass, requestedPermissionClass: 'MUTATE' }).reason, 'permission_too_high')
  assert.equal(evaluate({ ...base, requestedScope: ['case/2'] }).reason, 'scope_not_granted')
  assert.equal(evaluate({ ...base, nowMs: Date.parse('2026-12-23T00:00:00.000Z') }).reason, 'reference_expired')
})

test('composite keys: labeled form and legacy normalization', () => {
  assert.equal(compositeKeyFor('cli-a', 'sess-1'), 'cli=cli-a|session=sess-1')
  assert.equal(compositeKeyFor(null, undefined), 'cli=|session=')

  assert.equal(normalizeCompositeKey('cli-a:sess-1'), 'cli=cli-a|session=sess-1')
  assert.equal(normalizeCompositeKey('cli=cli-a|session=sess-1'), 'cli=cli-a|session=sess-1')
  assert.equal(normalizeCompositeKey('bare-session'), 'bare-session')
  assert.equal(normalizeCompositeKey(''), '')
  assert.equal(normalizeCompositeKey(null), null)

  assert.equal(sessionIdOfCompositeKey('cli-a:sess-1'), 'sess-1')
  assert.equal(sessionIdOfCompositeKey('cli=cli-a|session=sess-1'), 'sess-1')
  assert.equal(sessionIdOfCompositeKey('bare-session'), 'bare-session')
  assert.equal(sessionIdOfCompositeKey(null), null)
})

test('progressive loop: fixes, pruning, and lessons are exact', () => {
  const report = evaluateProgressiveLoop({
    usageAdapters: [
      { kind: 'cli', adapter: 'low', total: 4, ok: 2 },
      { kind: 'cli', adapter: 'idle', total: 0, ok: 0 },
      { kind: 'cli', adapter: 'healthy', total: 3, ok: 3 }
    ],
    telemetryFailureClasses: { rpm_throttled: 2 },
    existingLessons: ['improve:cli:low']
  })
  assert.equal(report.schema, PROGRESSIVE_LOOP_SCHEMA)
  assert.equal(report.evaluatedAt, null)
  assert.equal(report.healthy, false)
  assert.deepEqual(report.adapterFixes.map((f) => [f.kind, f.adapter, f.reason]), [
    ['cli', 'idle', 'no_usage'],
    ['cli', 'low', 'ok_rate_below_0.8'],
    ['relay', 'rpm_throttled', 'telemetry_failure_class:rpm_throttled']
  ])
  assert.equal(report.adapterFixes[2].remediation, FAILURE_CLASS_REMEDIATION.rpm_throttled)
  assert.deepEqual(report.pruneCandidates, ['cli:healthy'])
  assert.deepEqual(report.lessons.map((l) => l.id), ['improve:cli:idle', 'improve:relay:rpm_throttled'])
})

test('progressive loop: historical classes stay separate and never flip healthy', () => {
  const report = evaluateProgressiveLoop({ historicalFailureClasses: { stall_killed: 1 } })
  assert.equal(report.healthy, true)
  assert.deepEqual(report.adapterFixes, [])
  assert.equal(report.historicalFixes[0].historical, true)
  assert.equal(report.historicalFixes[0].reason, 'historical_failure_class:stall_killed')
  assert.equal(report.lessons.length, 0)
})

test('progressive loop: thresholds and lesson cap are honored', () => {
  const adapters = [
    { kind: 'cli', adapter: 'a', total: 2, ok: 1 },
    { kind: 'cli', adapter: 'b', total: 2, ok: 1 }
  ]
  assert.equal(evaluateProgressiveLoop({ usageAdapters: adapters, thresholds: { minOkRate: 0.5 } }).adapterFixes.length, 0)
  const capped = evaluateProgressiveLoop({ usageAdapters: adapters, thresholds: { maxLessonsPerRun: 1 } })
  assert.equal(capped.lessons.length, 1)
  assert.equal(capped.lessons[0].id, 'improve:cli:a')
})

test('agent scripts: intent normalization and scoring', () => {
  assert.equal(normalizeIntent('Fix THE Build!'), 'fix the build')
  assert.equal(normalizeIntent(42), '')
  assert.equal(scoreScriptIntent('deploy server', 'deploy server'), 1)
  assert.equal(scoreScriptIntent('deploy server', 'unrelated words'), 0)
  assert.equal(scoreScriptIntent('', 'deploy'), 0)
  assert.ok(Math.abs(scoreScriptIntent('build project', 'build project now') - (2 / 3 + 0.15)) < 1e-9)
})

test('agent scripts: resolution prefers verified and reports missing input', () => {
  const scripts = [
    { intent: 'deploy server', version: 1, verifiedAt: 123, inputSchema: {} },
    { intent: 'deploy', version: 2, verifiedAt: null, inputSchema: {} }
  ]
  const verified = resolveScript(scripts, { intent: 'deploy server' })
  assert.equal(verified.decision, 'script')
  assert.equal(verified.script.version, 1)
  assert.equal(verified.verified, true)

  const needsInput = resolveScript(
    [{ intent: 'deploy server', version: 1, verifiedAt: 1, inputSchema: { required: ['target'] } }],
    { intent: 'deploy server', input: { target: '  ' } }
  )
  assert.equal(needsInput.decision, 'needs_input')
  assert.deepEqual(needsInput.missingInputs, ['target'])

  const noMatch = resolveScript(scripts, { intent: 'zzz' })
  assert.equal(noMatch.decision, 'model')
  assert.equal(noMatch.threshold, 0.5)

  assert.deepEqual(resolveScript(scripts, { intent: ' ' }), {
    error: { status: 400, body: { error: 'An intent is required.' } }
  })

  const withInput = resolveScript(
    [{ intent: 'run', version: 1, verifiedAt: 1, inputSchema: {} }],
    { intent: 'run', input: { a: 1 } }
  )
  assert.deepEqual(withInput.input, { a: 1 })
  assert.deepEqual(
    resolveScript([{ intent: 'run', version: 1, verifiedAt: 1, inputSchema: {} }], { intent: 'run', input: [1] }).input,
    {}
  )
})

test('agent scripts: registration validation is exact', () => {
  assert.deepEqual(validateScriptInput({ name: 'deploy', intent: ' deploy ', command: ' echo ' }), {
    name: 'deploy', intent: 'deploy', command: 'echo',
    inputSchema: {}, outputSchema: {}, timeoutMs: 60000, costClass: 'free'
  })
  assert.equal(validateScriptInput(null).error, 'Script registration must be a JSON object.')
  assert.match(validateScriptInput({ name: 'Deploy', intent: 'x', command: 'y' }).error, /Script name must start/)
  assert.match(validateScriptInput({ name: 'd', intent: '', command: 'y' }).error, /Script intent must be/)
  assert.match(validateScriptInput({ name: 'd', intent: 'x', command: '' }).error, /Script command must be/)
  assert.match(validateScriptInput({ name: 'd', intent: 'x', command: 'y', input_schema: [] }).error, /input_schema must be a JSON object/)
  assert.match(validateScriptInput({ name: 'd', intent: 'x', command: 'y', timeout_ms: 0 }).error, /Script timeout must be/)
  assert.match(validateScriptInput({ name: 'd', intent: 'x', command: 'y', cost_class: 'gold' }).error, /Script cost class must be/)
})

test('dispatch: outcome classification is exact', () => {
  assert.deepEqual(classifyOutcome({ exitCode: 0 }), { outcome: 'succeeded', upstream: null, localTimeout: false })
  assert.deepEqual(classifyOutcome({ timedOut: true }), { outcome: 'timed_out', upstream: null, localTimeout: true })
  assert.deepEqual(classifyOutcome({ timedOut: true, stderrTail: '429 rate limit' }), {
    outcome: 'timed_out', upstream: { kind: 'rate_limited', reason: 'upstream_rate_limited' }, localTimeout: false
  })
  assert.deepEqual(classifyOutcome({ exitCode: 1, stderrTail: '503 service unavailable' }), {
    outcome: 'failed', upstream: { kind: 'unavailable_503', reason: 'upstream_unavailable_503' }, localTimeout: false
  })
  assert.deepEqual(classifyOutcome({ exitCode: 1, stderrTail: '504 gateway timeout' }), {
    outcome: 'failed', upstream: { kind: 'unavailable', retryAfterMs: 120000, reason: 'upstream_timeout_504' }, localTimeout: false
  })
  assert.equal(classifyOutcome({ signal: 'SIGTERM' }).outcome, 'failed')
})

test('dispatch: task scoring and ranking', () => {
  assert.equal(scoreTask({ priority: 'P0' }), 110)
  assert.equal(scoreTask({}), 50)
  assert.equal(
    scoreTask({ priority: 'urgent', costTier: 'local', blocker: true, unblocksCount: 2, replanCount: 1 }),
    155
  )
  assert.equal(pinnedQuotaPoolOf({ pinned: { quotaPool: ' p ' } }), 'p')
  assert.equal(pinnedQuotaPoolOf({ quotaPool: 'q' }), 'q')
  assert.equal(pinnedQuotaPoolOf({}), null)

  const ranked = rankTasks(
    [{ taskId: 'x', quotaPool: 'p1', priority: 'P2' }, { taskId: 'y', quotaPool: 'p2', priority: 'P2' }],
    { lastUsedByPool: { p1: 10 } }
  )
  assert.deepEqual(ranked.map((t) => t.taskId), ['y', 'x'])
  const lexical = rankTasks([{ taskId: 'b', priority: 'P2' }, { taskId: 'a', priority: 'P2' }])
  assert.deepEqual(lexical.map((t) => t.taskId), ['a', 'b'])
})

test('dispatch: parallel batch respects pools, local CPU, and files', () => {
  const batch = selectParallelBatch([
    { taskId: 't1', priority: 'P0', quotaPool: 'p1', costTier: 'daily' },
    { taskId: 't2', priority: 'P1', quotaPool: 'p1' },
    { taskId: 't3', priority: 'P1', quotaPool: 'p2', readFiles: ['f'] },
    { taskId: 't4', priority: 'P2', quotaPool: 'p3', writeFiles: ['f'] },
    { taskId: 't5', priority: 'P3', quotaPool: 'p4' }
  ], { maxParallel: 2 })
  assert.deepEqual(batch.map((t) => t.taskId), ['t1', 't3'])

  const local = selectParallelBatch(
    [{ taskId: 'l1', costTier: 'local', quotaPool: 'lp1' }, { taskId: 'l2', costTier: 'local', quotaPool: 'lp2' }],
    { maxParallel: 2, maxLocalCpu: 1 }
  )
  assert.deepEqual(local.map((t) => t.taskId), ['l1'])

  const writers = selectParallelBatch([
    { taskId: 't6', priority: 'P0', quotaPool: 'q1', jobs: [{ type: 'build', status: 'pending' }] },
    { taskId: 't7', priority: 'P1', quotaPool: 'q2', jobs: [{ type: 'build', status: 'pending' }] },
    { taskId: 't8', priority: 'P2', quotaPool: 'q3', worktree: 'wt', jobs: [{ type: 'build', status: 'pending' }] }
  ], { maxParallel: 3 })
  assert.deepEqual(writers.map((t) => t.taskId), ['t6', 't8'])
})

test('burn-rate pacing: cooldown, concurrency, exhaustion, availability', () => {
  const now = Date.parse('2026-12-21T00:00:00.000Z')
  assert.deepEqual(evaluatePoolPacing({ quotaPool: 'p', cooldownUntil: '2026-12-21T01:00:00.000Z' }, now), {
    quotaPool: 'p', cadence: 'rate_limit_only', verdict: 'cooldown', admitted: false,
    allowedRatePerHour: null, nextEligibleAt: '2026-12-21T01:00:00.000Z', reason: 'endpoint_cooldown_active'
  })
  assert.equal(evaluatePoolPacing({ activeConcurrency: 2, maxConcurrency: 2 }, now).verdict, 'throttled')
  const exhausted = evaluatePoolPacing({ quotaPool: 'p', remainingPct: 0, resetAt: '2026-12-21T02:00:00.000Z' }, now)
  assert.equal(exhausted.verdict, 'exhausted')
  assert.equal(exhausted.nextEligibleAt, '2026-12-21T02:00:00.000Z')
  assert.equal(evaluatePoolPacing({ remainingPct: 0, resetAt: now - 1 }, now).nextEligibleAt, null)
  assert.equal(evaluatePoolPacing({}, now).verdict, 'rate_limit_only')
  assert.equal(evaluatePoolPacing({ cadence: '5h' }, now).verdict, 'available')
})

test('burn-rate pacing: ranking is availability-first and stable', () => {
  const now = Date.parse('2026-12-21T00:00:00.000Z')
  const ranked = rankPoolsByPacing([
    { quotaPool: 'throttled', activeConcurrency: 2, maxConcurrency: 2 },
    { quotaPool: 'available' },
    { quotaPool: 'cooldown', cooldownUntil: '2026-12-21T01:00:00.000Z' }
  ], now)
  assert.deepEqual(ranked.map((p) => p.quotaPool), ['available', 'throttled', 'cooldown'])
  assert.equal(WINDOW_DURATION_MS['5h'], 18_000_000)
})

test('burn-rate pacing: five-hour cap admission', () => {
  assert.equal(evaluateFiveHourCap({ quotaPool: 'p' }).reason, 'uncapped_in_5h_window')
  assert.deepEqual(evaluateFiveHourCap({ quotaPool: 'p', callsInWindow: 1, caps: { p: 2 } }), {
    quotaPool: 'p', cap: 2, callsInWindow: 1, admitted: true, remainingInWindow: 1, reason: 'within_5h_window_cap'
  })
  const atCap = evaluateFiveHourCap({ quotaPool: 'p', callsInWindow: 2, caps: { p: 2 } })
  assert.equal(atCap.admitted, false)
  assert.equal(atCap.remainingInWindow, 0)
  assert.equal(evaluateFiveHourCap({ quotaPool: 'p', callsInWindow: -5, caps: { p: 2 } }).callsInWindow, 0)
})

test('cli specs and capability manifest are exact', () => {
  assert.equal(CLI_VERIFIED_AT, '2026-11-20')
  assert.equal(Object.isFrozen(CLI_COMMAND_SPECS), true)
  assert.ok(CLI_COMMAND_SPECS.opencode.requiredFlags.includes('--model'))

  const manifest = buildCapabilityManifest()
  assert.equal(manifest.schemaVersion, CAPABILITY_MANIFEST_SCHEMA)
  assert.equal(manifest.owner, CAPABILITY_MANIFEST_OWNER)
  assert.equal(manifest.verifiedAt, CLI_VERIFIED_AT)
  assert.deepEqual(manifest.burnOrder, [
    'localResourceGated', 'dailyOrRollingRateLimited', 'monthlyPool', 'weeklyPools', 'remoteGpuPools'
  ])
  assert.deepEqual(manifest.fiveHourWindowCaps, {})
  assert.deepEqual(manifest.cliArtifactBoundary, { mergeNativeArtifacts: false, allowReadOnlyContextReference: true })
  assert.deepEqual(Object.keys(manifest.clis).sort(), Object.keys(CLI_COMMAND_SPECS).sort())
  for (const [name, entry] of Object.entries(manifest.clis)) {
    assert.equal(entry.bin, CLI_COMMAND_SPECS[name].bin)
    assert.deepEqual(entry.requiredFlags, [...CLI_COMMAND_SPECS[name].requiredFlags])
    assert.equal(entry.headlessSupported, true)
    assert.equal(entry.mergeNativeArtifacts, false)
  }
})

test('session compaction: prefixes, parsing, envelopes', () => {
  assert.equal(applyCompactPrefix('hi', 'compact_prefix'), '/compact hi')
  assert.equal(applyCompactPrefix('  /compact hi', 'compact_prefix'), '  /compact hi')
  assert.equal(applyCompactPrefix('hi', 'rotate_session'), 'hi')
  assert.equal(applyCompactPrefix(null, 'compact_prefix'), '/compact ')
  assert.deepEqual(parseJsonl(' {"a":1}\n\nnot json\n{"b":2} '), [{ a: 1 }, { b: 2 }])
  assert.deepEqual(parseJsonl(null), [])
  assert.equal(isCanonicalEnvelope({ schema: 'state/v1' }), true)
  assert.equal(isCanonicalEnvelope({ schema: 'plain' }), false)
  assert.equal(isCanonicalEnvelope(null), false)
})

test('session compaction: folds prose, preserves envelopes, verifies integrity', () => {
  const now = () => 'T'
  const plain = (n) => ({ prompt: `p${n}`, reply: `r${n}` })
  assert.deepEqual(compactTurns([plain(1), plain(2)], { keepRecent: 4, now }), {
    compacted: false, beforeCount: 2, afterCount: 2, foldedCount: 0,
    turns: [plain(1), plain(2)], preservedEnvelopes: 0
  })

  const envelope = { schema: 'state/v1', payload: { x: 1 } }
  const turns = [plain(1), envelope, plain(2), plain(3), plain(4), plain(5)]
  const result = compactTurns(turns, { keepRecent: 2, now })
  assert.equal(result.compacted, true)
  assert.equal(result.beforeCount, 6)
  assert.equal(result.foldedCount, 3)
  assert.equal(result.preservedEnvelopes, 1)
  assert.equal(result.afterCount, 4)
  assert.equal(result.turns[0].role, 'summary')
  assert.equal(result.turns[0].compactedTurns, 3)
  assert.equal(result.turns[0].compactedAt, 'T')
  assert.deepEqual(result.turns.slice(1, 3), [plain(4), plain(5)])
  assert.deepEqual(result.turns[3], envelope)

  assert.deepEqual(verifyCompactionIntegrity(turns, result.turns), {
    ok: true, envelopesTotal: 1, preservedCount: 1, lost: []
  })
  assert.deepEqual(verifyCompactionIntegrity(turns, result.turns.filter((t) => t !== envelope)), {
    ok: false, envelopesTotal: 1, preservedCount: 0, lost: ['state/v1']
  })
})

const PORTS = {
  env: {},
  resolveBinary: (cli, env) => `bin:${cli}:${env.MARK ?? 'none'}`,
  evaluateCompaction: () => ({ action: 'none' }),
  applyCompactPrefixFn: (prompt) => `/compact ${prompt}`
}

test('swarm authorization: explicit and local constraints are exact', () => {
  const unconstrained = createSwarmModelAuthorization()
  assert.equal(unconstrained.constrained, false)
  assert.equal(unconstrained.allowedModelIds, null)
  assert.equal(unconstrained.allows({ id: 'anything' }), true)
  assert.equal(unconstrained.allows(null), false)

  const models = [
    { id: 'local-1', provider: 'local', callable: true },
    { id: 'remote-1', provider: 'remote', callable: true },
    { id: 'dead', provider: 'local', callable: false }
  ]
  const local = createSwarmModelAuthorization({ models, localOnly: true })
  assert.equal(local.constrained, true)
  assert.deepEqual(local.allowedModelIds, ['local-1'])
  assert.equal(local.allows({ id: 'remote-1', provider: 'remote' }), false)
  assert.throws(() => createSwarmModelAuthorization({ models: [models[1]], localOnly: true }), /no callable approved local models/)

  const explicit = createSwarmModelAuthorization({ models, requestedModels: ['local-1', 'local-1'] })
  assert.deepEqual(explicit.allowedModelIds, ['local-1'])
  assert.equal(explicit.explicit, true)
})

test('swarm authorization: scoped specs and fail-closed inputs', () => {
  const models = [{ id: 'm1', cli: { name: 'c' } }, { id: 'm2', apiModel: 'x' }]
  const scoped = createSwarmModelAuthorization({ models, requestedModels: ['m1@scope'] })
  assert.deepEqual(scoped.allowedModels[0].id, 'm1@scope')
  assert.equal(scoped.allowedModels[0].cli.model, 'scope')
  assert.equal(createSwarmModelAuthorization({ models, requestedModels: ['m2@s'] }).allowedModels[0].apiModel, 's')

  assert.throws(() => createSwarmModelAuthorization({ localOnly: 'yes' }), /must be a boolean/)
  assert.throws(() => createSwarmModelAuthorization({ requestedModels: 'm1' }), /must be an array/)
  assert.throws(() => createSwarmModelAuthorization({ requestedModels: [] }), /Explicit model allowlist is empty/)
  assert.throws(() => createSwarmModelAuthorization({ requestedModels: [' '] }), /empty or invalid entry/)
  assert.throws(() => createSwarmModelAuthorization({ models, requestedModels: ['nope'] }), /Unknown or non-callable/)
  assert.throws(
    () => createSwarmModelAuthorization({ models: [{ id: 'dead', callable: false }], requestedModels: ['dead'] }),
    /Unknown or non-callable/
  )
  assert.throws(
    () => createSwarmModelAuthorization({ models: [{ id: 'r', provider: 'remote' }], requestedModels: ['r'], localOnly: true }),
    /Contradictory model constraints/
  )
})

test('swarm authorization: agent assertions fail closed with an exact message', () => {
  assert.equal(assertSwarmAgentAuthorization([{ model: 'anything' }], { constrained: false }), true)
  const authorization = createSwarmModelAuthorization({ models: [{ id: 'm1', provider: 'local' }], localOnly: true })
  assert.equal(assertSwarmAgentAuthorization([{ role: 'worker', name: 'w', model: 'm1', provider: 'local' }], authorization), true)
  assert.throws(
    () => assertSwarmAgentAuthorization([{ role: 'worker', name: 'w', model: 'other', provider: 'local' }], authorization),
    /Swarm model authorization failed; out-of-allowlist role\(s\): worker:w=other/
  )
  assert.throws(
    () => assertSwarmAgentAuthorization([{ model: 'm1', provider: 'remote' }], authorization),
    /agent:unknown=m1/
  )
})

test('session cache: fingerprint is normalized and sensitive', () => {
  const base = { profile: 'p', enabledPlugins: ['b', 'a', 'a'], model: 'm', systemPrefix: 'sys' }
  const fingerprint = computeCacheFingerprint(base)
  assert.match(fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(fingerprint, computeCacheFingerprint({ ...base, enabledPlugins: ['a', 'b'] }))
  assert.notEqual(fingerprint, computeCacheFingerprint({ ...base, model: 'other' }))
  assert.notEqual(fingerprint, computeCacheFingerprint({ ...base, systemPrefix: 'other' }))
})

test('session cache: drift reasons', () => {
  assert.deepEqual(detectCacheDrift({}), { drifted: false, reasons: [] })
  assert.deepEqual(detectCacheDrift({ previousFingerprint: 'x', currentFingerprint: 'x' }), { drifted: false, reasons: [] })
  assert.deepEqual(
    detectCacheDrift({
      previousFingerprint: 'x', currentFingerprint: 'y',
      previousProfile: 'a', currentProfile: 'b', previousModel: 'm1', currentModel: 'm2'
    }),
    { drifted: true, reasons: ['profile changed (a -> b)', 'model changed (m1 -> m2)'] }
  )
  assert.deepEqual(
    detectCacheDrift({ previousFingerprint: 'x', currentFingerprint: 'y' }),
    { drifted: true, reasons: ['plugin or system prefix fingerprint changed'] }
  )
})

test('session cache: latest handoff reads through the injected db', () => {
  const row = {
    id: 7, conversation_id: 'c', source_agent: 'agy', target_repo: 'r', summary: 's',
    completed_commits_json: '["a"]', next_actions_json: 'bad', blockers_json: null
  }
  const fakeDb = {
    prepare(sql) {
      return {
        get: (arg) => {
          if (sql.includes('sqlite_master')) return { name: 'session_handoffs' }
          if (sql.includes('WHERE target_repo')) return arg === 'r' ? row : undefined
          return row
        }
      }
    }
  }
  assert.deepEqual(getLatestSessionHandoff({ db: fakeDb }), {
    id: 7, conversation_id: 'c', source_agent: 'agy', target_repo: 'r', summary: 's',
    completed_commits: ['a'], next_actions: [], blockers: []
  })
  assert.equal(getLatestSessionHandoff(fakeDb, { targetRepo: 'other' }), null)
  assert.equal(getLatestSessionHandoff(null), null)
  assert.equal(getLatestSessionHandoff({ prepare: () => ({ get: () => undefined }) }), null)
})

test('session cache: handoff prefix is bounded', () => {
  assert.equal(formatCompactHandoffPrefix(null), '')
  const handoff = {
    source_agent: 'worker', target_repo: 'r', summary: ' s ',
    completed_commits: ['c1', 'c2', 'c3', 'c4'], next_actions: ['n1', 'n2'], blockers: ['b1']
  }
  assert.equal(
    formatCompactHandoffPrefix(handoff),
    '[Handoff worker:r]\nSummary: s\nCommits: c1, c2, c3\nNext: n1 | n2\nBlockers: b1'
  )
  const short = formatCompactHandoffPrefix({ ...handoff, summary: 'z'.repeat(500) }, { maxChars: 50 })
  assert.ok(short.length <= 50)
  assert.ok(short.endsWith('…'))
})

test('session cache: worker prefix respects the tight TPM cap', () => {
  const database = {
    prepare(sql) {
      return {
        get: () => sql.includes('sqlite_master')
          ? { name: 'session_handoffs' }
          : { id: 1, summary: 'z'.repeat(500), completed_commits_json: '[]', next_actions_json: '[]', blockers_json: '[]' }
      }
    }
  }
  assert.equal(buildWorkerHandoffPrefix({ injectHandoff: false }), '')
  assert.equal(buildWorkerHandoffPrefix({}), '')
  const tight = buildWorkerHandoffPrefix({ database, model: 'opencode/x' })
  assert.ok(tight.length <= 240)
  const loose = buildWorkerHandoffPrefix({ database, model: 'other' })
  assert.ok(loose.length > 240)
  assert.ok(loose.length <= 600)
})

test('model scope: provider keys and quota scope', () => {
  assert.equal(modelProviderKey(null), '')
  assert.equal(modelProviderKey({ provider: 'agy', scope: 'claude-sonnet' }), 'agy:claude-gpt')
  assert.equal(modelProviderKey({ provider: 'agy', scope: 'gemini-2.5-flash' }), 'agy:gemini')
  assert.equal(modelProviderKey({ provider: 'opencode', scope: 'console-google/gemini' }), 'opencode:console-google')
  assert.equal(modelProviderKey({ provider: 'gemini-api' }), 'gemini-api:gcp-project')
  assert.equal(modelProviderKey({ provider: 'serverless', id: 'm' }), 'serverless:m')
  assert.equal(modelProviderKey({ provider: 'other', scope: 's' }), 'other:s')
  assert.equal(modelProviderKey({ provider: 'other' }), 'other')
  assert.equal(quotaScopeForModel({ cli: { model: ' m ' } }), 'm')
  assert.equal(quotaScopeForModel({ apiModel: 'a' }), 'a')
  assert.equal(quotaScopeForModel({}), undefined)
})

test('model scope: billing rank and roster ordering', () => {
  assert.equal(billingRank({}), 0)
  assert.equal(billingRank({ billingCategory: 'free' }), 0)
  assert.equal(billingRank({ billingCategory: 'subscription' }), 1)
  assert.equal(billingRank({ billingCategory: 'payg' }), 2)
  assert.equal(billingRank({ billingCategory: 'mystery' }), 3)
  assert.equal(BILLING_RANK.get('payg'), 2)

  assert.ok(compareRosterCandidates({ ok: true }, { ok: false }) < 0)
  assert.ok(compareRosterCandidates({ ok: true, billingCategory: 'free' }, { ok: true, billingCategory: 'payg' }) < 0)
  assert.ok(compareRosterCandidates({ ok: true, autoSelect: false, execution: 'single' }, { ok: true }) > 0)
  assert.ok(compareRosterCandidates({ ok: true, headroom: 1 }, { ok: true, headroom: 5 }) > 0)
  assert.ok(compareRosterCandidates({ ok: true, priority: 1 }, { ok: true, priority: 9 }) > 0)
  assert.equal(compareRosterCandidates({ ok: true }, { ok: true }), 0)
})

test('model budget: pure cost estimation and quota profiles', () => {
  assert.equal(estimateGeminiPaidCostMicros(null), 0)
  assert.equal(estimateGeminiPaidCostMicros({ promptTokens: 100, completionTokens: 50 }, '', {}), 200)
  assert.equal(estimateGeminiPaidCostMicros({ promptTokens: 100, completionTokens: 50 }, 'gemini-pro', {}), 800)
  assert.equal(estimateGeminiPaidCostMicros({ costUsd: 0.0001234 }, '', {}), 123)
  assert.equal(
    estimateGeminiPaidCostMicros({ promptTokens: 100, completionTokens: 50 }, '', { GEMINI_API_PAID_INPUT_USD_PER_1M_TOKENS: '1' }),
    250
  )
  assert.equal(estimateGeminiPaidCostMicros({ totalTokens: 10 }, '', {}), 30)

  const liveEnv = { A: '1' }
  const frozen = snapshotEnv(liveEnv)
  assert.notEqual(frozen, liveEnv)
  assert.equal(Object.isFrozen(frozen), true)
  assert.equal(frozen.A, '1')
  liveEnv.A = '2'
  assert.equal(frozen.A, '1')
  assert.deepEqual(snapshotEnv(undefined), {})

  assert.equal(resolveQuotaProfiles({ env: {} }) instanceof Map, true)
  const custom = resolveQuotaProfiles({
    env: { AI_QUOTA_PROFILES: JSON.stringify({ 'my-model': [{ key: 'AI_MAX_REQUESTS_PER_DAY', unit: 'requests', window: 'day', limit: 5 }] }) },
    profiles: { 'other-model': [{ unit: 'requests', window: 'day', limit: 2 }] }
  })
  assert.equal(custom.has('other-model'), true)
  assert.equal(custom.has('my-model'), true)
})

test('model definitions: frozen tables are internally consistent', () => {
  for (const table of [LOCAL_MODEL_DEFINITIONS, EXTERNAL_MODEL_DEFINITIONS]) {
    assert.equal(Object.isFrozen(table), true)
    const ids = table.map((entry) => entry.id)
    assert.equal(new Set(ids).size, ids.length, 'model ids must be unique')
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0))
  }
  assert.ok(LOCAL_MODEL_DEFINITIONS.every((entry) => entry.provider === 'local'))
  assert.equal(SERVERLESS_MODEL_DEFINITION.id, 'serverless')
  assert.equal(SERVERLESS_MODEL_DEFINITION.billingCategory, 'payg')
  assert.deepEqual(OPENCODE_PROVIDERS, [
    'console-google', 'console-groq', 'console-nvidia', 'console-openrouter', 'opencode'
  ])
  assert.deepEqual(AGY_QUOTA_POOLS, ['gemini', 'claude-gpt'])
  assert.equal(AGY_POOL_DEFAULT_MODELS.gemini, 'gemini-4-neon-medium')
  assert.equal(AGY_POOL_DEFAULT_MODELS['claude-gpt'], 'claude-sonnet-5-5-medium')
  assert.ok(GEMINI_API_FREE_TIER_MODELS.includes('gemini-2.5-flash'))
  assert.equal(Object.isFrozen(GEMINI_API_FREE_TIER_MODELS), true)
  const externalIds = EXTERNAL_MODEL_DEFINITIONS.map((entry) => entry.id)
  assert.ok(externalIds.includes('colab-3b') && externalIds.includes('kaggle-3b'))
})

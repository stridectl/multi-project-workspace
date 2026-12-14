import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateSwarmReadiness, collectSwarmReadiness, READINESS_SCHEMA } from '../../../../scripts/swarm-readiness.mjs'
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDispatch } from '../../src/toolchain/dispatch/dispatch-executor.js'
import { createLeaseStore } from '../../src/toolchain/dispatch/lease-store.js'
import { assessAvailability } from '../../src/toolchain/dispatch/provider-availability.js'

const ready = {
  nowMs: Date.parse('2026-12-01T00:00:00Z'),
  cliAvailable: true,
  sessionFound: true,
  sessionMode: 'pinned',
  sessionBinding: { valid: true, detail: 'pin matches registry' },
  auth: { state: 'authenticated', detail: 'native auth confirmed' },
  provider: { state: 'healthy', detail: 'fresh provider observation' },
  quota: { state: 'healthy', detail: 'fresh quota observation' },
  modelFallbackPolicy: { state: 'strict', detail: 'no fallback models configured' },
  authority: { state: 'valid', detail: 'operator verified' },
  workspace: { state: 'valid', detail: 'repository verified' },
  killSwitchArmed: false
}

test('readiness gate passes only when every critical dimension is verified', () => {
  const result = evaluateSwarmReadiness(ready)
  assert.equal(result.schema, READINESS_SCHEMA)
  assert.equal(result.verdict, 'PASS')
  assert.equal(result.dispatchEligible, true)
  assert.equal(result.blockedCount, 0)
})

test('missing CLI authentication blocks dispatch', () => {
  const result = evaluateSwarmReadiness({ ...ready, auth: { state: 'unknown' } })
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(result.dispatchEligible, false)
  assert.ok(result.checks.some(c => c.id === 'authentication' && c.state === 'BLOCKED'))
})

test('stale or unavailable provider health blocks dispatch independently of quota', () => {
  const result = evaluateSwarmReadiness({ ...ready, provider: { state: 'unknown' } })
  assert.equal(result.verdict, 'BLOCKED')
  assert.ok(result.checks.some(c => c.id === 'provider_model_health' && c.state === 'BLOCKED'))
  assert.ok(result.checks.some(c => c.id === 'quota_freshness' && c.state === 'PASS'))
})

test('quota eligibility does not imply provider health', () => {
  const result = evaluateSwarmReadiness({ ...ready, provider: { state: 'unknown' } })
  assert.equal(result.checks.find(c => c.id === 'quota_freshness').state, 'PASS')
  assert.equal(result.checks.find(c => c.id === 'provider_model_health').state, 'BLOCKED')
})

test('missing operator authority, workspace identity, or an armed kill switch blocks dispatch', () => {
  const result = evaluateSwarmReadiness({
    ...ready,
    authority: { state: 'invalid' },
    workspace: { state: 'invalid' },
    killSwitchArmed: true
  })
  assert.equal(result.verdict, 'BLOCKED')
  assert.equal(result.blockedCount, 3)
})

test('mismatched pinned CLI/provider/model/pool blocks dispatch', () => {
  const result = evaluateSwarmReadiness({ ...ready, sessionBinding: { valid: false, detail: 'provider mismatch' } })
  assert.equal(result.verdict, 'BLOCKED')
  assert.ok(result.checks.some(c => c.id === 'session_binding' && c.state === 'BLOCKED'))
})

test('missing explicitly pinned session registration blocks dispatch', () => {
  const result = evaluateSwarmReadiness({ ...ready, sessionFound: false, sessionMode: 'pinned' })
  assert.equal(result.verdict, 'BLOCKED')
  assert.ok(result.checks.some(c => c.id === 'session_registration' && c.state === 'BLOCKED'))
})

test('an unpinned task may select an exact registered session or create a new one', () => {
  const result = evaluateSwarmReadiness({ ...ready, sessionFound: false, sessionMode: 'select_or_create' })
  assert.equal(result.checks.find(c => c.id === 'session_registration').state, 'PASS')
  assert.equal(result.checks.find(c => c.id === 'session_binding').state, 'PASS')
  assert.equal(result.verdict, 'PASS')
})

test('OpenCode headless readiness treats explicit --model dispatch as strict without bypassing auth or health gates', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'readiness-opencode-isolated-'))
  const registryPath = join(tempDir, 'swarm-sessions.json')
  const fakeOpenCode = join(tempDir, 'opencode')
  writeFileSync(fakeOpenCode, '#!/bin/sh\nprintf \"--standalone --session --model\\n\"\n')
  chmodSync(fakeOpenCode, 0o755)
  writeFileSync(registryPath, JSON.stringify({ sessions: [], quotaObservations: [] }))
  const report = collectSwarmReadiness({
    task: { taskId: 'OPENCODE-HEADLESS-EVAL', pinned: {
      cli: 'opencode', provider: 'opencode', model: 'opencode/beam-free', quotaPool: 'opencode-console-opencode'
    } },
    rootDir: process.cwd(),
    // OPENCODE_BIN points at the fake executable above so the cli_runtime check
    // passes without requiring a real opencode installation on CI runners.
    env: { ...process.env, HOME: tempDir, OPENCODE_BIN: fakeOpenCode, SWARM_STATE_DIR: tempDir, DISPATCH_STATE_DIR: join(tempDir, 'dispatch') },
    registryPath,
    stateDir: join(tempDir, 'dispatch'),
    leaseStoreObservations: []
  })
  assert.equal(report.checks.find(c => c.id === 'cli_runtime').state, 'PASS')
  assert.equal(report.checks.find(c => c.id === 'model_fallback_policy').state, 'PASS')
  assert.equal(report.checks.find(c => c.id === 'authentication').state, 'BLOCKED')
  assert.equal(report.checks.find(c => c.id === 'provider_model_health').state, 'BLOCKED')
  assert.equal(report.checks.find(c => c.id === 'quota_freshness').state, 'BLOCKED')
  assert.equal(report.dispatchEligible, false)
  rmSync(tempDir, { recursive: true, force: true })
})

test('configured Hermes fallback models block strict model pinning', () => {
  const result = evaluateSwarmReadiness({ ...ready, modelFallbackPolicy: { state: 'unrestricted', detail: 'fallbacks may change model' } })
  assert.equal(result.verdict, 'BLOCKED')
  assert.ok(result.checks.some(c => c.id === 'model_fallback_policy' && c.state === 'BLOCKED'))
})

test('readiness exact candidate matching requires all four target dimensions', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'swarm-readiness-exact-match-'))
  try {
    const registryPath = join(dir, 'swarm-sessions.json')
    const registry = {
      updatedAt: '2026-12-01T16:00:00.000Z',
      sessions: [
        {
          sessionId: 'partial-match',
          cli: 'hermes',
          provider: 'nous',
          model: 'stepfun/step-3.7-flash:free',
          quotaPool: 'other-pool',
          health: { state: 'healthy', observedAt: '2026-12-01T16:05:00.000Z' }
        },
        {
          sessionId: 'exact-match',
          cli: 'hermes',
          provider: 'nous',
          model: 'stepfun/step-3.7-flash:free',
          quotaPool: 'nous-hermes-free',
          health: { state: 'healthy', observedAt: '2026-12-01T16:05:00.000Z' }
        }
      ],
      quotaObservations: [{
        quotaPool: 'nous-hermes-free',
        observedAt: '2026-12-01T16:05:00.000Z',
        policy: 'independent-free'
      }]
    }
    writeFileSync(registryPath, JSON.stringify(registry))
    const report = collectSwarmReadiness({
      task: { taskId: 'EXACT-MATCH', pinned: {
        cli: 'hermes', provider: 'nous', model: 'stepfun/step-3.7-flash:free', quotaPool: 'nous-hermes-free'
      } },
      rootDir: process.cwd(),
      env: { HOME: dir, SWARM_STATE_DIR: join(dir, 'state') },
      registryPath,
      nowMs: Date.parse('2026-12-01T16:10:00.000Z')
    })
    assert.equal(report.evidenceFreshness.providerModel.candidateCount, 1)
    assert.equal(report.evidenceFreshness.providerModel.sessionId, 'exact-match')
    assert.equal(report.evidenceFreshness.providerModel.state, 'missing')
    assert.equal(report.checks.find(check => check.id === 'provider_model_health').state, 'BLOCKED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readiness report exposes registry, exact provider/model and quota evidence ages without refreshing them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-readiness-freshness-'))
  try {
    const registryPath = join(dir, 'swarm-sessions.json')
    const registry = {
      schemaVersion: 'agy-session-registry/v1.9',
      updatedAt: '2026-11-22T18:58:20.666Z',
      sessions: [{
        name: 'different-hermes-model',
        sessionId: 'old-session',
        cli: 'hermes',
        provider: 'nous-research',
        model: 'meituan/longcat-2.5:free',
        quotaPool: 'nous-hermes-free',
        health: { state: 'healthy', observedAt: '2026-11-22T18:58:00.000Z' }
      }],
      quotaObservations: [{
        quotaPool: 'nous-hermes-free',
        observedAt: '2026-11-20T16:27:25.000Z',
        policy: 'independent-free'
      }]
    }
    writeFileSync(registryPath, JSON.stringify(registry))
    const nowMs = Date.parse('2026-12-01T16:13:50.000Z')
    const report = collectSwarmReadiness({
      task: {
        taskId: 'STALE-EVIDENCE-TEST',
        pinned: {
          cli: 'hermes',
          provider: 'nous',
          model: 'stepfun/step-3.7-flash:free',
          quotaPool: 'nous-hermes-free'
        }
      },
      rootDir: process.cwd(),
      env: { HOME: dir, SWARM_STATE_DIR: join(dir, 'state') },
      registryPath,
      nowMs
    })
    assert.equal(report.evidenceFreshness.registry.updatedAt, registry.updatedAt)
    assert.equal(report.evidenceFreshness.registry.state, 'stale')
    assert.equal(report.evidenceFreshness.providerModel.candidateCount, 0)
    assert.equal(report.evidenceFreshness.providerModel.state, 'missing')
    assert.equal(report.evidenceFreshness.quota.observedAt, '2026-11-20T16:27:25.000Z')
    assert.equal(report.evidenceFreshness.quota.state, 'stale')
    assert.match(report.checks.find(check => check.id === 'quota_freshness').detail, /observedAt=2026-11-20T16:27:25.000Z/)
    assert.deepEqual(JSON.parse(readFileSync(registryPath, 'utf8')), registry)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispatch executor emits model/provider scopes accepted by assessAvailability on success and upstream failure', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z')
  const gate = { evaluateResourceGate: () => ({ verdict: 'admitted', limits: { maxConcurrentProcesses: 1 } }) }
  const telemetry = { freeMemoryMb: 2048, loadAvg1: 0.1, cpuCount: 2, platform: 'linux' }
  const plan = {
    schemaVersion: 'v1.1', idempotencyKey: 'readiness-observation-test', compositeKey: 'test:session-1',
    sessionId: 'session-1', action: 'reuse_session', cli: 'agy', model: 'test-model', provider: 'test-provider', quotaPool: 'test-pool',
    prompt: 'isolated test prompt', cwd: tmpdir(), cliArtifactBoundary: { mergeNativeArtifacts: false }
  }
  const spawnFor = (stderrText, exitCode) => () => ({
    pid: 123,
    stdout: { on: () => {} },
    stderr: { on: (event, callback) => { if (event === 'data' && stderrText) queueMicrotask(() => callback(Buffer.from(stderrText))) } },
    on: (event, callback) => { if (event === 'close') queueMicrotask(() => callback(exitCode, null)) }
  })

  for (const scenario of [
    { name: 'success', stderrText: '', exitCode: 0, expectedKind: 'ok', expectedState: 'available' },
    { name: 'upstream 503', stderrText: 'HTTP 503 Service Unavailable', exitCode: 1, expectedKind: 'unavailable_503', expectedState: 'cooling_down' }
  ]) {
    const stateDir = mkdtempSync(join(tmpdir(), `swarm-dispatch-observation-${scenario.name.replace(/\W/g, '-')}-`))
    try {
      let clockMs = nowMs
      const store = createLeaseStore({ stateDir, now: () => clockMs })
      if (scenario.name === 'success') {
        clockMs = nowMs - 1000
        store.recordObservation({ scope: 'model', target: 'test-model', kind: 'rate_limited', probe: { scope: 'model', target: 'test-model', pool: 'test-pool' } })
        store.recordObservation({ scope: 'provider', target: 'test-provider', kind: 'rate_limited', probe: { scope: 'provider', target: 'test-provider', pool: 'test-pool' } })
        clockMs = nowMs
      }
      const result = await runDispatch({
        plan: { ...plan, idempotencyKey: `readiness-observation-${scenario.name}`, compositeKey: `test:${scenario.name}` },
        mode: 'execute', store, gate, telemetry, now: () => nowMs,
        spawnFn: spawnFor(scenario.stderrText, scenario.exitCode)
      })
      assert.equal(result.outcome, scenario.exitCode === 0 ? 'succeeded' : 'failed')
      const observations = store.readObservations()
      const emitted = observations.filter(observation => observation.observedAt === new Date(nowMs).toISOString())
      assert.deepEqual(emitted.map(({ scope, target, kind }) => ({ scope, target, kind })).sort((a, b) => a.scope.localeCompare(b.scope)), [
        { scope: 'model', target: 'test-model', kind: scenario.expectedKind },
        { scope: 'provider', target: 'test-provider', kind: scenario.expectedKind }
      ])
      const availability = assessAvailability(observations, nowMs)
      assert.equal(availability.entries.get('model:test-model')?.state, scenario.expectedState)
      assert.equal(availability.entries.get('provider:test-provider')?.state, scenario.expectedState)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  }
})

test('readiness consumes fresh exact-target lease-store model and provider observations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-readiness-lease-store-'))
  try {
    const nowMs = Date.parse('2026-12-02T12:00:00.000Z')
    const stateDir = join(dir, 'dispatch-state')
    const store = createLeaseStore({ stateDir, now: () => nowMs })
    store.recordObservation({ scope: 'model', target: 'test-model', kind: 'ok', probe: { scope: 'model', target: 'test-model', pool: 'test-pool' } })
    store.recordObservation({ scope: 'provider', target: 'test-provider', kind: 'ok', probe: { scope: 'provider', target: 'test-provider', pool: 'test-pool' } })

    const report = collectSwarmReadiness({
      task: { taskId: 'LEASE-STORE-HEALTHY', pinned: { cli: 'test-cli', provider: 'test-provider', model: 'test-model', quotaPool: 'test-pool' } },
      rootDir: process.cwd(),
      env: { ...process.env, HOME: dir, SWARM_STATE_DIR: join(dir, 'swarm-state') },
      stateDir,
      nowMs,
      maxAgeMs: 60_000
    })
    assert.equal(report.evidenceFreshness.providerModel.model.state, 'fresh_healthy')
    assert.equal(report.evidenceFreshness.providerModel.provider.state, 'fresh_healthy')
    assert.equal(report.evidenceFreshness.providerModel.state, 'fresh_healthy')
    assert.equal(report.checks.find(check => check.id === 'provider_model_health').state, 'PASS')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readiness does not promote generic session health into provider/model probe evidence', () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z')
  const registry = {
    sessions: [{
      sessionId: 'generic-health-session', cli: 'test-cli', provider: 'test-provider', model: 'test-model', quotaPool: 'test-pool',
      health: { state: 'healthy', observedAt: new Date(nowMs).toISOString() }
    }],
    quotaObservations: []
  }
  const dir = mkdtempSync(join(tmpdir(), 'swarm-readiness-generic-health-'))
  try {
    const registryPath = join(dir, 'registry.json')
    writeFileSync(registryPath, JSON.stringify(registry))
    const report = collectSwarmReadiness({
      task: { taskId: 'GENERIC-SESSION-HEALTH', pinned: { cli: 'test-cli', provider: 'test-provider', model: 'test-model', quotaPool: 'test-pool' } },
      rootDir: process.cwd(),
      env: { ...process.env, SWARM_STATE_DIR: dir },
      registryPath,
      leaseStoreObservations: [],
      nowMs,
      maxAgeMs: 60_000
    })
    assert.equal(report.evidenceFreshness.providerModel.model.state, 'missing')
    assert.equal(report.evidenceFreshness.providerModel.provider.state, 'missing')
    assert.equal(report.checks.find(check => check.id === 'provider_model_health').state, 'BLOCKED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readiness rejects legacy lease-store observations without Rule-2 probe scope and exact pool', () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z')
  const report = collectSwarmReadiness({
    task: { taskId: 'LEGACY-PROBE-EVIDENCE', pinned: { cli: 'test-cli', provider: 'test-provider', model: 'test-model', quotaPool: 'test-pool' } },
    rootDir: process.cwd(),
    env: { ...process.env, SWARM_STATE_DIR: join(tmpdir(), 'legacy-probe-state') },
    leaseStoreObservations: [
      { scope: 'model', target: 'test-model', kind: 'ok', observedAt: new Date(nowMs).toISOString(), pool: 'test-pool' },
      { scope: 'provider', target: 'test-provider', kind: 'ok', observedAt: new Date(nowMs).toISOString() }
    ],
    nowMs,
    maxAgeMs: 60_000
  })
  assert.equal(report.evidenceFreshness.providerModel.model.state, 'missing')
  assert.equal(report.evidenceFreshness.providerModel.provider.state, 'missing')
  assert.match(report.evidenceFreshness.providerModel.model.detail, /rejected: explicit probe scope/)
  assert.equal(report.checks.find(check => check.id === 'provider_model_health').state, 'BLOCKED')
})

test('readiness fails closed for missing, stale, future, unhealthy, and mismatched lease-store evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-readiness-fail-closed-'))
  try {
    const nowMs = Date.parse('2026-12-02T12:00:00.000Z')
    const at = offset => new Date(nowMs + offset).toISOString()
    const pair = ({ modelTarget = 'test-model', providerTarget = 'test-provider', kind = 'ok', observedAt = at(-1000) } = {}) => [
      { scope: 'model', target: modelTarget, kind, observedAt, probeScope: 'model', pool: 'test-pool' },
      { scope: 'provider', target: providerTarget, kind, observedAt, probeScope: 'provider' }
    ]
    const scenarios = [
      { name: 'missing', observations: [], expected: 'missing' },
      { name: 'stale', observations: pair({ observedAt: at(-120_000) }), expected: 'stale' },
      { name: 'future', observations: pair({ observedAt: at(1000) }), expected: 'future_timestamp' },
      { name: 'cooldown/unhealthy', observations: pair({ kind: 'rate_limited' }), expected: 'unhealthy' },
      { name: 'target mismatch', observations: pair({ modelTarget: 'other-model', providerTarget: 'other-provider' }), expected: 'target_mismatch' }
    ]

    for (const scenario of scenarios) {
      const report = collectSwarmReadiness({
        task: { taskId: `FAIL-CLOSED-${scenario.name}`, pinned: { cli: 'test-cli', provider: 'test-provider', model: 'test-model', quotaPool: 'test-pool' } },
        rootDir: process.cwd(),
        env: { ...process.env, HOME: dir, SWARM_STATE_DIR: join(dir, 'swarm-state') },
        leaseStoreObservations: scenario.observations,
        nowMs,
        maxAgeMs: 60_000
      })
      assert.equal(report.evidenceFreshness.providerModel.state, scenario.expected, scenario.name)
      assert.equal(report.checks.find(check => check.id === 'provider_model_health').state, 'BLOCKED', scenario.name)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

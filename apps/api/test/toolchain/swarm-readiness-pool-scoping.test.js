import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectSwarmReadiness,
  classifyReadinessDeferral,
  evaluateSwarmReadiness,
  normalizeModelIdentity
} from '../../../../scripts/swarm-readiness.mjs'
import {
  evaluateOvernightGuard,
  isPoolDeferredTick,
  resolveTaskQuotaPool
} from '../../src/toolchain/dispatch/overnight-supervisor.js'

const NOW = Date.parse('2026-12-21T07:00:00Z')
const FRESH_AT = new Date(NOW - 10 * 60 * 1000).toISOString()
const STALE_AT = new Date(NOW - 6 * 60 * 60 * 1000).toISOString()

function baseReadyChecks(overrides = {}) {
  return {
    nowMs: NOW,
    cliAvailable: true,
    sessionFound: true,
    sessionMode: 'select_or_create',
    sessionBinding: { valid: true, detail: 'ok' },
    auth: { state: 'authenticated', detail: 'ok' },
    provider: { state: 'healthy', detail: 'ok' },
    quota: { state: 'healthy', detail: 'ok' },
    modelFallbackPolicy: { state: 'strict', detail: 'ok' },
    authority: { state: 'valid', detail: 'ok' },
    workspace: { state: 'valid', detail: 'ok' },
    killSwitchArmed: false,
    ...overrides
  }
}

test('unrelated-pool observations do not cause cross-pool target_mismatch', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'readiness-pool-scope-'))
  try {
    const registryPath = join(tempDir, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({
      updatedAt: FRESH_AT,
      sessions: [],
      quotaObservations: []
    }))
    const report = collectSwarmReadiness({
      task: {
        taskId: 'MPW-READINESS-POOL-SCOPING-001',
        pinned: {
          cli: 'agy',
          provider: 'google',
          model: 'gemini-4-neon-low',
          quotaPool: 'agy-gemini'
        }
      },
      rootDir: process.cwd(),
      env: { ...process.env, HOME: tempDir, SWARM_STATE_DIR: tempDir, DISPATCH_STATE_DIR: join(tempDir, 'dispatch') },
      registryPath,
      stateDir: join(tempDir, 'dispatch'),
      nowMs: NOW,
      leaseStoreObservations: [
        { scope: 'model', probeScope: 'model', target: 'opencode/beam-free', pool: 'opencode-opencode', kind: 'ok', observedAt: FRESH_AT },
        { scope: 'model', probeScope: 'model', target: 'nvidia/llama-3', pool: 'nvidia-nim', kind: 'ok', observedAt: FRESH_AT },
        { scope: 'model', probeScope: 'model', target: 'openrouter/auto', pool: 'openrouter', kind: 'ok', observedAt: FRESH_AT },
        { scope: 'provider', probeScope: 'provider', target: 'opencode', pool: 'opencode-opencode', kind: 'ok', observedAt: FRESH_AT }
      ]
    })
    assert.equal(report.evidenceFreshness.providerModel.model.state, 'missing')
    assert.equal(report.evidenceFreshness.providerModel.provider.state, 'missing')
    assert.notEqual(report.evidenceFreshness.providerModel.model.state, 'target_mismatch')
    assert.notEqual(report.evidenceFreshness.providerModel.provider.state, 'target_mismatch')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('same-pool observation with different model still reports target_mismatch', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'readiness-same-pool-'))
  try {
    const registryPath = join(tempDir, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({
      updatedAt: FRESH_AT,
      sessions: [],
      quotaObservations: []
    }))
    const report = collectSwarmReadiness({
      task: {
        taskId: 'MPW-READINESS-SAME-POOL-001',
        pinned: {
          cli: 'agy',
          provider: 'google',
          model: 'gemini-4-neon-low',
          quotaPool: 'agy-gemini'
        }
      },
      rootDir: process.cwd(),
      env: { ...process.env, HOME: tempDir, SWARM_STATE_DIR: tempDir, DISPATCH_STATE_DIR: join(tempDir, 'dispatch') },
      registryPath,
      stateDir: join(tempDir, 'dispatch'),
      nowMs: NOW,
      leaseStoreObservations: [
        { scope: 'model', probeScope: 'model', target: 'gemini-4-neon-high', pool: 'agy-gemini', kind: 'ok', observedAt: FRESH_AT }
      ]
    })
    assert.equal(report.evidenceFreshness.providerModel.model.state, 'target_mismatch')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('normalizeModelIdentity converts session display labels to canonical model IDs', () => {
  assert.equal(normalizeModelIdentity('Gemini 4 Neon (Low)'), 'gemini-4-neon-low')
  assert.equal(normalizeModelIdentity('Gemini 4 Neon (Medium)'), 'gemini-4-neon-medium')
  assert.equal(normalizeModelIdentity('Gemini 4 Neon (High)'), 'gemini-4-neon-high')
  assert.equal(normalizeModelIdentity('  opencode/beam-free  '), 'opencode/beam-free')
  assert.equal(normalizeModelIdentity(''), '')
})

test('display-label session model matches canonical slug observation without mismatch', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'readiness-model-norm-'))
  try {
    const registryPath = join(tempDir, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({
      updatedAt: FRESH_AT,
      sessions: [
        {
          sessionId: 'sess-agy-1',
          cli: 'agy',
          provider: 'google',
          model: 'Gemini 4 Neon (Low)',
          quotaPool: 'agy-gemini'
        }
      ],
      quotaObservations: [
        { quotaPool: 'agy-gemini', observedAt: FRESH_AT, policy: 'normal', exhausted: false }
      ]
    }))
    const report = collectSwarmReadiness({
      task: {
        taskId: 'MPW-READINESS-NORM-001',
        pinned: {
          sessionId: 'sess-agy-1',
          cli: 'agy',
          provider: 'google',
          model: 'gemini-4-neon-low',
          quotaPool: 'agy-gemini'
        }
      },
      rootDir: process.cwd(),
      env: { ...process.env, HOME: tempDir, SWARM_STATE_DIR: tempDir, DISPATCH_STATE_DIR: join(tempDir, 'dispatch') },
      registryPath,
      stateDir: join(tempDir, 'dispatch'),
      nowMs: NOW,
      leaseStoreObservations: [
        { scope: 'model', probeScope: 'model', target: 'gemini-4-neon-low', pool: 'agy-gemini', kind: 'ok', observedAt: FRESH_AT },
        { scope: 'provider', probeScope: 'provider', target: 'google', pool: 'agy-gemini', kind: 'ok', observedAt: FRESH_AT }
      ]
    })
    assert.equal(report.checks.find(c => c.id === 'session_binding').state, 'PASS')
    assert.equal(report.evidenceFreshness.providerModel.model.state, 'fresh_healthy')
    assert.equal(report.evidenceFreshness.providerModel.provider.state, 'fresh_healthy')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('stale quota is classified as pool_deferred and rotates pools without tripping circuit breaker', () => {
  const evaluated = evaluateSwarmReadiness(baseReadyChecks({
    quota: { state: 'unknown', detail: `Quota observation stale: pool=agy-gemini; observedAt=${STALE_AT}` }
  }))
  const report = {
    ...evaluated,
    target: { cli: 'agy', provider: 'google', model: 'gemini-4-neon-low', quotaPool: 'agy-gemini' },
    evidenceFreshness: {
      quota: { quotaPool: 'agy-gemini', state: 'stale', exhausted: false, policy: 'normal' },
      providerModel: { model: { state: 'fresh_healthy' }, provider: { state: 'fresh_healthy' } }
    }
  }
  const deferral = classifyReadinessDeferral(report)
  assert.equal(deferral.deferrable, true)
  assert.equal(deferral.reason, 'pool_deferred')
  assert.equal(deferral.pool, 'agy-gemini')
  assert.deepEqual(deferral.causes, ['quota_stale'])
  assert.equal(isPoolDeferredTick({ tick: 'pool_deferred', reason: 'pool_deferred' }, 6), true)
  assert.equal(isPoolDeferredTick({ tick: 'readiness_blocked', reason: 'readiness_gate_blocked' }, 5), false)

  // Pool rotation excludes deferred pools cleanly.
  const registry = {
    sessions: [
      { quotaPool: 'agy-gemini', status: 'idle' },
      { quotaPool: 'opencode-opencode', status: 'idle' }
    ]
  }
  const next = resolveTaskQuotaPool({ taskId: 'T-1' }, { registry, excludePools: ['local-llama-cpp', 'agy-gemini'] })
  assert.equal(next.ok, true)
  assert.equal(next.selectedPool, 'opencode-opencode')

  // Guard stays open when consecutiveFailures is not incremented by pool_deferred.
  const guard = evaluateOvernightGuard({ startedAtMs: NOW, nowMs: NOW + 1000, ticksCompleted: 2, maxTicks: 10, consecutiveFailures: 0, maxConsecutiveFailures: 3 })
  assert.equal(guard.continue, true)
})

test('genuine hard blockers are never downgraded to pool_deferred', () => {
  const cases = [
    {
      name: 'exhausted quota',
      overrides: { quota: { state: 'exhausted', detail: 'Live AGY quota exhausted' } },
      evidence: { quota: { state: 'restrictive', exhausted: true, policy: 'conserve' } }
    },
    {
      name: 'cooldown',
      overrides: { quota: { state: 'unknown', detail: 'Quota pool in cooldown until tomorrow' } },
      evidence: { quota: { state: 'stale', exhausted: false, policy: 'normal' } }
    },
    {
      name: 'billing limit',
      overrides: { quota: { state: 'unknown', detail: 'billing limit reached' } },
      evidence: { quota: { state: 'missing', exhausted: false, policy: 'normal' } }
    },
    {
      name: 'authentication failure',
      overrides: { auth: { state: 'unknown', detail: 'not logged in' } },
      evidence: { quota: { state: 'fresh_healthy', exhausted: false, policy: 'normal' } }
    },
    {
      name: 'workspace identity mismatch',
      overrides: { workspace: { state: 'invalid', detail: 'Git workspace root mismatch' } },
      evidence: { quota: { state: 'fresh_healthy', exhausted: false, policy: 'normal' } }
    },
    {
      name: 'kill switch armed',
      overrides: { killSwitchArmed: true },
      evidence: { quota: { state: 'fresh_healthy', exhausted: false, policy: 'normal' } }
    }
  ]

  for (const tc of cases) {
    const evaluated = evaluateSwarmReadiness(baseReadyChecks(tc.overrides))
    const deferral = classifyReadinessDeferral({
      ...evaluated,
      target: { quotaPool: 'agy-gemini' },
      evidenceFreshness: {
        ...tc.evidence,
        providerModel: { model: { state: 'fresh_healthy' }, provider: { state: 'fresh_healthy' } }
      }
    })
    assert.equal(deferral.deferrable, false, `Expected ${tc.name} to remain a hard blocker`)
    assert.equal(deferral.reason, 'readiness_gate_blocked', `Expected ${tc.name} to report readiness_gate_blocked`)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLeaseStore } from '../apps/api/src/toolchain/dispatch/lease-store.js'
import {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_REFRESH_THRESHOLD_MS,
  findStaleOpenCodePools,
  refreshOpenCodeObservations
} from '../apps/api/src/toolchain/dispatch/opencode-obs-refresher.js'
import { collectSwarmReadiness } from '../scripts/swarm-readiness.mjs'

function makeFixture({ ageMs, policy = 'independent-free', exhausted = false, seedLeaseObs = true }) {
  const root = mkdtempSync(join(tmpdir(), 'mpw-opencode-obs-refresher-'))
  const stateDir = join(root, 'overnight')
  const quotaLedgerDir = join(root, 'quota')
  const dispatchStateDir = join(root, 'dispatch')
  const sessionsDir = join(root, 'sessions')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(quotaLedgerDir, { recursive: true })
  mkdirSync(dispatchStateDir, { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })

  const nowMs = Date.parse('2026-12-14T12:00:00.000Z')
  const observedAt = new Date(nowMs - ageMs).toISOString()
  const registryPath = join(sessionsDir, 'swarm-sessions.json')
  const registry = {
    schemaVersion: 'agy-session-registry/v1.9',
    updatedAt: observedAt,
    quotaObservations: [
      {
        quotaPool: 'opencode-console-opencode',
        observedAt,
        source: 'seed',
        weeklyRemainingPct: null,
        fiveHourRemainingPct: null,
        policy,
        health: 'healthy',
        stale: ageMs > DEFAULT_MAX_AGE_MS,
        exhausted
      }
    ],
    sessions: [
      {
        sessionId: 'sess-oc-1',
        cli: 'opencode',
        provider: 'opencode',
        model: 'opencode/big-pickle',
        quotaPool: 'opencode-console-opencode',
        lastProbeAt: observedAt,
        lastProbeError: null,
        health: {
          state: 'healthy',
          kind: 'ok',
          observedAt,
          scope: 'model',
          target: 'opencode/big-pickle',
          probeScope: 'model',
          pool: 'opencode-console-opencode'
        }
      }
    ]
  }
  writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8')

  if (seedLeaseObs) {
    const store = createLeaseStore({ stateDir: dispatchStateDir, now: () => nowMs - ageMs })
    store.recordObservation({
      scope: 'model',
      target: 'opencode/big-pickle',
      kind: 'ok',
      probe: { scope: 'model', target: 'opencode/big-pickle', pool: 'opencode-console-opencode' }
    })
    store.recordObservation({
      scope: 'provider',
      target: 'opencode',
      kind: 'ok',
      probe: { scope: 'provider', target: 'opencode', pool: 'opencode-console-opencode' }
    })
  }

  return {
    root,
    stateDir,
    quotaLedgerDir,
    dispatchStateDir,
    registryPath,
    nowMs,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('skips probe when all OpenCode observation surfaces are fresh (<5h)', () => {
  const fx = makeFixture({ ageMs: 2 * 60 * 60 * 1000 })
  try {
    let spawned = 0
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: true,
      now: () => fx.nowMs,
      spawnFn: () => { spawned++; return { status: 0, stdout: 'OK', stderr: '' } },
      checkQuotaAdmission: () => ({ admitted: true })
    })
    assert.equal(res.ok, true)
    assert.equal(res.reason, 'all_fresh')
    assert.equal(res.refreshed.length, 0)
    assert.equal(spawned, 0)
  } finally {
    fx.cleanup()
  }
})

test('dry-run reports stale pools without spawning opencode or mutating disk', () => {
  const fx = makeFixture({ ageMs: DEFAULT_REFRESH_THRESHOLD_MS + 1000 })
  try {
    const beforeRegistry = readFileSync(fx.registryPath, 'utf8')
    let spawned = 0
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: false,
      now: () => fx.nowMs,
      spawnFn: () => { spawned++; return { status: 0, stdout: 'OK', stderr: '' } },
      checkQuotaAdmission: () => ({ admitted: true })
    })
    assert.equal(res.ok, true)
    assert.equal(spawned, 0)
    assert.equal(res.refreshed.length, 1)
    assert.equal(res.refreshed[0].status, 'dry_run_would_refresh')
    assert.equal(readFileSync(fx.registryPath, 'utf8'), beforeRegistry)
  } finally {
    fx.cleanup()
  }
})

test('respects STOP_SWARM kill switch and skips probing', () => {
  const fx = makeFixture({ ageMs: DEFAULT_MAX_AGE_MS + 60_000 })
  try {
    writeFileSync(join(fx.stateDir, 'STOP_SWARM'), 'manual halt\n', 'utf8')
    let spawned = 0
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: true,
      now: () => fx.nowMs,
      spawnFn: () => { spawned++; return { status: 0, stdout: 'OK', stderr: '' } },
      checkQuotaAdmission: () => ({ admitted: true })
    })
    assert.equal(res.skipped, true)
    assert.equal(res.reason, 'kill_switch_armed')
    assert.equal(spawned, 0)
  } finally {
    fx.cleanup()
  }
})

test('respects 5h quota admission gate and skips probing when denied', () => {
  const fx = makeFixture({ ageMs: DEFAULT_MAX_AGE_MS + 60_000 })
  try {
    let spawned = 0
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: true,
      now: () => fx.nowMs,
      spawnFn: () => { spawned++; return { status: 0, stdout: 'OK', stderr: '' } },
      checkQuotaAdmission: () => ({ admitted: false, reason: 'five_hour_cap_reached' })
    })
    assert.equal(res.ok, true)
    assert.equal(res.refreshed.length, 0)
    assert.equal(res.skippedPools.length, 1)
    assert.equal(res.skippedPools[0].status, 'deferred_5h_cap')
    assert.equal(spawned, 0)
  } finally {
    fx.cleanup()
  }
})

test('skips pools with exhausted or conserve quota policy', () => {
  const fx = makeFixture({ ageMs: DEFAULT_MAX_AGE_MS + 60_000, policy: 'conserve', exhausted: true })
  try {
    const registry = JSON.parse(readFileSync(fx.registryPath, 'utf8'))
    const stale = findStaleOpenCodePools({ registry, leaseObservations: [], nowMs: fx.nowMs })
    assert.equal(stale.length, 0)
  } finally {
    fx.cleanup()
  }
})

test('failed probe does not stamp fake ok observations into lease-store or registry', () => {
  const fx = makeFixture({ ageMs: DEFAULT_MAX_AGE_MS + 60_000, seedLeaseObs: false })
  try {
    const beforeRegistry = readFileSync(fx.registryPath, 'utf8')
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: true,
      now: () => fx.nowMs,
      spawnFn: () => ({ status: 1, stdout: '', stderr: 'auth error' }),
      checkQuotaAdmission: () => ({ admitted: true })
    })
    assert.equal(res.ok, true)
    assert.equal(res.refreshed.length, 0)
    assert.equal(res.skippedPools.length, 1)
    assert.equal(res.skippedPools[0].status, 'probe_failed')
    const store = createLeaseStore({ stateDir: fx.dispatchStateDir, now: () => fx.nowMs })
    assert.equal(store.readObservations().length, 0)
    assert.equal(readFileSync(fx.registryPath, 'utf8'), beforeRegistry)
  } finally {
    fx.cleanup()
  }
})

test('successful probe atomically updates lease-store obs, session health, and quotaObservations to unblock readiness', () => {
  const fx = makeFixture({ ageMs: DEFAULT_MAX_AGE_MS + 60_000 })
  try {
    const calls = []
    const res = refreshOpenCodeObservations({
      stateDir: fx.stateDir,
      registryPath: fx.registryPath,
      quotaLedgerDir: fx.quotaLedgerDir,
      dispatchStateDir: fx.dispatchStateDir,
      execute: true,
      now: () => fx.nowMs,
      spawnFn: (cmd, args) => {
        calls.push([cmd, args])
        return { status: 0, stdout: 'OK\n', stderr: '' }
      },
      checkQuotaAdmission: () => ({ admitted: true })
    })
    assert.equal(res.ok, true)
    assert.equal(res.reason, 'refreshed')
    assert.equal(res.refreshed.length, 1)
    assert.deepEqual(calls, [
      ['opencode', ['run', '--standalone', '--agent', 'plan', '--model', 'opencode/big-pickle', 'Reply OK']]
    ])

    const expectedIso = new Date(fx.nowMs).toISOString()

    // 1. Lease-store observations updated for both model and provider scopes.
    const store = createLeaseStore({ stateDir: fx.dispatchStateDir, now: () => fx.nowMs })
    const obs = store.readObservations()
    assert.ok(obs.some((o) => o.scope === 'model' && o.target === 'opencode/big-pickle' && o.kind === 'ok' && o.observedAt === expectedIso))
    assert.ok(obs.some((o) => o.scope === 'provider' && o.target === 'opencode' && o.kind === 'ok' && o.observedAt === expectedIso))

    // 2. Session registry session health + quotaObservations updated.
    const updatedRegistry = JSON.parse(readFileSync(fx.registryPath, 'utf8'))
    assert.equal(updatedRegistry.updatedAt, expectedIso)
    assert.equal(updatedRegistry.sessions[0].lastProbeAt, expectedIso)
    assert.equal(updatedRegistry.sessions[0].health.observedAt, expectedIso)
    assert.equal(updatedRegistry.sessions[0].health.state, 'healthy')
    assert.equal(updatedRegistry.quotaObservations[0].observedAt, expectedIso)
    assert.equal(updatedRegistry.quotaObservations[0].stale, false)

    // 3. Readiness evidenceFreshness now reports fresh_healthy for model, provider, and quota.
    const readiness = collectSwarmReadiness({
      task: {
        pinned: {
          cli: 'opencode',
          provider: 'opencode',
          model: 'opencode/big-pickle',
          quotaPool: 'opencode-console-opencode'
        }
      },
      registryPath: fx.registryPath,
      stateDir: fx.dispatchStateDir,
      nowMs: fx.nowMs
    })
    assert.equal(readiness.evidenceFreshness.providerModel.state, 'fresh_healthy')
    assert.equal(readiness.evidenceFreshness.quota.state, 'fresh_healthy')
  } finally {
    fx.cleanup()
  }
})

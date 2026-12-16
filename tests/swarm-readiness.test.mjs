#!/usr/bin/env node
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { strictEqual, ok } from 'node:assert'
import { describe, test } from 'node:test'
import { homedir } from 'node:os'
import { evaluateSwarmReadiness, collectSwarmReadiness, canBootstrapProviderHealth, parseAgyUsage, DEFAULT_POOL_USAGE_MAX_AGE_MS, POOL_USAGE_POLICY_VERSION } from '../scripts/swarm-readiness.mjs'

const TMP_DIR = '/tmp/swarm-readiness-test-' + Date.now()

describe('evaluateSwarmReadiness', () => {
  test('returns PASS when all checks are green', () => {
    const input = {
      cliAvailable: true,
      sessionMode: 'select_or_create',
      sessionFound: true,
      sessionBinding: { valid: true, detail: 'Pinned CLI/provider/model/quota pool match the registered session' },
      modelFallbackPolicy: { state: 'strict', detail: 'OpenCode headcode pins one explicit --model' },
      auth: { state: 'authenticated', detail: 'auth ok' },
      provider: { state: 'healthy', detail: 'provider healthy' },
      quota: { state: 'healthy', detail: 'quota healthy' },
      authority: { state: 'valid', detail: 'authority valid' },
      workspace: { state: 'valid', detail: 'workspace valid' },
      killSwitchArmed: false
    }
    const result = evaluateSwarmReadiness(input)
    strictEqual(result.verdict, 'PASS')
    strictEqual(result.dispatchEligible, true)
    strictEqual(result.blockedCount, 0)
  })

  test('returns BLOCKED when CLI unavailable', () => {
    const input = {
      cliAvailable: false,
      sessionMode: 'select_or_create',
      sessionFound: true,
      sessionBinding: { valid: true, detail: 'Pinned CLI/provider/model/quota pool match the registered session' },
      modelFallbackPolicy: { state: 'strict' },
      auth: { state: 'unknown', detail: 'Auth unverified' },
      provider: { state: 'unknown', detail: 'provider unverified' },
      quota: { state: 'unknown', detail: 'quota unverified' },
      authority: { state: 'invalid', detail: 'authority denied' },
      workspace: { state: 'invalid', detail: 'workspace invalid' },
      killSwitchArmed: false
    }
    const result = evaluateSwarmReadiness(input)
    strictEqual(result.verdict, 'BLOCKED')
    strictEqual(result.dispatchEligible, false)
    ok(result.blockedCount > 0)
  })

  test('returns BLOCKED when kill switch is armed', () => {
    const input = {
      cliAvailable: true,
      sessionMode: 'select_or_create',
      sessionFound: true,
      sessionBinding: { valid: true, detail: 'Pinned CLI/provider/model/quota pool match the registered session' },
      modelFallbackPolicy: { state: 'strict' },
      auth: { state: 'authenticated', detail: 'auth ok' },
      provider: { state: 'healthy', detail: 'provider healthy' },
      quota: { state: 'healthy', detail: 'quota healthy' },
      authority: { state: 'valid', detail: 'authority valid' },
      workspace: { state: 'valid', detail: 'workspace valid' },
      killSwitchArmed: true
    }
    const result = evaluateSwarmReadiness(input)
    strictEqual(result.verdict, 'BLOCKED')
    strictEqual(result.dispatchEligible, false)
    strictEqual(result.blockedCount, 1)
    const killCheck = result.checks.find(c => c.id === 'kill_switch')
    ok(killCheck)
    strictEqual(killCheck.state, 'BLOCKED')
    strictEqual(killCheck.detail, 'STOP_SWARM is present')
  })

  test('allows an explicit provider bootstrap only after AGY auth and live quota pass', () => {
    const result = evaluateSwarmReadiness({
      cliAvailable: true,
      sessionMode: 'select_or_create',
      modelFallbackPolicy: { state: 'strict' },
      auth: { state: 'authenticated' },
      provider: { state: 'bootstrap', detail: 'first bounded plan establishes health' },
      quota: { state: 'healthy' },
      allowProviderBootstrap: true,
      authority: { state: 'valid' },
      workspace: { state: 'valid' },
      killSwitchArmed: false
    })
    strictEqual(result.checks.find(check => check.id === 'provider_model_health').state, 'PASS')
    strictEqual(result.dispatchEligible, true)
  })
})

describe('AGY readiness bootstrap', () => {
  test('parses both live quota windows for the requested AGY pool', () => {
    const usage = [
      'Gemini Models Weekly Limit Remaining 6% 2026-12-13 14:00 IST',
      'Gemini Models Five Hour Limit Remaining 100% 2026-12-10 02:00 IST',
      'Claude and GPT models Weekly Limit Remaining 38% 2026-12-13 14:00 IST',
      'Claude and GPT models Five Hour Limit Remaining 98% 2026-12-10 02:00 IST'
    ].join('\n')
    const result = parseAgyUsage(usage, 'agy-claude-gpt', '2026-12-09T16:00:00.000Z')
    strictEqual(result.weeklyRemainingPct, 38)
    strictEqual(result.fiveHourRemainingPct, 98)
    strictEqual(result.healthy, true)
    strictEqual(parseAgyUsage(usage, 'agy-gemini').weeklyRemainingPct, 6)
  })

  test('bootstrap is limited to unpinned AGY work with healthy auth and quota and no prior observations', () => {
    const base = {
      allowed: true,
      cli: 'agy',
      sessionMode: 'select_or_create',
      auth: { state: 'authenticated' },
      quota: { state: 'healthy' },
      modelState: 'missing',
      providerState: 'missing'
    }
    strictEqual(canBootstrapProviderHealth(base), true)
    strictEqual(canBootstrapProviderHealth({ ...base, sessionMode: 'pinned' }), false)
    strictEqual(canBootstrapProviderHealth({ ...base, quota: { state: 'unknown' } }), false)
    strictEqual(canBootstrapProviderHealth({ ...base, modelState: 'unhealthy' }), false)
  })
})

describe('collectSwarmReadiness', () => {
  test('produces a report with expected shape when given minimal task and env', () => {
    mkdirSync(TMP_DIR, { recursive: true })
    const registryPath = resolve(TMP_DIR, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({ sessions: [], updatedAt: new Date().toISOString() }))

    const env = {
      SWARM_STATE_DIR: TMP_DIR,
      DISPATCH_STATE_DIR: TMP_DIR,
      HOME: homedir()
    }

    const result = collectSwarmReadiness({
      task: { taskId: 'test-1' },
      rootDir: process.cwd(),
      env,
      registryPath,
      stateDir: TMP_DIR,
      leaseStoreObservations: [],
      nowMs: Date.now(),
      maxAgeMs: 6 * 60 * 60 * 1000,
      maxFutureSkewMs: 0
    })

    ok(result !== undefined)
    ok(result.schema === 'swarm.readiness/v1')
    ok(typeof result.evaluatedAt === 'string')
    ok(result.verdict !== undefined)
    ok(result.dispatchEligible !== undefined)
    ok(Array.isArray(result.checks))
    strictEqual(result.taskId, 'test-1')
    strictEqual(result.sessionMode, 'select_or_create')
    ok(Array.isArray(result.modelFallbacks))
    ok(Object.prototype.hasOwnProperty.call(result, 'evidenceFreshness'))
  })

  test('handles task with pinned session and matching registry', () => {
    mkdirSync(TMP_DIR, { recursive: true })
    const sessions = [
      {
        sessionId: 'sess-abc',
        cli: 'opencode',
        provider: 'console-groq',
        model: 'llama3-8b',
        quotaPool: 'default',
        health: { observedAt: new Date(Date.now() - 1000).toISOString(), kind: 'ok' }
      }
    ]
    const registryPath = resolve(TMP_DIR, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({ sessions, updatedAt: new Date().toISOString() }))

    const env = {
      SWARM_STATE_DIR: TMP_DIR,
      DISPATCH_STATE_DIR: TMP_DIR,
      HOME: homedir()
    }

    const result = collectSwarmReadiness({
      task: {
        taskId: 'test-2',
        pinned: { sessionId: 'sess-abc', cli: 'opencode', provider: 'console-groq', model: 'llama3-8b', quotaPool: 'default' }
      },
      rootDir: process.cwd(),
      env,
      registryPath,
      stateDir: TMP_DIR,
      leaseStoreObservations: [],
      nowMs: Date.now(),
      maxAgeMs: 6 * 60 * 60 * 1000,
      maxFutureSkewMs: 0
    })

    strictEqual(result.sessionMode, 'pinned')
    // session_binding check should be PASS because the pinned task matches the registered session
    const bindingCheck = result.checks.find(c => c.id === 'session_binding')
    ok(bindingCheck)
    strictEqual(bindingCheck.state, 'PASS')
    strictEqual(result.target.cli, 'opencode')
    strictEqual(result.target.provider, 'console-groq')
    strictEqual(result.target.model, 'llama3-8b')
    strictEqual(result.target.quotaPool, 'default')
    ok(result.verdict !== undefined)
  })

  test('detects session binding mismatch', () => {
    mkdirSync(TMP_DIR, { recursive: true })
    const sessions = [
      {
        sessionId: 'sess-xyz',
        cli: 'agy',
        provider: 'console-groq',
        model: 'llama3-8b',
        quotaPool: 'default'
      }
    ]
    const registryPath = resolve(TMP_DIR, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({ sessions, updatedAt: new Date().toISOString() }))

    const env = {
      SWARM_STATE_DIR: TMP_DIR,
      DISPATCH_STATE_DIR: TMP_DIR,
      HOME: homedir()
    }

    const result = collectSwarmReadiness({
      task: {
        taskId: 'test-mismatch',
        pinned: { sessionId: 'sess-xyz', cli: 'opencode', provider: 'console-groq', model: 'llama3-8b', quotaPool: 'default' }
      },
      rootDir: process.cwd(),
      env,
      registryPath,
      stateDir: TMP_DIR,
      leaseStoreObservations: [],
      nowMs: Date.now(),
      maxAgeMs: 6 * 60 * 60 * 1000,
      maxFutureSkewMs: 0
    })

    ok(result.checks.find(c => c.id === 'session_binding')?.state === 'BLOCKED')
    const bindingCheck = result.checks.find(c => c.id === 'session_binding')
    ok(bindingCheck)
    ok(bindingCheck.detail.includes('mismatch'))
  })

  test('handles missing registry gracefully', () => {
    mkdirSync(TMP_DIR, { recursive: true })
    const env = {
      SWARM_STATE_DIR: TMP_DIR,
      DISPATCH_STATE_DIR: TMP_DIR,
      HOME: homedir()
    }

    // no registryPath supplied => uses default from env, which points to non-existent file
    const result = collectSwarmReadiness({
      task: { taskId: 'test-no-registry' },
      rootDir: process.cwd(),
      env,
      stateDir: TMP_DIR,
      leaseStoreObservations: [],
      nowMs: Date.now(),
      maxAgeMs: 6 * 60 * 60 * 1000,
      maxFutureSkewMs: 0
    })

    ok(result !== undefined)
    ok(result.verdict !== undefined)
  })

  test('handles stale provider observation', () => {
    mkdirSync(TMP_DIR, { recursive: true })
    const oldAt = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() // 7h ago > maxAgeMs 6h
    const sessions = [
      {
        sessionId: 'sess-stale',
        cli: 'opencode',
        provider: 'console-groq',
        model: 'llama3-8b',
        quotaPool: 'default',
        health: { observedAt: oldAt, kind: 'ok' }
      }
    ]
    const registryPath = resolve(TMP_DIR, 'swarm-sessions.json')
    writeFileSync(registryPath, JSON.stringify({ sessions, updatedAt: new Date().toISOString() }))

    const env = {
      SWARM_STATE_DIR: TMP_DIR,
      DISPATCH_STATE_DIR: TMP_DIR,
      HOME: homedir()
    }

    const result = collectSwarmReadiness({
      task: {
        taskId: 'test-stale',
        pinned: { sessionId: 'sess-stale', cli: 'opencode', provider: 'console-groq', model: 'llama3-8b', quotaPool: 'default' }
      },
      rootDir: process.cwd(),
      env,
      registryPath,
      stateDir: TMP_DIR,
      leaseStoreObservations: [
        { scope: 'model', probeScope: 'model', target: 'llama3-8b', pool: 'default', kind: 'ok', observedAt: oldAt },
        { scope: 'provider', probeScope: 'provider', target: 'console-groq', kind: 'ok', observedAt: oldAt }
      ],
      nowMs: Date.now(),
      maxAgeMs: 6 * 60 * 60 * 1000,
      maxFutureSkewMs: 0
    })

    // Provider evidence is stale, so the report should reflect unhealthy/unavailable provider state
    ok(result.evidenceFreshness.providerModel.state !== 'fresh_healthy')
    ok(result.evidenceFreshness.providerModel.model.detail.includes('stale'))
  })

  describe('pool-usage freshness (poolUsagePolicy v2026-12-11.1, 5h, tier-independent)', () => {
    const HOUR = 60 * 60 * 1000
    const runWithQuotaAge = (ageMs, extra = {}) => {
      mkdirSync(TMP_DIR, { recursive: true })
      const nowMs = Date.parse('2026-12-11T12:00:00.000Z')
      const registryPath = resolve(TMP_DIR, 'swarm-sessions-pool-usage.json')
      writeFileSync(registryPath, JSON.stringify({
        sessions: [],
        updatedAt: new Date(nowMs).toISOString(),
        quotaObservations: [{ quotaPool: 'default', observedAt: new Date(nowMs - ageMs).toISOString(), policy: 'normal', exhausted: false }]
      }))
      return collectSwarmReadiness({
        task: { taskId: 'test-pool-usage', pinned: { cli: 'opencode', provider: 'console-groq', model: 'llama3-8b', quotaPool: 'default' } },
        rootDir: process.cwd(),
        env: { SWARM_STATE_DIR: TMP_DIR, DISPATCH_STATE_DIR: TMP_DIR, HOME: homedir() },
        registryPath,
        stateDir: TMP_DIR,
        leaseStoreObservations: [],
        nowMs,
        maxAgeMs: 24 * HOUR, // generous tier window must NOT widen pool-usage freshness
        maxFutureSkewMs: 0,
        ...extra
      })
    }

    test('default pool-usage window is 5h under policy 2026-12-11.1', () => {
      strictEqual(DEFAULT_POOL_USAGE_MAX_AGE_MS, 5 * HOUR)
      strictEqual(POOL_USAGE_POLICY_VERSION, '2026-12-11.1')
    })

    test('pool used 4h ago passes the quota freshness gate', () => {
      const result = runWithQuotaAge(4 * HOUR)
      strictEqual(result.evidenceFreshness.quota.state, 'fresh_healthy')
      strictEqual(result.evidenceFreshness.quota.maxAgeMs, 5 * HOUR)
      strictEqual(result.checks.find(c => c.id === 'quota_freshness')?.state, 'PASS')
    })

    test('pool used 6h ago fails the gate even when tier maxAgeMs is 24h', () => {
      const result = runWithQuotaAge(6 * HOUR)
      strictEqual(result.evidenceFreshness.quota.state, 'stale')
      strictEqual(result.evidenceFreshness.quota.poolUsagePolicy, '2026-12-11.1')
      const check = result.checks.find(c => c.id === 'quota_freshness')
      strictEqual(check?.state, 'BLOCKED')
      ok(check.detail.includes('maxAgeMs=' + 5 * HOUR))
    })

    test('poolUsageMaxAgeMs remains overridable for callers/tests', () => {
      strictEqual(runWithQuotaAge(6 * HOUR, { poolUsageMaxAgeMs: 7 * HOUR }).evidenceFreshness.quota.state, 'fresh_healthy')
    })
  })

  test('evaluateSwarmReadiness handles empty input defaults gracefully', () => {
    const result = evaluateSwarmReadiness({})
    ok(result !== undefined)
    ok(result.schema === 'swarm.readiness/v1')
    ok(result.verdict === 'BLOCKED') // nothing passes
    ok(result.blockedCount > 0)
  })
})

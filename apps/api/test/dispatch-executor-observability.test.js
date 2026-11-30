import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import {
  redactSensitiveOutput,
  classifyDispatchError,
  runDispatch
} from '../src/toolchain/dispatch/dispatch-executor.js'

test('redactSensitiveOutput masks API keys, Bearer tokens, and secret env vars', () => {
  const raw = 'Authorization: Bearer secretToken12345 OPENAI_API_KEY=sk-1234567890abcdef gsk_abcdef1234567890'
  const redacted = redactSensitiveOutput(raw)
  assert.ok(!redacted.includes('secretToken12345'))
  assert.ok(!redacted.includes('sk-1234567890abcdef'))
  assert.ok(!redacted.includes('gsk_abcdef1234567890'))
  assert.match(redacted, /Bearer \[REDACTED\]/)
  assert.match(redacted, /OPENAI_API_KEY=\[REDACTED\]/)
})

test('classifyDispatchError classifies quota, rate_limit, auth_error, timeout, and execution_failed', () => {
  assert.equal(classifyDispatchError({ exitCode: 0 }), null)
  assert.equal(classifyDispatchError({ exitCode: 1, stderr: 'You exceeded your current quota' }), 'quota_exhausted')
  assert.equal(classifyDispatchError({ exitCode: 1, stderr: 'HTTP 429 Too Many Requests (TPM limit 8000)' }), 'rate_limit')
  assert.equal(classifyDispatchError({ exitCode: 1, stderr: 'HTTP 401 Unauthorized: invalid api key' }), 'auth_error')
  assert.equal(classifyDispatchError({ exitCode: 124, timedOut: true }), 'timeout')
  assert.equal(classifyDispatchError({ exitCode: 1, stderr: 'syntax error' }), 'execution_failed')
})

test('runDispatch preserves bounded, redacted stdout/stderr and errorClass on failure', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.pid = 12345
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from('partial output'))
      // Emit >4000 chars + secret + quota error on stderr
      const pad = 'x'.repeat(5000)
      child.stderr.emit('data', Buffer.from(`${pad} OPENAI_API_KEY=sk-secret99999999 Quota exceeded`))
      child.emit('close', 1, null)
    }, 10)
    return child
  }

  const fakeStore = {
    snapshot: () => ({ leases: [], inFlight: [], slots: [] }),
    acquireRun: () => ({ ok: true, handle: 'r1' }),
    acquireSlot: () => ({ ok: true, handle: 's1' }),
    acquireLease: () => ({ ok: true, handle: 'l1' }),
    renew: () => ({ ok: true }),
    release: () => {},
    recordObservation: () => {},
    finalizeRun: () => {}
  }

  const res = await runDispatch({
    plan: {
      schemaVersion: 'v1.1',
      cliArtifactBoundary: { mergeNativeArtifacts: false },
      action: 'create_session',
      role: 'planner',
      cli: 'opencode',
      model: 'console-google/gemma-4-31b-it',
      provider: 'console-google',
      prompt: 'test',
      cwd: process.cwd(),
      idempotencyKey: 'k1',
      compositeKey: null
    },
    mode: 'execute',
    store: fakeStore,
    gate: { evaluateResourceGate: () => ({ verdict: 'allow', limits: { maxConcurrentProcesses: 4 } }) },
    telemetry: {},
    spawnFn: fakeSpawn
  })

  assert.equal(res.outcome, 'failed')
  assert.equal(res.exitCode, 1)
  assert.equal(res.errorClass, 'quota_exhausted')
  assert.equal(res.stdout, 'partial output')
  assert.ok(res.stderr.length <= 4000)
  assert.ok(!res.stderr.includes('sk-secret99999999'))
  assert.match(res.stderr, /\[REDACTED\]/)
})

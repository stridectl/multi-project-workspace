import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildCliCommand, isCliBinaryAvailable, resolveCliBinary, resolveOpencodeAgent } from '../src/toolchain/dispatch/cli-commands.js'
import { runDispatch } from '../src/toolchain/dispatch/dispatch-executor.js'

test('planner job explicitly selects --agent plan and never defaults to build', () => {
  const res = buildCliCommand({
    cli: 'opencode',
    model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    provider: 'console-nvidia',
    role: 'planner',
    prompt: 'Audit adapters',
    cwd: '/tmp'
  })
  assert.equal(res.ok, true)
  const idx = res.argv.indexOf('--agent')
  assert.ok(idx >= 0, 'must include --agent flag')
  assert.equal(res.argv[idx + 1], 'plan')
})

test('build job explicitly selects --agent build', () => {
  const res = buildCliCommand({
    cli: 'opencode',
    model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    provider: 'console-nvidia',
    role: 'builder',
    prompt: 'Implement fix',
    cwd: '/tmp'
  })
  assert.equal(res.ok, true)
  const idx = res.argv.indexOf('--agent')
  assert.ok(idx >= 0)
  assert.equal(res.argv[idx + 1], 'build')
})

test('missing agent and role fails closed with opencode_agent_required', () => {
  const res = buildCliCommand({
    cli: 'opencode',
    model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    provider: 'console-nvidia',
    prompt: 'Do something',
    cwd: '/tmp'
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'opencode_agent_required')
})

test('invalid agent or unknown role fails closed with opencode_invalid_agent', () => {
  const badAgent = buildCliCommand({
    cli: 'opencode',
    model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    provider: 'console-nvidia',
    agent: 'superadmin',
    prompt: 'Do something',
    cwd: '/tmp'
  })
  assert.equal(badAgent.ok, false)
  assert.equal(badAgent.reason, 'opencode_invalid_agent:superadmin')

  const badRole = resolveOpencodeAgent({ role: 'unknown-role' })
  assert.equal(badRole.ok, false)
  assert.equal(badRole.reason, 'opencode_invalid_agent:unknown-role')
})

test('reviewer role maps to read-only plan agent', () => {
  const res = resolveOpencodeAgent({ role: 'reviewer-fallback' })
  assert.deepEqual(res, { ok: true, agent: 'plan' })
})

test('runDispatch injects isolated read-only OPENCODE_CONFIG_DIR for plan agent and cleans it up', async () => {
  let capturedConfigDir = null
  let capturedConfigContent = null
  const fakeSpawn = (_bin, _argv, opts) => {
    capturedConfigDir = opts.env.OPENCODE_CONFIG_DIR ?? null
    if (capturedConfigDir) {
      capturedConfigContent = JSON.parse(readFileSync(join(capturedConfigDir, 'opencode.json'), 'utf8'))
    }
    const child = new EventEmitter()
    child.pid = 22222
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setTimeout(() => child.emit('close', 0, null), 10)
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
      model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      provider: 'console-nvidia',
      prompt: 'Audit adapters',
      cwd: process.cwd(),
      idempotencyKey: 'plan-ro-1',
      compositeKey: null
    },
    mode: 'execute',
    store: fakeStore,
    gate: { evaluateResourceGate: () => ({ verdict: 'allow', limits: { maxConcurrentProcesses: 4 } }) },
    telemetry: {},
    spawnFn: fakeSpawn
  })

  assert.equal(res.outcome, 'succeeded')
  assert.ok(capturedConfigDir, 'plan agent must receive isolated OPENCODE_CONFIG_DIR')
  assert.deepEqual(capturedConfigContent, { permission: { edit: 'deny', write: 'deny', bash: 'deny' } })
  assert.equal(existsSync(capturedConfigDir), false, 'temporary OPENCODE_CONFIG_DIR must be cleaned up')
})

test('runDispatch leaves builder agent without read-only OPENCODE_CONFIG_DIR override', async () => {
  let capturedConfigDir = null
  const fakeSpawn = (_bin, _argv, opts) => {
    capturedConfigDir = opts.env.OPENCODE_CONFIG_DIR ?? null
    const child = new EventEmitter()
    child.pid = 22223
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setTimeout(() => child.emit('close', 0, null), 10)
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
      role: 'builder',
      cli: 'opencode',
      model: 'console-nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
      provider: 'console-nvidia',
      prompt: 'Build feature',
      cwd: process.cwd(),
      idempotencyKey: 'build-1',
      compositeKey: null
    },
    mode: 'execute',
    store: fakeStore,
    gate: { evaluateResourceGate: () => ({ verdict: 'allow', limits: { maxConcurrentProcesses: 4 } }) },
    telemetry: {},
    spawnFn: fakeSpawn
  })

  assert.equal(res.outcome, 'succeeded')
  assert.equal(capturedConfigDir, null, 'builder agent must not receive read-only OPENCODE_CONFIG_DIR')
})


test('OpenCode dispatch resolves the dedicated headless binary from HOME and OPENCODE_BIN', () => {
  const home = mkdtempSync(join(tmpdir(), 'opencode-headless-home-'))
  try {
    const binary = join(home, '.opencode', 'bin', 'opencode')
    mkdirSync(join(home, '.opencode', 'bin'), { recursive: true })
    writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    chmodSync(binary, 0o700)
    const env = { HOME: home, PATH: '' }
    assert.equal(resolveCliBinary('opencode', env), binary)
    assert.equal(isCliBinaryAvailable('opencode', env), true)
    const command = buildCliCommand({ cli: 'opencode', model: 'opencode/beam-free', provider: 'opencode', role: 'planner', prompt: 'Inspect', cwd: home, env })
    assert.equal(command.bin, binary)
    assert.equal(command.argv[0], '--standalone')
    assert.equal(command.argv[1], 'run')

    const override = join(home, 'custom-opencode')
    writeFileSync(override, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    chmodSync(override, 0o700)
    assert.equal(resolveCliBinary('opencode', { ...env, OPENCODE_BIN: override }), override)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

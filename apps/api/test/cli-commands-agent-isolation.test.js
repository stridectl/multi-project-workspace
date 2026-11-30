import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCliCommand, resolveOpencodeAgent } from '../src/toolchain/dispatch/cli-commands.js'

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

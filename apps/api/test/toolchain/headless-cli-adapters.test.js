import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  HEADLESS_ADAPTER_SCHEMA, HEADLESS_CLI_ADAPTERS, getHeadlessAdapter,
  buildHeadlessInvocation, normalizeHeadlessOutput, inspectNativeAuth,
  inspectFallbackPolicy
} from '../../src/toolchain/dispatch/headless-cli-adapters.js'

const base = { prompt: 'Inspect the staged diff', model: 'test-model', cwd: '/tmp', output: 'text' }

test('registry exposes Vibe, Copilot, Codex and Hermes with explicit unknown capabilities', () => {
  assert.deepEqual(Object.keys(HEADLESS_CLI_ADAPTERS), ['vibe', 'copilot', 'codex', 'hermes'])
  assert.equal(HEADLESS_ADAPTER_SCHEMA, 'swarm.headless-adapter/v1')
  assert.equal(getHeadlessAdapter('missing'), null)
  assert.equal(HEADLESS_CLI_ADAPTERS.copilot.output.parser.jsonl, 'jsonl_events')
  assert.equal(HEADLESS_CLI_ADAPTERS.codex.output.parser.jsonl, 'jsonl_events')
  assert.equal(HEADLESS_CLI_ADAPTERS.vibe.authentication.method, 'unknown')
  assert.equal(HEADLESS_CLI_ADAPTERS.copilot.authentication.method, 'unknown')
})

test('builder rejects unknown adapter, missing prompt/model, unsupported output and invalid timeout', () => {
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'x' }).reason, 'adapter_unknown:x')
  assert.equal(buildHeadlessInvocation({ adapterId: 'codex', model: 'm' }).reason, 'prompt_required')
  assert.equal(buildHeadlessInvocation({ adapterId: 'codex', prompt: 'x' }).reason, 'model_required')
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'copilot', output: 'json' }).reason, 'output_format_unsupported:copilot:json')
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'codex', timeoutMs: 0 }).reason, 'invalid_timeout_ms')
})

test('Vibe uses explicit model pinning and never auto-approves read-only work', () => {
  const result = buildHeadlessInvocation({ ...base, adapterId: 'vibe', externalSandbox: { verified: true, mode: 'read_only' } })
  assert.equal(result.ok, true)
  assert.ok(result.argv.includes('--model'))
  assert.ok(result.argv.includes('--output'))
  assert.ok(!result.argv.includes('--auto-approve'))
})

test('Vibe write mode requires an external sandbox and explicit model-compatible session', () => {
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'vibe' }).reason, 'external_sandbox_required:vibe:read_only')
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'vibe', permissions: { mode: 'workspace_write' }, externalSandbox: { verified: true, mode: 'workspace_write' } }).reason, 'operator_authorization_required:vibe_auto_approve')
  const allowed = buildHeadlessInvocation({ ...base, adapterId: 'vibe', permissions: { mode: 'workspace_write', authorized: true }, externalSandbox: { verified: true, mode: 'workspace_write' } })
  assert.equal(allowed.ok, true)
  assert.ok(allowed.argv.includes('--auto-approve'))
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'vibe', session: { mode: 'resume', id: 's1', model: 'other-model' }, externalSandbox: { verified: true, mode: 'read_only' } }).reason, 'resumed_session_model_mismatch:create_new_session')
})

test('Copilot uses JSONL and explicit allow/deny rules with read-only write denial', () => {
  const result = buildHeadlessInvocation({ ...base, adapterId: 'copilot', output: 'jsonl', permissions: { mode: 'read_only', allowTools: ['read'], denyTools: ['shell(rm*)'] } })
  assert.equal(result.ok, true)
  assert.ok(result.argv.includes('--output-format'))
  assert.ok(result.argv.includes('json'))
  assert.ok(result.argv.includes('--deny-tool'))
  assert.ok(result.argv.includes('write'))
  assert.ok(result.argv.includes('read'))
  assert.ok(result.argv.includes('shell(rm*)'))
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'copilot', permissions: { mode: 'workspace_write' } }).reason, 'explicit_tool_allowlist_required:copilot_workspace_write')
})

test('Copilot supports explicit resume and continue session modes', () => {
  const result = buildHeadlessInvocation({ ...base, adapterId: 'copilot', session: { mode: 'resume', id: 'session-42' } })
  assert.equal(result.ok, true)
  assert.ok(result.argv.includes('--resume=session-42'))
  const continued = buildHeadlessInvocation({ ...base, adapterId: 'copilot', session: { mode: 'continue' } })
  assert.equal(continued.ok, true)
  assert.ok(continued.argv.includes('--continue'))
})

test('Codex uses exec, model pinning and least-privilege sandbox profiles', () => {
  const read = buildHeadlessInvocation({ ...base, adapterId: 'codex', output: 'jsonl' })
  assert.equal(read.ok, true)
  assert.deepEqual(read.argv.slice(0, 2), ['exec', 'Inspect the staged diff'])
  assert.ok(read.argv.includes('--sandbox'))
  assert.ok(read.argv.includes('read-only'))
  assert.ok(read.argv.includes('--json'))
  const write = buildHeadlessInvocation({ ...base, adapterId: 'codex', permissions: { mode: 'workspace_write' } })
  assert.ok(write.argv.includes('workspace-write'))
})

test('Codex resume and final-message output are represented without shell interpolation', () => {
  const result = buildHeadlessInvocation({ ...base, adapterId: 'codex', session: { mode: 'resume', id: 'thread-1' }, finalMessagePath: '/tmp/final.txt' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.argv.slice(0, 4), ['exec', 'resume', 'thread-1', 'Inspect the staged diff'])
  assert.ok(result.argv.includes('--model'))
  assert.ok(result.argv.includes('/tmp/final.txt'))
  assert.equal(result.execution.timeoutMs, 30 * 60 * 1000)
  assert.equal(result.execution.retry, 'dispatcher_owned_no_adapter_retry')
  const continued = buildHeadlessInvocation({ ...base, adapterId: 'codex', session: { mode: 'continue' } })
  assert.equal(continued.ok, true)
  assert.deepEqual(continued.argv.slice(0, 4), ['exec', 'resume', '--last', 'Inspect the staged diff'])
})

test('Hermes requires externally verified isolation and retains provider/model/session pins', () => {
  assert.equal(buildHeadlessInvocation({ ...base, adapterId: 'hermes' }).reason, 'external_sandbox_required:hermes:read_only')
  const result = buildHeadlessInvocation({ ...base, adapterId: 'hermes', provider: 'nous', externalSandbox: { verified: true, mode: 'read_only' }, session: { mode: 'resume', id: 'h-1' } })
  assert.equal(result.ok, true)
  assert.ok(result.argv.includes('test-model'))
  assert.ok(result.argv.includes('nous'))
  assert.ok(result.argv.includes('--resume'))
})

test('normalizer preserves text and parses a JSON document', () => {
  assert.deepEqual(normalizeHeadlessOutput({ adapterId: 'vibe', stdout: 'hello' }).payload, { kind: 'text', text: 'hello' })
  const parsed = normalizeHeadlessOutput({ adapterId: 'vibe', format: 'json', stdout: '{"ok":true}' })
  assert.equal(parsed.payload.value.ok, true)
  assert.equal(normalizeHeadlessOutput({ adapterId: 'vibe', format: 'json', stdout: 'not-json' }).ok, false)
})

test('normalizer parses JSONL, retains events and extracts Codex final agent message', () => {
  const stdout = '{"type":"thread.started","thread_id":"t1"}\n{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n'
  const result = normalizeHeadlessOutput({ adapterId: 'codex', format: 'jsonl', stdout })
  assert.equal(result.ok, true)
  assert.equal(result.payload.events.length, 2)
  assert.equal(result.payload.finalText, 'done')
  assert.equal(normalizeHeadlessOutput({ adapterId: 'copilot', format: 'jsonl', stdout: '{broken}\n' }).reason, 'output_parse_error:invalid_jsonl_event')
  assert.equal(normalizeHeadlessOutput({ adapterId: 'copilot', format: 'json', stdout: '{}' }).reason, 'output_format_unsupported:copilot:json')
})

test('nonzero CLI exit is preserved as a failed normalized result', () => {
  const result = normalizeHeadlessOutput({ adapterId: 'codex', stdout: 'partial', stderr: 'failure', exitCode: 7 })
  assert.equal(result.succeeded, false)
  assert.equal(result.exitCode, 7)
})

test('normalized output redacts common credential patterns before returning text', () => {
  const result = normalizeHeadlessOutput({ adapterId: 'codex', stdout: 'Bearer abcdefghijklmnop sk-abcdefgh12345678 ghp_abcdefghijklmnop', stderr: 'API_TOKEN=secretvalue' })
  assert.doesNotMatch(result.payload.text, /abcdefghijklmnop|abcdefgh12345678/)
  assert.match(result.stderr, /REDACTED/)
})

test('native auth inspection is local, fail-closed and never returns command output', () => {
  const yes = inspectNativeAuth('codex', { spawnSyncFn: () => ({ status: 0, stdout: 'Logged in', stderr: '' }) })
  assert.equal(yes.state, 'authenticated')
  assert.equal(yes.output, undefined)
  assert.equal(inspectNativeAuth('vibe', { spawnSyncFn: () => ({ status: 0, stdout: 'logged in' }) }).state, 'unknown')
  assert.equal(inspectNativeAuth('hermes', { spawnSyncFn: () => ({ status: 0, stdout: 'authenticated' }) }).state, 'unknown')
  assert.equal(inspectNativeAuth('hermes', { provider: 'nous', spawnSyncFn: () => ({ status: 0, stdout: 'authenticated' }) }).state, 'authenticated')
})

test('fallback inspection only passes Hermes when local output proves an empty chain', () => {
  const strict = inspectFallbackPolicy('hermes', { spawnSyncFn: () => ({ status: 0, stdout: 'Fallback chain (0 entries):\n' }) })
  assert.equal(strict.state, 'strict')
  const fallback = inspectFallbackPolicy('hermes', { spawnSyncFn: () => ({ status: 0, stdout: 'Fallback chain (1 entries):\n  1. other/model (via provider)\n' }) })
  assert.equal(fallback.state, 'unrestricted')
  assert.equal(inspectFallbackPolicy('codex', { spawnSyncFn: () => ({ status: 0 }) }).state, 'unknown')
})

test('fake CLI executable verifies offline argv execution, JSONL capture and exit handling', () => {
  const dir = mkdtempSync(join(tmpdir(), 'headless-adapter-test-'))
  try {
    const fake = join(dir, 'fake-codex')
    writeFileSync(fake, '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"thread.started"}\' \'{"type":"item.completed","item":{"type":"agent_message","text":"offline-ok"}}\'\nprintf \'fake-stderr\\n\' >&2\nexit 0\n', { mode: 0o700 })
    chmodSync(fake, 0o700)
    const invocation = buildHeadlessInvocation({ ...base, adapterId: 'codex', output: 'jsonl' })
    assert.equal(invocation.ok, true)
    const run = spawnSync(fake, invocation.argv, { encoding: 'utf8', cwd: dir, timeout: 5000 })
    assert.equal(run.status, 0)
    assert.match(run.stderr, /fake-stderr/)
    const normalized = normalizeHeadlessOutput({ adapterId: 'codex', format: 'jsonl', stdout: run.stdout, stderr: run.stderr, exitCode: run.status })
    assert.equal(normalized.succeeded, true)
    assert.equal(normalized.payload.finalText, 'offline-ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

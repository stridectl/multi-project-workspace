import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordPoolCall, ledgerPath } from '../../../apps/api/src/toolchain/dispatch/overnight-supervisor.js'
import { resolveOpenCodeBin } from '../../../scripts/opencode-resolver.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-relay-opencode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = (relativePath, mode = 0o755, body = '#!/bin/sh\nexit 0\n') => {
    const target = join(root, relativePath)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body, { mode })
    chmodSync(target, mode)
    return target
  }
  return { root, home, bin, env: (extra = {}) => ({ HOME: home, PATH: '', ...extra }) }
}

test('R4-01 valid OPENCODE_BIN wins and returns resolution provenance', (t) => {
  const f = fixture(t)
  const target = f.bin('explicit bin/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: target }) })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'override')
  assert.equal(result.binPath, target)
  assert.equal(result.realPath, target)
})

test('R4-02 invalid OPENCODE_BIN fails closed despite a valid PATH candidate', (t) => {
  const f = fixture(t)
  f.bin('path/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: join(f.root, 'missing-opencode'), PATH: join(f.root, 'path') }) })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'invalid_opencode_bin')
  assert.equal(result.checked.length, 1)
})

test('R4-03 PATH skips non-executable candidate and selects next executable', (t) => {
  const f = fixture(t)
  f.bin('first/opencode', 0o644)
  const second = f.bin('second/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ PATH: [join(f.root, 'first'), join(f.root, 'second')].join(delimiter) }) })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'path')
  assert.equal(result.realPath, second)
  assert.equal(result.skipped[0].status, 'not_executable')
})

test('R4-04 self-referential opencode wrapper is rejected', (t) => {
  const f = fixture(t)
  const wrapper = f.bin('wrapper/opencode', 0o755, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  const result = resolveOpenCodeBin({ env: f.env({ PATH: join(f.root, 'wrapper') }) })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'self_referential_wrapper')
  assert.equal(result.skipped.some((item) => item.realPath === wrapper && item.status === 'self_referential_wrapper'), true)
})

test('R4-05 legacy fallback remains available after sandbox and PATH misses', (t) => {
  const f = fixture(t)
  const legacy = f.bin('home/.opencode/bin/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ HOME: join(f.root, 'home') }) })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'legacy_fallback')
  assert.equal(result.realPath, legacy)
})

test('R4-06 unresolved OpenCode reports a structured missing-binary reason', (t) => {
  const f = fixture(t)
  const result = resolveOpenCodeBin({ env: f.env() })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'opencode_not_found')
  assert.equal(result.binPath, null)
  assert.equal(result.realPath, null)
  assert.ok(Array.isArray(result.checked))
  assert.ok(Array.isArray(result.skipped))
})

function runRelayRuntimeProbe(t, { envOverrides = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-relay-loader-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const loader = join(root, 'loader.mjs')
  writeFileSync(loader, `export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'better-sqlite3') return { url: 'data:text/javascript,export default class Database { constructor(){ throw new Error("database stub must not be used") } }', shortCircuit: true }
  return nextResolve(specifier, context)
}
`)
  const script = `
    import { runChild, buildOpenCodeResolutionTelemetry } from ${JSON.stringify(new URL('../../../scripts/swarm-relay.mjs', import.meta.url).href)};
    let spawnCalls = 0;
    const env = ${JSON.stringify(envOverrides)};
    const result = await runChild({ command: 'opencode', args: [], cwd: process.cwd(), env, windowStartMs: Date.now(), turnDeadlineMs: Date.now() + 10000, echoStdout: false, spawnImpl: () => { spawnCalls += 1; throw new Error('spawn must not be called'); } });
    const resolution = buildOpenCodeResolutionTelemetry(result.resolution);
    const attempt = { model: 'fixture-model', status: result.error?.code === 'opencode_not_found' ? 'missing_cli' : 'invalid_cli_override', exitCode: result.status, error: result.error?.code, resolution };
    const windowEntry = { exitCode: result.status, error: result.error?.code, executableResolution: resolution, attemptedModels: [attempt] };
    process.stdout.write(JSON.stringify({ spawnCalls, status: result.status, error: result.error?.code, resolution, persistedWindow: JSON.parse(JSON.stringify(windowEntry)), persistedPoolCall: JSON.parse(JSON.stringify({ attemptedModels: [attempt] })) }));
  `
  const output = execFileSync(process.execPath, ['--no-warnings', '--experimental-loader', loader, '--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, ...envOverrides } })
  return JSON.parse(output)
}

test('R4-07 runChild aborts invalid OPENCODE_BIN before spawn and returns persisted diagnostics', (t) => {
  const f = fixture(t)
  const result = runRelayRuntimeProbe(t, { envOverrides: f.env({ OPENCODE_BIN: join(f.root, 'missing-opencode') }) })
  assert.equal(result.spawnCalls, 0)
  assert.equal(result.status, 127)
  assert.equal(result.error, 'invalid_opencode_bin')
  assert.equal(result.resolution.reason, 'invalid_opencode_bin')
  assert.ok(result.resolution.checked.length > 0)
  assert.equal(result.persistedWindow.executableResolution.reason, 'invalid_opencode_bin')
  assert.equal(result.persistedPoolCall.attemptedModels[0].resolution.reason, 'invalid_opencode_bin')
})

test('R4-08 runChild aborts missing OpenCode before spawn and returns checked diagnostics', (t) => {
  const f = fixture(t)
  const result = runRelayRuntimeProbe(t, { envOverrides: f.env() })
  assert.equal(result.spawnCalls, 0)
  assert.equal(result.status, 127)
  assert.equal(result.error, 'opencode_not_found')
  assert.equal(result.resolution.reason, 'opencode_not_found')
  assert.ok(Array.isArray(result.resolution.checked))
  assert.ok(Array.isArray(result.resolution.skipped))
  assert.equal(result.persistedWindow.executableResolution.reason, 'opencode_not_found')
  assert.equal(result.persistedPoolCall.attemptedModels[0].resolution.reason, 'opencode_not_found')
})

test('R4-09 relay records resolution telemetry and suppresses OpenCode alternate-model retries', () => {
  const source = readFileSync(new URL('../../../scripts/swarm-relay.mjs', import.meta.url), 'utf8')
  assert.match(source, /attempt\.resolution = buildOpenCodeResolutionTelemetry\(res\.resolution\)/)
  assert.match(source, /executableResolution: buildOpenCodeResolutionTelemetry\(res\.resolution\)/)
  assert.match(source, /attemptedModels: windowTelemetry\.attemptedModels\.map\(\(a\) => \(\{ \.\.\.a \}\)\)/)
  assert.match(source, /if \(choice\.sibling === 'opencode' && !res\.error\)/)
  assert.match(source, /const primaryAttemptStatus = exitCode === 0[\s\S]*?opencode_not_found[\s\S]*?invalid_opencode_bin/)
})


test('R4-10 pool-call JSONL persists resolution diagnostics in attemptedModels', (t) => {
  const f = fixture(t)
  const resolution = {
    ok: false,
    reason: 'invalid_opencode_bin',
    checked: [{ path: '/bad/opencode', status: 'invalid_override' }],
    skipped: []
  }
  const attempt = {
    model: 'fixture-model',
    status: 'invalid_cli_override',
    exitCode: 127,
    error: 'invalid_opencode_bin',
    resolution
  }
  recordPoolCall(f.root, {
    quotaPool: 'T1',
    taskId: 'relay-r4-test',
    status: 'invalid_cli_override',
    attemptedModels: [attempt]
  })
  const rows = readFileSync(ledgerPath(f.root), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].attemptedModels[0].resolution.reason, 'invalid_opencode_bin')
  assert.equal(rows[0].attemptedModels[0].resolution.checked[0].path, '/bad/opencode')
})

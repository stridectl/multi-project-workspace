import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const resolver = join(repoRoot, 'scripts/opencode-resolver.sh')
const swarmCli = join(repoRoot, 'scripts/swarm-cli.sh')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'opencode-shell-binding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  function bin(relative, body = '#!/bin/sh\nexit 0\n', mode = 0o755) {
    const target = join(root, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, { mode })
    chmodSync(target, mode)
    return target
  }
  function run(overrides = {}) {
    const env = {
      ...process.env,
      HOME: home,
      STRIDECTL_HOME: join(home, '.stridectl'),
      PATH: [join(root, 'fixture-path'), dirname(process.execPath)].join(':'),
      ...overrides
    }
    return spawnSync('/bin/sh', [resolver], { cwd: root, env, encoding: 'utf8', timeout: 5000 })
  }
  return { root, home, bin, run }
}

function failureJson(result) {
  assert.equal(result.stdout, '')
  return JSON.parse(result.stderr.trim())
}

test('R2 shell binding is POSIX sh syntax and prints a space-safe explicit override', (t) => {
  const f = fixture(t)
  const target = f.bin('override path/opencode')
  const result = f.run({ OPENCODE_BIN: target })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `${target}\n`)
  assert.equal(result.stderr, '')
})

test('invalid explicit OPENCODE_BIN fails closed with exit 2 and structured diagnostics', (t) => {
  const f = fixture(t)
  f.bin('home/.stridectl/bin/opencode')
  const result = f.run({ OPENCODE_BIN: join(f.root, 'missing') })
  assert.equal(result.status, 2)
  const diagnostic = failureJson(result)
  assert.equal(diagnostic.reason, 'invalid_opencode_bin')
  assert.deepEqual(diagnostic.checked, [{ candidate: join(f.root, 'missing'), source: 'override' }])
  assert.deepEqual(diagnostic.skipped, [{ candidate: join(f.root, 'missing'), source: 'override', status: 'not_found' }])
})

test('user PATH precedes and ignores StrideCtl-private OpenCode copies', (t) => {
  const f = fixture(t)
  const privateBin = f.bin('home/.stridectl/bin/opencode')
  const pathBin = f.bin('fixture-path/opencode')
  const result = f.run({ OPENCODE_RESOLVER_JSON: '1' })
  assert.equal(result.status, 0, result.stderr)
  const diagnostic = JSON.parse(result.stdout.trim())
  assert.equal(diagnostic.binPath, pathBin)
  assert.equal(diagnostic.source, 'path')
  assert.ok(!diagnostic.checked.some(item => item.candidate === privateBin))
})

test('PATH audit records rejected candidates and later valid candidate in order', (t) => {
  const f = fixture(t)
  const missingDir = join(f.root, 'missing-entry')
  const wrapperDir = join(f.root, 'wrapper')
  const validDir = join(f.root, 'later-valid')
  const wrapper = f.bin('wrapper/opencode', '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  const valid = f.bin('later-valid/opencode')
  const result = f.run({ PATH: [missingDir, wrapperDir, validDir, dirname(process.execPath)].join(':') })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `${valid}\n`)
  assert.equal(result.stderr, '')
  const diagnosticRun = f.run({
    PATH: [missingDir, wrapperDir, validDir, dirname(process.execPath)].join(':'),
    OPENCODE_RESOLVER_JSON: '1'
  })
  assert.equal(diagnosticRun.status, 0, diagnosticRun.stderr)
  const diagnostic = JSON.parse(diagnosticRun.stdout.trim())
  assert.equal(diagnostic.ok, true)
  assert.equal(diagnostic.source, 'path')
  assert.equal(diagnostic.realPath, valid)
  assert.deepEqual(diagnostic.checked, [
    { candidate: join(missingDir, 'opencode'), source: 'path' },
    { candidate: wrapper, source: 'path' },
    { candidate: valid, source: 'path' }
  ])
  assert.ok(diagnostic.skipped.some(item => item.candidate === join(missingDir, 'opencode') && item.source === 'path' && item.status === 'not_found'))
  assert.ok(diagnostic.skipped.some(item => item.candidate === wrapper && item.realPath === wrapper && item.source === 'path' && item.status === 'self_referential_wrapper'))
})

test('PATH diagnostics distinguish non-executable files and broken symlinks', (t) => {
  const f = fixture(t)
  const nonexecDir = join(f.root, 'nonexec')
  const brokenDir = join(f.root, 'broken')
  f.bin('nonexec/opencode', '#!/bin/sh\nexit 0\n', 0o644)
  mkdirSync(brokenDir)
  symlinkSync(join(f.root, 'missing-target'), join(brokenDir, 'opencode'))
  const valid = f.bin('last/opencode')
  const result = f.run({
    PATH: [nonexecDir, brokenDir, join(f.root, 'last'), dirname(process.execPath)].join(':'),
    OPENCODE_RESOLVER_JSON: '1'
  })
  assert.equal(result.status, 0, result.stderr)
  const diagnostic = JSON.parse(result.stdout.trim())
  assert.equal(diagnostic.realPath, valid)
  assert.ok(diagnostic.skipped.some(item => item.candidate === join(nonexecDir, 'opencode') && item.source === 'path' && item.status === 'not_executable'))
  assert.ok(diagnostic.skipped.some(item => item.candidate === join(brokenDir, 'opencode') && item.source === 'path' && item.status === 'broken_or_loop'))
})

test('conventional home fallback is used only after PATH misses', (t) => {
  const f = fixture(t)
  const privateBin = f.bin('home/.stridectl/bin/opencode')
  const legacy = f.bin('home/.opencode/bin/opencode')
  const result = f.run({ PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `${legacy}\n`)
  assert.ok(privateBin)
})

test('unresolved lookup exits 127 with opencode_not_found diagnostics', (t) => {
  const f = fixture(t)
  const result = f.run({ PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') })
  // The fixture intentionally has no legacy binary.
  assert.equal(result.status, 127)
  const diagnostic = failureJson(result)
  assert.equal(diagnostic.reason, 'opencode_not_found')
  assert.ok(diagnostic.checked.some((item) => item.source === 'legacy_fallback'))
})

test('swarm-cli does not prepend the legacy OpenCode directory globally', () => {
  const source = readFileSync(swarmCli, 'utf8')
  assert.doesNotMatch(source, /"\$HOME\/.opencode\/bin"\s+"\$HOME\/\.kilo\/bin"/)
  assert.match(source, /OpenCode is resolved through the canonical/)
})


test('whitespace-only override is unset and user PATH is used', (t) => {
  const f = fixture(t)
  const privateBin = f.bin('home/.stridectl/bin/opencode')
  const pathBin = f.bin('fixture-path/opencode')
  const result = f.run({ OPENCODE_BIN: '   ' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, pathBin + '\n')
  assert.ok(privateBin)
})

for (const kind of ['directory', 'non-executable file', 'broken symlink']) {
  test('invalid explicit override (' + kind + ') exits 2 without fallback', (t) => {
    const f = fixture(t)
    f.bin('home/.stridectl/bin/opencode')
    let target
    if (kind === 'directory') {
      target = join(f.root, 'override-directory')
      mkdirSync(target)
    } else if (kind === 'non-executable file') {
      target = f.bin('override-not-executable', '#!/bin/sh\nexit 0\n', 0o644)
    } else {
      target = join(f.root, 'override-broken-link')
      symlinkSync(join(f.root, 'missing-target'), target)
    }
    const result = f.run({ OPENCODE_BIN: target })
    assert.equal(result.status, 2)
    const diagnostic = failureJson(result)
    assert.equal(diagnostic.reason, 'invalid_opencode_bin')
    assert.deepEqual(diagnostic.checked, [{ candidate: target, source: 'override' }])
    assert.equal(diagnostic.skipped[0].source, 'override')
    assert.equal(diagnostic.skipped[0].status, kind === 'broken symlink' ? 'broken_or_loop' : 'not_executable')
  })
}

test('caller realpath is excluded from PATH and a later valid candidate is selected', (t) => {
  const f = fixture(t)
  const caller = f.bin('caller/swarm-cli.sh', '#!/bin/sh\nexit 0\n')
  const early = join(f.root, 'early')
  mkdirSync(early)
  symlinkSync(caller, join(early, 'opencode'))
  const valid = f.bin('later with spaces/opencode')
  const result = f.run({
    OPENCODE_CALLER_PATH: caller,
    PATH: [early, dirname(valid), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    OPENCODE_RESOLVER_JSON: '1'
  })
  assert.equal(result.status, 0, result.stderr)
  const diagnostic = JSON.parse(result.stdout.trim())
  assert.equal(diagnostic.realPath, valid, JSON.stringify(diagnostic))
  assert.ok(diagnostic.skipped.some(item => item.candidate === join(early, 'opencode') && item.realPath === caller && item.source === 'path' && item.status === 'self_referential_wrapper'))
})

test('resolver script realpath is excluded from PATH and a later valid candidate is selected', (t) => {
  const f = fixture(t)
  const early = join(f.root, 'resolver-self')
  mkdirSync(early)
  symlinkSync(resolver, join(early, 'opencode'))
  const valid = f.bin('resolver-later/opencode')
  const result = f.run({
    PATH: [early, dirname(valid), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    OPENCODE_RESOLVER_JSON: '1'
  })
  assert.equal(result.status, 0, result.stderr)
  const diagnostic = JSON.parse(result.stdout.trim())
  assert.equal(diagnostic.realPath, valid)
  assert.ok(diagnostic.skipped.some(item => item.candidate === join(early, 'opencode') && item.realPath === resolver && item.source === 'path' && item.status === 'self_referential_wrapper'))
})

test('PATH directory containing spaces resolves without splitting the entry', (t) => {
  const f = fixture(t)
  const valid = f.bin('path with spaces/bin/opencode')
  const result = f.run({ PATH: [dirname(valid), dirname(process.execPath)].join(':') })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, valid + '\n')
})

function runRelayProbe(t, { legacy = true, siblings = 'ai-ask-cloudflare, opencode', override } = {}) {
  const f = fixture(t)
  const fakeMpw = join(f.root, 'fake-mpw')
  mkdirSync(join(fakeMpw, 'scripts'), { recursive: true })
  const probe = join(fakeMpw, 'scripts', 'swarm-relay.mjs')
  writeFileSync(probe, "process.stdout.write(JSON.stringify({ opencode: process.env.OPENCODE_BIN || null, path: process.env.PATH, args: process.argv.slice(2) }) + '\\n')\n")
  if (legacy) f.bin('home/.opencode/bin/opencode')
  const env = { ...process.env, HOME: f.home, MPW_DIR: fakeMpw, SWARM_STATE_DIR: join(f.root, 'state'), SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1', PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') }
  delete env.OPENCODE_BIN
  if (override !== undefined) env.OPENCODE_BIN = override
  const result = spawnSync('/bin/bash', [swarmCli, 'relay', '--dry-run', '--siblings', siblings], {
    cwd: f.root, env, encoding: 'utf8', timeout: 5000
  })
  return { result }
}

test('relay dry-run exports legacy-only OpenCode resolution to the relay child', (t) => {
  const { result } = runRelayProbe(t)
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout.trim())
  assert.ok(output.opencode.endsWith('/.opencode/bin/opencode'))
  assert.ok(!output.path.split(':').includes(dirname(output.opencode)))
  assert.deepEqual(output.args, ['--dry-run', '--siblings', 'ai-ask-cloudflare, opencode'])
})

test('tier1-ring preset triggers scoped OpenCode resolution', (t) => {
  const f = fixture(t)
  const fakeMpw = join(f.root, 'fake-mpw')
  mkdirSync(join(fakeMpw, 'scripts'), { recursive: true })
  writeFileSync(join(fakeMpw, 'scripts', 'swarm-relay.mjs'), "process.stdout.write(process.env.OPENCODE_BIN || '')\n")
  const legacy = f.bin('home/.opencode/bin/opencode')
  const env = { ...process.env, HOME: f.home, MPW_DIR: fakeMpw, SWARM_STATE_DIR: join(f.root, 'state'), SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1', PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') }
  delete env.OPENCODE_BIN
  const result = spawnSync('/bin/bash', [swarmCli, 'relay', '--dry-run', '--preset', 'tier1-ring'], { cwd: f.root, env, encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), legacy)
})

test('relay without OpenCode in its roster does not require or export OpenCode', (t) => {
  const { result } = runRelayProbe(t, { legacy: false, siblings: 'ai-ask-cloudflare,hermes' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout.trim()).opencode, null)
})

test('relay with invalid explicit override fails before launching relay child', (t) => {
  const { result } = runRelayProbe(t, { override: '/definitely/missing/opencode' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /OpenCode resolution failed/)
  assert.equal(result.stdout, '')
})


test('self-referential explicit OPENCODE_BIN fails closed before valid sandbox or PATH fallback', (t) => {
  const f = fixture(t)
  const wrapper = f.bin('override/opencode', '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  f.bin('home/.stridectl/bin/opencode')
  f.bin('fixture-path/opencode')
  const result = f.run({ OPENCODE_BIN: wrapper })
  assert.equal(result.status, 2)
  const diagnostic = failureJson(result)
  assert.equal(diagnostic.reason, 'invalid_opencode_bin')
  assert.deepEqual(diagnostic.checked, [{ candidate: wrapper, source: 'override' }])
  assert.deepEqual(diagnostic.skipped, [{ candidate: wrapper, realPath: wrapper, source: 'override', status: 'self_referential_wrapper' }])
})

test('StrideCtl-private self-referential wrapper is ignored in favor of user PATH', (t) => {
  const f = fixture(t)
  const wrapper = f.bin('home/.stridectl/bin/opencode', '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  const valid = f.bin('fixture-path/opencode')
  const result = f.run({ OPENCODE_RESOLVER_JSON: '1' })
  assert.equal(result.status, 0, result.stderr)
  const diagnostic = JSON.parse(result.stdout.trim())
  assert.equal(diagnostic.binPath, valid)
  assert.deepEqual(diagnostic.checked, [{ candidate: valid, source: 'path' }])
  assert.ok(!diagnostic.skipped.some(item => item.candidate === wrapper))
})

test('self-referential legacy wrapper is skipped and reported when higher tiers miss', (t) => {
  const f = fixture(t)
  const wrapper = f.bin('home/.opencode/bin/opencode', '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  const result = f.run({ PATH: dirname(process.execPath), OPENCODE_RESOLVER_JSON: '1' })
  assert.equal(result.status, 127)
  const diagnostic = failureJson(result)
  assert.equal(diagnostic.reason, 'self_referential_wrapper')
  assert.equal(diagnostic.checked[0].source, 'path')
  assert.equal(diagnostic.checked.at(-1).source, 'legacy_fallback')
  assert.ok(diagnostic.skipped.some(item => item.candidate === wrapper && item.source === 'legacy_fallback' && item.status === 'self_referential_wrapper'))
})

test('all rejected tiers include source-tagged checked and skipped diagnostics', (t) => {
  const f = fixture(t)
  const sandbox = f.bin('home/.stridectl/bin/opencode', '#!/bin/sh\nexit 0\n', 0o644)
  const pathCandidate = f.bin('fixture-path/opencode', '#!/bin/sh\nexit 0\n', 0o644)
  const legacy = f.bin('home/.opencode/bin/opencode', '#!/bin/sh\nexit 0\n', 0o644)
  const result = f.run({ OPENCODE_RESOLVER_JSON: '1' })
  assert.equal(result.status, 127)
  const diagnostic = failureJson(result)
  assert.deepEqual(diagnostic.checked.filter(item => [pathCandidate, legacy].includes(item.candidate)).map(item => item.source), ['path', 'legacy_fallback'])
  assert.ok(!diagnostic.checked.some(item => item.candidate === sandbox))
  for (const [candidate, source] of [[pathCandidate, 'path'], [legacy, 'legacy_fallback']]) {
    assert.ok(diagnostic.checked.some(item => item.candidate === candidate && item.source === source))
    assert.ok(diagnostic.skipped.some(item => item.candidate === candidate && item.source === source && item.status === 'not_executable'))
  }
})

test('OPENCODE_EXCLUDE_REAL_PATHS applies to override and fails closed', (t) => {
  const f = fixture(t)
  const binary = f.bin('excluded/opencode')
  const result = f.run({ OPENCODE_BIN: binary, OPENCODE_EXCLUDE_REAL_PATHS: binary })
  assert.equal(result.status, 2)
  const diagnostic = failureJson(result)
  assert.equal(diagnostic.reason, 'invalid_opencode_bin')
  assert.equal(diagnostic.skipped[0].status, 'self_referential_wrapper')
  assert.equal(diagnostic.skipped[0].source, 'override')
})

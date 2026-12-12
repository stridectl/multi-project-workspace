import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveOpenCodeBin } from '../../../scripts/opencode-resolver.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'opencode-resolver-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = (path, body = '#!/bin/sh\nexit 0\n', mode = 0o755) => {
    const target = join(root, path)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body, { mode })
    chmodSync(target, mode)
    return target
  }
  const env = (extra = {}) => ({ HOME: home, PATH: '', ...extra })
  return { root, home, bin, env }
}

test('T01 valid explicit override wins and returns canonical realPath', (t) => {
  const f = fixture(t)
  const target = f.bin('override dir/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: target }) })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'override')
  assert.equal(result.binPath, target)
  assert.equal(result.realPath, target)
})

test('T02 missing explicit override fails closed even when PATH is valid', (t) => {
  const f = fixture(t)
  f.bin('path/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ OPENCODE_BIN: join(f.root, 'missing'), PATH: join(f.root, 'path') })
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'invalid_opencode_bin')
  assert.equal(result.checked.length, 1)
})

test('T03 non-executable explicit override fails closed', (t) => {
  const f = fixture(t)
  const target = f.bin('noexec/opencode', '#!/bin/sh\nexit 0\n', 0o644)
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: target }) })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'invalid_opencode_bin')
})

test('T04 directory as explicit override fails closed', (t) => {
  const f = fixture(t)
  const target = join(f.root, 'directory')
  mkdirSync(target, { recursive: true })
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: target }) })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'invalid_opencode_bin')
})

test('T05 whitespace-only override is unset and Tier 2 is considered', (t) => {
  const f = fixture(t)
  const target = f.bin('custom-stridectl/bin/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ OPENCODE_BIN: '   ', STRIDECTL_HOME: join(f.root, 'custom-stridectl') })
  })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'stridectl_sandbox')
  assert.equal(result.realPath, target)
})

test('T06 StrideCtl sandbox binary takes precedence over PATH', (t) => {
  const f = fixture(t)
  const sandbox = f.bin('home/.stridectl/bin/opencode')
  f.bin('path/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ HOME: join(f.root, 'home'), PATH: join(f.root, 'path') })
  })
  assert.equal(result.source, 'stridectl_sandbox')
  assert.equal(result.realPath, sandbox)
})

test('T07 PATH fallback resolves first valid candidate after missing entries', (t) => {
  const f = fixture(t)
  const missing = join(f.root, 'missing')
  const target = f.bin('valid path/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ PATH: [missing, join(f.root, 'valid path')].join(delimiter) })
  })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'path')
  assert.equal(result.realPath, target)
  assert.deepEqual(result.checked, [
    { candidate: join(f.home, '.stridectl', 'bin', 'opencode'), source: 'stridectl_sandbox' },
    { candidate: join(missing, 'opencode'), source: 'path' },
    { candidate: target, source: 'path' }
  ])
  assert.deepEqual(result.skipped, [{ candidate: join(missing, 'opencode'), status: 'not_executable' }])
})

test('T08 legacy fallback is retained after sandbox and PATH miss', (t) => {
  const f = fixture(t)
  const legacy = f.bin('home/.opencode/bin/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ HOME: join(f.root, 'home'), PATH: '' }) })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'legacy_fallback')
  assert.equal(result.realPath, legacy)
})

test('T09 paths containing spaces remain intact', (t) => {
  const f = fixture(t)
  const target = f.bin('directory with spaces/opencode')
  const result = resolveOpenCodeBin({ env: f.env({ OPENCODE_BIN: target }) })
  assert.equal(result.ok, true)
  assert.equal(result.binPath, target)
  assert.equal(result.realPath, target)
})

test('T10 symlink loop is skipped and self-referential wrapper is diagnosed', (t) => {
  const f = fixture(t)
  const loopDir = join(f.root, 'loop')
  mkdirSync(loopDir)
  symlinkSync(join(loopDir, 'opencode'), join(loopDir, 'opencode'))
  const wrapperDir = join(f.root, 'wrapper')
  mkdirSync(wrapperDir)
  const wrapper = join(wrapperDir, 'opencode')
  writeFileSync(wrapper, '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n', { mode: 0o755 })
  chmodSync(wrapper, 0o755)
  const result = resolveOpenCodeBin({ env: f.env({ PATH: [loopDir, wrapperDir].join(delimiter) }) })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'self_referential_wrapper')
  assert.deepEqual(result.skipped.map((item) => item.status), ['broken_or_loop', 'self_referential_wrapper'])
})

test('T11 all tiers absent returns opencode_not_found', (t) => {
  const f = fixture(t)
  const result = resolveOpenCodeBin({ env: f.env() })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'opencode_not_found')
  assert.equal(result.binPath, null)
  assert.equal(result.realPath, null)
  assert.ok(Array.isArray(result.checked))
  assert.ok(Array.isArray(result.skipped))
})

test('STRIDECTL_HOME override is honored as the Tier 2 root', (t) => {
  const f = fixture(t)
  const target = f.bin('alternate-root/bin/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ STRIDECTL_HOME: join(f.root, 'alternate-root') })
  })
  assert.equal(result.source, 'stridectl_sandbox')
  assert.equal(result.realPath, target)
})

test('PATH search is left-to-right and ignores empty segments', (t) => {
  const f = fixture(t)
  const first = f.bin('first/opencode')
  f.bin('second/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ PATH: [join(f.root, 'first'), '', join(f.root, 'second')].join(delimiter) })
  })
  assert.equal(result.realPath, first)
  assert.equal(result.source, 'path')
})

test('broken PATH symlink is skipped with structured diagnostic', (t) => {
  const f = fixture(t)
  const dir = join(f.root, 'broken')
  mkdirSync(dir)
  symlinkSync(join(f.root, 'missing-target'), join(dir, 'opencode'))
  const result = resolveOpenCodeBin({ env: f.env({ PATH: dir }) })
  assert.equal(result.ok, false)
  assert.equal(result.skipped[0].status, 'broken_or_loop')
})

test('caller script canonical path is rejected as a self-reference', (t) => {
  const f = fixture(t)
  const caller = f.bin('caller/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ PATH: join(f.root, 'caller') }),
    callerPath: caller
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'self_referential_wrapper')
  assert.equal(result.skipped[0].status, 'self_referential_wrapper')
})


test('later valid PATH candidate resolves after self-referential wrapper is skipped', (t) => {
  const f = fixture(t)
  const wrapperDir = join(f.root, 'wrapper')
  mkdirSync(wrapperDir)
  const wrapper = f.bin('wrapper/opencode', '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"\n')
  const valid = f.bin('later-valid/opencode')
  const result = resolveOpenCodeBin({
    env: f.env({ PATH: [wrapperDir, join(f.root, 'later-valid')].join(delimiter) })
  })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'path')
  assert.equal(result.realPath, valid)
  assert.deepEqual(result.skipped, [
    { candidate: wrapper, realPath: wrapper, status: 'self_referential_wrapper' }
  ])
  assert.deepEqual(result.checked, [
    { candidate: join(f.home, '.stridectl', 'bin', 'opencode'), source: 'stridectl_sandbox' },
    { candidate: wrapper, source: 'path' },
    { candidate: valid, source: 'path' }
  ])
})

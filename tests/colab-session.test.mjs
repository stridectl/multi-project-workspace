import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'colab-session.mjs')

// Fake `colab` executable: records argv (NUL-separated, one record per run) and
// optionally emits stderr / exits with a chosen code. No network, no real colab.
const MOCK_COLAB = [
  '#!/usr/bin/env bash',
  'printf "%s\\0" "$@" > "$COLAB_MOCK_LOG"',
  'printf "%s" "${COLAB_MOCK_STDERR:-}" >&2',
  'exit "${COLAB_MOCK_EXIT:-0}"',
  ''
].join('\n')

function parseArgs(raw) {
  const parts = raw.split('\0')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts
}

function createMockColab(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-session-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  fs.writeFileSync(path.join(dir, 'colab'), MOCK_COLAB, { mode: 0o755 })

  let runCount = 0
  function run(args = [], { session = '', exitCode = 0, stderr = '' } = {}) {
    const log = path.join(dir, `argv-${runCount++}.log`)
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}`,
        COLAB_MOCK_LOG: log,
        COLAB_MOCK_EXIT: String(exitCode),
        COLAB_MOCK_STDERR: stderr,
        COLAB_AI_SESSION: session,
      },
    })
    const argv = fs.existsSync(log) ? parseArgs(fs.readFileSync(log, 'utf8')) : null
    return { result, argv }
  }

  return { run, dir }
}

describe('scripts/colab-session.mjs / argument mapping', () => {
  test('status (and no argument) calls `colab sessions` with no session flag', (t) => {
    const { run } = createMockColab(t)

    for (const args of [['status'], []]) {
      const { result, argv } = run(args)
      assert.equal(result.status, 0, `args ${JSON.stringify(args)} exited ${result.status}: ${result.stderr}`)
      assert.deepEqual(argv, ['sessions'])
    }
  })

  test('status ignores an explicit session argument', (t) => {
    const { run } = createMockColab(t)
    const { result, argv } = run(['status', 'ignored-session'])

    assert.equal(result.status, 0)
    assert.deepEqual(argv, ['sessions'])
  })

  test('sessions and list are aliases for status', (t) => {
    const { run } = createMockColab(t)

    for (const action of ['sessions', 'list']) {
      const { result, argv } = run([action])
      assert.equal(result.status, 0)
      assert.deepEqual(argv, ['sessions'])
    }
  })
})

describe('scripts/colab-session.mjs / stop', () => {
  test('stop uses COLAB_AI_SESSION when no session is given', (t) => {
    const { run } = createMockColab(t)
    const { result, argv } = run(['stop'], { session: 'env-session' })

    assert.equal(result.status, 0)
    assert.deepEqual(argv, ['stop', '-s', 'env-session'])
  })

  test('stop prefers an explicit session over COLAB_AI_SESSION', (t) => {
    const { run } = createMockColab(t)
    const { argv } = run(['stop', 'cli-session'], { session: 'env-session' })

    assert.deepEqual(argv, ['stop', '-s', 'cli-session'])
  })

  test('stop defaults to workspace-qwen when neither is provided', (t) => {
    const { run } = createMockColab(t)
    const { argv } = run(['stop'], { session: '' })

    assert.deepEqual(argv, ['stop', '-s', 'workspace-qwen'])
  })

  test('stop forwards a session containing spaces as one argument', (t) => {
    const { run } = createMockColab(t)
    const { argv } = run(['stop', 'team session'], { session: 'ignored' })

    assert.deepEqual(argv, ['stop', '-s', 'team session'])
  })

  test('stop forwards a flag-like session as a value after -s', (t) => {
    const { run } = createMockColab(t)
    const { argv } = run(['stop', '--all'], { session: '' })

    assert.deepEqual(argv, ['stop', '-s', '--all'])
  })
})

describe('scripts/colab-session.mjs / failure and passthrough', () => {
  test('unknown actions exit 2 with usage and never call colab', (t) => {
    const { run } = createMockColab(t)
    const { result, argv } = run(['frobnicate'])

    assert.equal(result.status, 2)
    assert.match(result.stderr, /Usage: .*colab \[status\|stop\] \[session\]/)
    assert.equal(argv, null)
  })

  test('exits 1 when colab is not installed', () => {
    const result = spawnSync(process.execPath, [SCRIPT, 'status'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PATH: '' },
    })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /Could not run colab:/)
  })

  test('propagates the colab exit code and stderr', (t) => {
    const { run } = createMockColab(t)
    const { result, argv } = run(['status'], { exitCode: 7, stderr: 'mock failure\n' })

    assert.equal(result.status, 7)
    assert.match(result.stderr, /mock failure/)
    assert.deepEqual(argv, ['sessions'])
  })
})

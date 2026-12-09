import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = resolve(ROOT_DIR, 'scripts/opencode-console.mjs')

// The CLI shells out to `opencode models` and `agy models`, so every test
// installs small stand-in executables on PATH and inspects the printed roster.
// Nothing here touches the network, the real CLIs, or the workspace database.
function fakeSource({ stdout = '', stderr = '', exitCode = 0 } = {}) {
  const code = Number(exitCode)
  return [
    '#!/usr/bin/env node',
    "import { writeFileSync } from 'node:fs'",
    'const argv = process.argv.slice(2)',
    'if (process.env.FAKE_LOG) writeFileSync(process.env.FAKE_LOG, JSON.stringify(argv))',
    `process.stderr.write(${JSON.stringify(stderr)})`,
    `if (${code} !== 0) process.exit(${code})`,
    `process.stdout.write(${JSON.stringify(stdout)})`,
    ''
  ].join('\n')
}

describe('opencode-console.mjs CLI', () => {
  const binDir = mkdtempSync(join(tmpdir(), 'opencode-console-bin-'))
  const emptyBinDir = mkdtempSync(join(tmpdir(), 'opencode-console-empty-bin-'))
  // The stand-ins use a node shebang, so an otherwise empty PATH still needs a node.
  symlinkSync(process.execPath, join(emptyBinDir, 'node'))

  after(() => {
    rmSync(binDir, { recursive: true, force: true })
    rmSync(emptyBinDir, { recursive: true, force: true })
  })

  function writeFake(name, options = {}) {
    const file = join(binDir, name)
    writeFileSync(file, fakeSource(options))
    chmodSync(file, 0o755)
  }

  function run(args, { opencode = {}, agy = {}, logPath, path: pathOverride } = {}) {
    writeFake('opencode', opencode)
    writeFake('agy', agy)
    const env = {
      ...process.env,
      PATH: pathOverride ?? `${binDir}:${process.env.PATH}`
    }
    if (logPath) env.FAKE_LOG = logPath
    return spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env,
      timeout: 20_000
    })
  }

  test('list prints one indented line per model and drops blank lines', () => {
    const result = run(['list'], {
      opencode: { stdout: '  model-a  \n\n  model-b \n\n' }
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '  model-a\n  model-b\n')
    assert.equal(result.stderr, '')
  })

  test('no arguments defaults to the flat list', () => {
    const result = run([], { opencode: { stdout: 'model-a\nmodel-b\n' } })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '  model-a\n  model-b\n')
    assert.ok(!result.stdout.includes('providers ('), 'default should not group')
  })

  test('groups models under the four console providers plus the built-in opencode provider', () => {
    const result = run(['providers'], {
      opencode: {
        stdout: [
          'console-google/gemini-2.5-pro',
          'console-groq/llama-3.3-70b',
          'openai/gpt-4o',
          'opencode/deepseek-chat'
        ].join('\n')
      }
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      [
        'OpenCode 4+1 providers (4 models across 6 providers):',
        '  [console-google] (1)',
        '    console-google/gemini-2.5-pro',
        '  [console-groq] (1)',
        '    console-groq/llama-3.3-70b',
        '  [console-nvidia] (0)',
        '  [console-openrouter] (0)',
        '  [opencode] (1)',
        '    opencode/deepseek-chat',
        '  [openai] (1)',
        '    openai/gpt-4o',
        ''
      ].join('\n')
    )
  })

  test('always prints all five canonical providers, including empty ones', () => {
    const result = run(['providers'], { opencode: { stdout: 'deepseek-chat\n' } })

    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trimEnd().split('\n')
    assert.equal(lines[0], 'OpenCode 4+1 providers (1 models across 5 providers):')

    const groups = lines
      .filter((line) => line.startsWith('  ['))
      .map((line) => line.match(/^  \[([^\]]+)\] \((\d+)\)$/))
    assert.deepEqual(
      groups.map((match) => [match[1], Number(match[2])]),
      [
        ['console-google', 0],
        ['console-groq', 0],
        ['console-nvidia', 0],
        ['console-openrouter', 0],
        ['opencode', 1]
      ]
    )
  })

  test('models without a provider prefix belong to the built-in opencode group', () => {
    const result = run(['providers'], {
      opencode: { stdout: 'deepseek-chat\nopencode/deepseek-chat\n' }
    })

    assert.equal(result.status, 0, result.stderr)
    const groupStart = result.stdout.indexOf('  [opencode] (2)')
    assert.ok(groupStart >= 0, result.stdout)
    const group = result.stdout.slice(groupStart).split('\n').slice(1, 3)
    assert.deepEqual(group, ['    deepseek-chat', '    opencode/deepseek-chat'])
  })

  test('agy listing strips ANSI escapes, skips blanks and malformed lines, and keeps labels', () => {
    const result = run(['--agy'], {
      agy: {
        stdout:
          '\x1b[38;5;242mgemini-2.5-pro\tGoogle Gemini Pro\x1b[0m\n' +
          'claude-sonnet-4-1\tThinking model\n' +
          '\n' +
          'not an id\n' +
          'claude-opus-4-5\n'
      }
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      [
        'Antigravity (agy) models (3):',
        '  gemini-2.5-pro\tGoogle Gemini Pro',
        '  claude-sonnet-4-1\tThinking model',
        '  claude-opus-4-5',
        ''
      ].join('\n')
    )
  })

  // Known defect, left unfixed because scripts/opencode-console.mjs is outside
  // this task's allowlist: `rawLine.split('\r').pop()` returns the empty tail
  // for CRLF input, so the line is dropped instead of being trimmed. This
  // pins the current behavior; fix the script and flip this expectation.
  test('agy currently drops CRLF-terminated lines', () => {
    const result = run(['--agy'], {
      agy: { stdout: 'first-model\r\nsecond-model\r\n' }
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Antigravity (agy) models (0):\n')
  })

  test('the agy positional argument behaves like --agy and does not query opencode', () => {
    const agy = { stdout: 'one-model\n' }
    const positional = run(['agy'], { agy })
    const flag = run(['--agy'], { agy })

    assert.equal(positional.status, 0, positional.stderr)
    assert.equal(flag.status, 0, flag.stderr)
    assert.equal(positional.stdout, flag.stdout)
    assert.equal(positional.stdout, 'Antigravity (agy) models (1):\n  one-model\n')
  })

  test('invokes each CLI once with only the models argument', (t) => {
    const logDir = mkdtempSync(join(tmpdir(), 'opencode-console-log-'))
    t.after(() => rmSync(logDir, { recursive: true, force: true }))
    const opencodeLogPath = join(logDir, 'opencode.json')
    const agyLogPath = join(logDir, 'agy.json')

    const listResult = run(['list'], {
      opencode: { stdout: 'only/model\n' },
      logPath: opencodeLogPath
    })
    assert.equal(listResult.status, 0, listResult.stderr)
    assert.deepEqual(JSON.parse(readFileSync(opencodeLogPath, 'utf8')), ['models'])
    assert.ok(!existsSync(agyLogPath), 'agy must not be queried for opencode listing')

    const agyResult = run(['--agy'], {
      agy: { stdout: 'only/model\n' },
      logPath: agyLogPath
    })
    assert.equal(agyResult.status, 0, agyResult.stderr)
    assert.deepEqual(JSON.parse(readFileSync(agyLogPath, 'utf8')), ['models'])
  })

  test('exits 1 with a clear error when either CLI fails, forwarding its stderr', () => {
    const opencodeFailure = run(['list'], {
      opencode: { stderr: 'opencode kaboom\n', exitCode: 3 }
    })
    assert.equal(opencodeFailure.status, 1)
    assert.equal(opencodeFailure.stdout, '')
    assert.match(opencodeFailure.stderr, /Error: Failed to list models via opencode CLI/)
    assert.match(opencodeFailure.stderr, /opencode kaboom/)

    const agyFailure = run(['--agy'], { agy: { stderr: 'agy kaboom\n', exitCode: 2 } })
    assert.equal(agyFailure.status, 1)
    assert.match(agyFailure.stderr, /Error: Failed to list models via agy CLI/)
    assert.match(agyFailure.stderr, /agy kaboom/)
  })

  test('reports a missing CLI instead of silently returning an empty roster', () => {
    const result = run([], { path: emptyBinDir })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /Error: spawn opencode ENOENT/)
  })

  test('ignores a failing agy CLI when only opencode models were requested', () => {
    const result = run(['list'], {
      opencode: { stdout: 'only/model\n' },
      agy: { exitCode: 1 }
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '  only/model\n')
  })
})

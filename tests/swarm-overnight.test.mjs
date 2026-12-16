// Objective: exercise the overnight CLI's safe entry paths with isolated state.
// The runner is imported with temporary state paths and never receives --execute.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/swarm-overnight.mjs')
let invocation = 0

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'swarm-overnight-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const stateRoot = join(home, 'state')
  const stateDir = join(stateRoot, 'overnight')
  const queueDir = join(home, 'queue')
  const casesDir = join(home, 'cases')
  const sessionsDir = join(home, 'sessions')
  const registry = join(sessionsDir, 'swarm-sessions.json')
  mkdirSync(queueDir, { recursive: true })
  mkdirSync(casesDir, { recursive: true })
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(registry, '{"sessions":[]}\n')
  return { home, stateRoot, stateDir, queueDir, casesDir, sessionsDir, registry }
}

async function invokeCli(box, args) {
  const savedArgv = process.argv
  const savedWrite = process.stdout.write
  const savedExit = process.exit
  const envKeys = ['HOME', 'SWARM_STATE_DIR', 'SWARM_STATE_ROOT', 'SWARM_STATE_LAYOUT', 'SWARM_BOARD_DB', 'SWARM_ORCHESTRATOR_LEASE_PARENT']
  const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  let stdout = ''
  let exitCode = null

  process.argv = [process.execPath, SCRIPT, ...args]
  process.env.HOME = box.home
  process.env.SWARM_STATE_DIR = box.stateRoot
  for (const key of ['SWARM_STATE_ROOT', 'SWARM_STATE_LAYOUT', 'SWARM_BOARD_DB', 'SWARM_ORCHESTRATOR_LEASE_PARENT']) {
    delete process.env[key]
  }
  process.stdout.write = function (chunk, encoding, callback) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk)
    if (text.startsWith('Usage: node scripts/swarm-overnight.mjs') || text.startsWith('{\n')) {
      stdout += text
      if (typeof encoding === 'function') encoding()
      else if (typeof callback === 'function') callback()
      return true
    }
    return savedWrite.call(process.stdout, chunk, encoding, callback)
  }
  process.exit = (code = 0) => {
    exitCode = code
    const error = new Error('test_intercepted_process_exit')
    error.code = 'TEST_PROCESS_EXIT'
    throw error
  }

  try {
    await import(pathToFileURL(SCRIPT).href + '?test=' + (++invocation))
  } catch (error) {
    if (error?.code !== 'TEST_PROCESS_EXIT') throw error
  } finally {
    process.argv = savedArgv
    process.stdout.write = savedWrite
    process.exit = savedExit
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }
  return { stdout, exitCode }
}

function baseArgs(box) {
  return [
    '--state-root', box.stateRoot,
    '--state-dir', box.stateDir,
    '--quota-ledger-dir', join(box.stateRoot, 'quota'),
    '--queue-dir', box.queueDir,
    '--case-dir', box.casesDir,
    '--registry', box.registry,
    '--sessions-dir', box.sessionsDir,
    '--max-ticks', '1',
    '--max-minutes', '1',
    '--no-lesson-sync',
    '--no-auto-compact',
    '--no-self-improve',
    '--dry-run',
    '--json'
  ]
}

describe('swarm-overnight CLI', () => {
  test('help exits without creating state', async (t) => {
    const box = sandbox(t)
    const result = await invokeCli(box, ['--help'])
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout, /--execute\s+Run live bounded queue ticks/)
    assert.equal(existsSync(box.stateDir), false)
  })

  test('default safe run writes a dry-run report under the supplied state root', async (t) => {
    const box = sandbox(t)
    const result = await invokeCli(box, baseArgs(box))
    const output = JSON.parse(result.stdout)
    assert.equal(output.mode, 'dry-run')
    assert.equal(output.paths.stateRoot, box.stateRoot)
    assert.ok(existsSync(output.reportPath))
    assert.equal(existsSync(join(box.stateRoot, 'quota', 'pool-calls-5h.jsonl')), false)
    assert.equal(existsSync(join(box.home, '.local', 'state', 'curl-ai-bridge')), false)
    const report = JSON.parse(readFileSync(output.reportPath, 'utf8'))
    assert.equal(report.mode, 'dry-run')
    assert.equal(report.ticksExecuted, output.ticksExecuted)
  })

  test('kill switch stops before a tick and still reports the reason', async (t) => {
    const box = sandbox(t)
    mkdirSync(box.stateDir, { recursive: true })
    writeFileSync(join(box.stateDir, 'STOP_SWARM'), 'operator stop\n')
    const result = await invokeCli(box, baseArgs(box))
    const output = JSON.parse(result.stdout)
    assert.equal(output.stopReason, 'kill_switch_present')
    assert.equal(output.ticksExecuted, 0)
    assert.equal(existsSync(join(box.stateDir, 'STOP_SWARM')), true)
  })

  test('unknown flag exits 2 with "Unknown option" and --help still wins', (t) => {
    const box = sandbox(t)
    const res = spawnSync(process.execPath, [SCRIPT, ...baseArgs(box), '--gateway', 'x'], { encoding: 'utf8' })
    assert.equal(res.status, 2)
    assert.equal(res.stderr.trim(), 'Unknown option: --gateway')
    const help = spawnSync(process.execPath, [SCRIPT, '--help', '--gateway', 'x'], { encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.match(help.stdout, /^Usage: node scripts\/swarm-overnight\.mjs \[options\]/m)
  })

  test('known flags still parse in dry-run (value flags followed by bools)', async (t) => {
    const box = sandbox(t)
    const result = await invokeCli(box, [
      '--state-root', box.stateRoot,
      '--state-dir', box.stateDir,
      '--quota-ledger-dir', join(box.stateRoot, 'quota'),
      '--queue-dir', box.queueDir,
      '--case-dir', box.casesDir,
      '--registry', box.registry,
      '--sessions-dir', box.sessionsDir,
      '--max-ticks', '1',
      '--max-minutes', '1',
      '--tick-interval-sec', '0',
      '--no-lesson-sync',
      '--no-auto-compact',
      '--no-self-improve',
      '--dry-run',
      '--json'
    ])
    assert.ok(result.stdout.startsWith('{\n'), result.stdout.slice(0, 200))
    const output = JSON.parse(result.stdout)
    assert.equal(output.mode, 'dry-run')
  })
})

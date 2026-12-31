/**
 * Unit tests for scripts/swarm-overnight.mjs (SP-010 unattended/overnight runner).
 *
 * The script is a flat CLI: it exports nothing and has no test seams, so importing
 * it would start the tick loop and call process.exit(). It is covered in two
 * layers:
 *
 *   1. CLI behaviour as a real subprocess in per-test temporary directories,
 *      always --dry-run (or --execute with an empty/unroutable queue so the
 *      swarm-queue-run child is never spawned) and always with
 *      --no-lesson-sync/--no-auto-compact so no other real swarm CLI runs.
 *   2. The exported helpers in apps/api/src/toolchain/dispatch/ that the script
 *      delegates to, plus the resource gate and lock modules it relies on.
 *
 * No network access, no real swarm CLIs, and no writes outside temp dirs.
 */

import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  FIVE_HOURS_MS,
  checkPoolFiveHourAdmission,
  countPoolCallsInWindow,
  captureSelfImprovementLessons,
  evaluateChildExit,
  resolveChildFailureReason,
  evaluateOvernightGuard,
  killSwitchPath,
  ledgerLockPath,
  ledgerPath,
  recordPoolCall,
  resolveTaskQuotaPool,
  spawnWithGroupTimeout,
  writeOvernightReport,
  classifyReadinessPoolBlock
} from '../apps/api/src/toolchain/dispatch/overnight-supervisor.js'
import {
  DEFAULT_GATE_CONFIG,
  evaluateResourceGate,
  resolveGateConfig
} from '../apps/api/src/toolchain/dispatch/resource-gate.js'
import { acquireOrchestratorLock } from '../scripts/swarm-orchestrator-lock.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SCRIPT = join(REPO_ROOT, 'scripts', 'swarm-overnight.mjs')
const DEFAULT_POOL = 'opencode-console-opencode'
const NOW = Date.parse('2026-03-01T12:00:00.000Z')

// The unit tests must not inherit a canonical layout or an ambient state root:
// both would move ledger/lock paths out from under the temp directories.
const savedEnv = {
  SWARM_STATE_DIR: process.env.SWARM_STATE_DIR,
  SWARM_STATE_LAYOUT: process.env.SWARM_STATE_LAYOUT
}
before(() => {
  delete process.env.SWARM_STATE_DIR
  process.env.SWARM_STATE_LAYOUT = 'legacy'
})
after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function makeTask(overrides = {}) {
  const { taskId = 'T1', pinned = null, jobs, ...rest } = overrides
  return {
    taskId,
    state: 'queued',
    priority: 'P2',
    blocker: false,
    unblocksCount: 0,
    costTier: 'daily',
    maxReplans: 2,
    replanCount: 0,
    pinned,
    jobs: jobs ?? [
      {
        id: 'j1',
        type: 'plan',
        status: 'pending',
        attempts: 0,
        timeoutMs: 60_000,
        result: {},
        verdict: null,
        reason: null,
        reviewedAt: null
      }
    ],
    queue: { revision: 0 },
    ...rest
  }
}

function writeTask(dir, task) {
  mkdirSync(dir, { recursive: true })
  const resolved = {
    ...task,
    queue: {
      ...(task.queue ?? {}),
      path: join(dir, `${task.taskId}.json`),
      revision: task.queue?.revision ?? 0
    }
  }
  writeFileSync(join(dir, `${task.taskId}.json`), `${JSON.stringify(resolved, null, 2)}\n`)
  return resolved
}

function sess(quotaPool, overrides = {}) {
  return { compositeKey: `${quotaPool}:1`, quotaPool, status: 'idle', model: 'test-model', ...overrides }
}

function makeRegistry(sessions, extra = {}) {
  return { sessions, quotaObservations: [], ...extra }
}

function writeRegistry(dir, registry) {
  const path = join(dir, 'registry.json')
  writeFileSync(path, `${JSON.stringify(registry, null, 2)}\n`)
  return path
}

/**
 * Run the overnight CLI against a fresh workspace. Dry-run by default; the
 * lesson sync and session compactor are disabled so the only process spawned
 * is the script under test (and, in execute tests, no queue-runner child).
 */
function runCli(
  t,
  {
    workspace,
    args = [],
    env = {},
    mode = 'dry-run',
    json = true,
    autoCompact = false,
    overrides = true,
    timeout = 30_000
  } = {}
) {
  assert.ok(workspace, 'runCli requires a workspace directory')
  const stateDir = join(workspace, 'state', 'overnight')
  const queueDir = join(workspace, 'queue')
  const ledgerDir = join(workspace, 'ledger')
  const argv = [
    mode === 'execute' ? '--execute' : '--dry-run',
    '--no-lesson-sync',
    ...(autoCompact ? [] : ['--no-auto-compact']),
    ...(json ? ['--json'] : []),
    ...(overrides ? ['--state-dir', stateDir, '--quota-ledger-dir', ledgerDir] : []),
    '--queue-dir', queueDir,
    '--tick-interval-sec', '0',
    ...args
  ]
  const result = spawnSync(process.execPath, [SCRIPT, ...argv], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      SWARM_STATE_DIR: join(workspace, 'state'),
      SWARM_STATE_LAYOUT: 'legacy',
      // Happy paths must not defer on the host's real load/memory; the
      // resource-gate test overrides these explicitly.
      DISPATCH_MIN_FREE_MEMORY_MB: '0',
      DISPATCH_MAX_LOAD_RATIO: '1000000',
      ...env
    }
  })
  assert.equal(result.error, undefined, `spawn failed: ${result.error?.message}`)
  const parsed = safeJson(result.stdout)
  const reportPath = overrides
    ? parsed?.reportPath ?? join(stateDir, 'overnight-report.json')
    : join(workspace, 'state', 'overnight', 'overnight-report.json')
  let report = null
  if (existsSync(reportPath)) {
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'))
    } catch {
      report = null
    }
  }
  return {
    workspace,
    stateDir,
    queueDir,
    ledgerDir,
    reportPath,
    result,
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
    json: parsed,
    report
  }
}

function assertAtomicReport(file) {
  const stat = statSync(file)
  assert.equal(stat.mode & 0o777, 0o600, 'report must be owner-only')
  assert.equal((statSync(dirname(file)).mode & 0o077), 0, 'report directory must not be group/world accessible')
  const leftovers = readdirSync(dirname(file)).filter((name) => name.endsWith('.tmp-'))
  assert.deepEqual(leftovers, [], 'no temp report fragments may remain')
}

describe('swarm-overnight.mjs CLI (temporary directories, no real CLIs)', () => {
  test('--help prints usage and exits 0 without writing state', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-help-')
    const res = runCli(t, { workspace, args: ['--help'] })
    assert.equal(res.status, 0)
    assert.match(res.stdout, /^Usage: node scripts\/swarm-overnight\.mjs \[options\]/)
    assert.match(res.stdout, /--max-ticks <n>/)
    assert.match(res.stdout, /--execute/)
    assert.equal(existsSync(join(workspace, 'state')), false)
    assert.equal(existsSync(join(workspace, 'queue')), false)
  })

  test('dry run on an empty queue reports queue_idle and writes an atomic 0600 report', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-idle-')
    mkdirSync(join(workspace, 'queue'), { recursive: true })
    const res = runCli(t, { workspace, args: ['--max-ticks', '1'] })

    assert.equal(res.status, 0)
    assert.equal(res.stderr, '')
    assert.equal(res.json.mode, 'dry-run')
    assert.equal(res.json.stopReason, 'queue_idle')
    assert.equal(res.json.ticksExecuted, 1)
    assert.deepEqual(res.json.ticks, [{ tick: 1, status: 'idle', reason: 'no_actionable_tasks' }])
    assert.equal(res.json.consecutiveFailures, 0)
    assert.equal(res.json.autoDiscover, false)
    assert.equal(res.json.fullCycle, false)
    assert.equal(res.json.lessonSyncRan, false)
    assert.deepEqual(res.json.autoCompact, { enabled: false, results: [] })
    assert.deepEqual(res.json.selfImprove, { enabled: true, staleArchived: [], lessonsRecorded: [], errors: [] })
    assert.deepEqual(res.json.queueStats, {
      total: 0,
      queued: 0,
      review_plan: 0,
      zombie: 0,
      ready_to_publish: 0,
      done: 0,
      parked: 0,
      active: 0
    })
    assert.equal(res.json.reportPath, join(res.stateDir, 'overnight-report.json'))
    assert.equal(typeof res.json.elapsedMs, 'number')
    assert.ok(res.json.elapsedMs >= 0)

    assert.ok(res.report, 'report file must exist')
    assert.equal(res.report.stopReason, 'queue_idle')
    assert.equal(res.report.mode, 'dry-run')
    assert.match(res.report.writtenAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    assert.ok(Number.isFinite(Date.parse(res.report.writtenAt)))
    assertAtomicReport(res.reportPath)
  })

  test('dry run ticks each actionable task per tick, stops at max-ticks and writes nothing', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-ticks-')
    const queueDir = join(workspace, 'queue')
    writeTask(queueDir, makeTask({ taskId: 'T1' }))
    const before = readFileSync(join(queueDir, 'T1.json'), 'utf8')

    const res = runCli(t, {
      workspace,
      args: ['--max-ticks', '2', '--quota-ledger-dir', join(workspace, 'ledger')]
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'max_ticks_reached:2/2')
    assert.equal(res.json.ticksExecuted, 2)
    assert.equal(res.json.consecutiveFailures, 0)
    assert.deepEqual(res.json.ticks.map((tick) => tick.status), ['dry_run_ok', 'dry_run_ok'])
    for (const tick of res.json.ticks) {
      assert.equal(tick.taskId, 'T1')
      assert.equal(tick.pool, DEFAULT_POOL)
      assert.equal(tick.requestedPool, null)
      assert.equal(tick.selectedPool, DEFAULT_POOL)
      assert.equal(tick.routingDecision, 'auto_routed')
      assert.equal('exitCode' in tick, false, 'dry-run ticks must not carry a child exit code')
    }
    assert.equal(res.json.paths.stateRoot, join(workspace, 'state'))
    assert.equal(res.json.paths.overnightDir, res.stateDir)
    assert.equal(res.json.paths.queueDir, res.queueDir)

    // Dry runs must be side-effect free: no queue mutation, no ledger writes.
    assert.equal(readFileSync(join(queueDir, 'T1.json'), 'utf8'), before)
    assert.deepEqual(readdirSync(queueDir), ['T1.json'])
    assert.equal(existsSync(join(workspace, 'ledger')), false)
  })

  test('kill switch in the overnight dir stops before any tick and still writes a report', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-kill-')
    const queueDir = join(workspace, 'queue')
    writeTask(queueDir, makeTask({ taskId: 'T1' }))
    const before = readFileSync(join(queueDir, 'T1.json'), 'utf8')
    const overnightDir = join(workspace, 'state', 'overnight')
    mkdirSync(overnightDir, { recursive: true })
    writeFileSync(join(overnightDir, 'STOP_SWARM'), '')

    const res = runCli(t, { workspace, args: ['--max-ticks', '2', '--quota-ledger-dir', join(workspace, 'ledger')] })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'kill_switch_present')
    assert.deepEqual(res.json.ticks, [])
    assert.equal(res.json.ticksExecuted, 0)
    assert.equal(res.json.consecutiveFailures, 0)
    assert.ok(res.report, 'report must still be written when killed before the first tick')
    assert.equal(res.report.stopReason, 'kill_switch_present')
    assert.equal(readFileSync(join(queueDir, 'T1.json'), 'utf8'), before)
  })

  test('resource-gate deferrals increment the breaker and stop the run', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-gate-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))

    const res = runCli(t, {
      workspace,
      args: ['--max-ticks', '5', '--max-failures', '2'],
      env: { DISPATCH_MIN_FREE_MEMORY_MB: '999999999' }
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'circuit_breaker_open:2/2')
    assert.equal(res.json.ok, true)
    assert.equal(res.json.consecutiveFailures, 2)
    assert.deepEqual(res.json.ticks, [
      { tick: 1, status: 'deferred_resource_gate', reason: 'resource_gate_low_memory' },
      { tick: 2, status: 'deferred_resource_gate', reason: 'resource_gate_low_memory' }
    ])
  })

  test('execute mode stops on an unroutable pinned pool without spawning a runner', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-exec-pin-')
    const queueDir = join(workspace, 'queue')
    writeTask(queueDir, makeTask({ taskId: 'T1', pinned: { quotaPool: 'missing-pool' } }))
    const registryPath = writeRegistry(
      workspace,
      makeRegistry([sess('poolA'), sess('poolB')])
    )

    const res = runCli(t, {
      workspace,
      mode: 'execute',
      args: ['--max-ticks', '2', '--registry', registryPath, '--quota-ledger-dir', join(workspace, 'ledger')]
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.mode, 'execute')
    assert.equal(res.json.stopReason, 'blocked_unknown_pinned_pool')
    assert.equal(res.json.ticks.length, 1)
    const tick = res.json.ticks[0]
    assert.deepEqual(
      {
        taskId: tick.taskId,
        pool: tick.pool,
        requestedPool: tick.requestedPool,
        selectedPool: tick.selectedPool,
        routingDecision: tick.routingDecision,
        status: tick.status,
        reason: tick.reason
      },
      {
        taskId: 'T1',
        pool: null,
        requestedPool: 'missing-pool',
        selectedPool: null,
        routingDecision: 'blocked_unknown_pinned_pool',
        status: 'blocked_unknown_pinned_pool',
        reason: 'unknown_pinned_pool:missing-pool'
      }
    )
    assert.equal('exitCode' in tick, false)
    assert.equal(existsSync(join(workspace, 'ledger', 'pool-calls-5h.jsonl')), false)
    assert.equal(existsSync(join(workspace, 'state', 'orchestrator.lock.json')), false, 'lease must be released on exit')
  })

  test('execute mode with an empty queue completes and releases its orchestrator lease', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-exec-idle-')
    mkdirSync(join(workspace, 'queue'), { recursive: true })

    const res = runCli(t, {
      workspace,
      mode: 'execute',
      args: ['--max-ticks', '2', '--quota-ledger-dir', join(workspace, 'ledger')]
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.mode, 'execute')
    assert.equal(res.json.stopReason, 'queue_idle')
    assert.deepEqual(res.json.ticks, [{ tick: 1, status: 'idle', reason: 'no_actionable_tasks' }])
    assert.equal(existsSync(join(workspace, 'state', 'orchestrator.lock.json')), false)
    assert.equal(existsSync(join(workspace, 'ledger', 'quota-ledger.lock.json')), false)
  })

  test('execute mode exits 3 without preempting a live orchestrator lease', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-exec-lock-')
    mkdirSync(join(workspace, 'state'), { recursive: true })
    mkdirSync(join(workspace, 'queue'), { recursive: true })
    const lock = acquireOrchestratorLock({
      stateDir: join(workspace, 'state'),
      runId: 'other-run',
      resource: 'orchestrator',
      holder: 'other-operator',
      auditDir: join(workspace, 'state')
    })
    assert.equal(lock.ok, true)

    const res = runCli(t, {
      workspace,
      mode: 'execute',
      args: ['--max-ticks', '1', '--quota-ledger-dir', join(workspace, 'ledger')]
    })

    assert.equal(res.status, 3)
    assert.match(res.stderr, /orchestrator held by other-operator runId=other-run/)
    assert.equal(existsSync(res.reportPath), false, 'no report should be written when the run refuses to start')
    const after = JSON.parse(readFileSync(join(workspace, 'state', 'orchestrator.lock.json'), 'utf8'))
    assert.equal(after.runId, 'other-run', 'live lease must not be preempted')
    assert.equal(after.holder, 'other-operator')
  })

  test('malformed registry JSON falls back to the neutral default pool', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-bad-registry-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))
    const registryPath = join(workspace, 'registry.json')
    writeFileSync(registryPath, '{ not json')

    const res = runCli(t, { workspace, args: ['--max-ticks', '1', '--registry', registryPath] })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'max_ticks_reached:1/1')
    assert.equal(res.json.ticks.length, 1)
    assert.equal(res.json.ticks[0].status, 'dry_run_ok')
    assert.equal(res.json.ticks[0].pool, DEFAULT_POOL)
    assert.equal(res.json.ticks[0].routingDecision, 'auto_routed')
  })

  test('a pinned pool in cooldown is deferred and stops the run', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-cooldown-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T2', pinned: { quotaPool: 'poolA' } }))
    const registryPath = writeRegistry(
      workspace,
      makeRegistry([
        sess('poolA', { cooldownUntil: new Date(Date.now() + 3_600_000).toISOString() }),
        sess('poolB')
      ])
    )

    const res = runCli(t, { workspace, args: ['--max-ticks', '1', '--registry', registryPath] })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'deferred_unavailable_pinned_pool')
    assert.equal(res.json.ticks.length, 1)
    assert.equal(res.json.ticks[0].status, 'deferred_unavailable_pinned_pool')
    assert.equal(res.json.ticks[0].requestedPool, 'poolA')
    assert.equal(res.json.ticks[0].selectedPool, null)
    assert.equal(res.json.ticks[0].reason, 'unavailable_pinned_pool:poolA')
    assert.equal('exitCode' in res.json.ticks[0], false)
  })

  test('auto rotation picks a different eligible pool on each tick', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-rotation-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))
    const registryPath = writeRegistry(workspace, makeRegistry([sess('poolA'), sess('poolB')]))

    const res = runCli(t, {
      workspace,
      args: ['--max-ticks', '2', '--registry', registryPath]
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'max_ticks_reached:2/2')
    assert.deepEqual(res.json.ticks.map((tick) => tick.pool), ['poolA', 'poolB'])
    assert.deepEqual(res.json.ticks.map((tick) => tick.routingDecision), ['auto_round_robin', 'auto_round_robin'])
    assert.equal(res.json.ticks[0].requestedPool, null)
  })

  test('max-ticks boundary is inclusive: one tick then stop', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-max-1-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'] })

    assert.equal(res.status, 0)
    assert.equal(res.json.ticks.length, 1)
    assert.equal(res.json.stopReason, 'max_ticks_reached:1/1')
  })

  test('a queue with only a zombie task is idle and reports the zombie count', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-zombie-')
    writeTask(join(workspace, 'queue'), makeTask({
      taskId: 'T3',
      jobs: [
        {
          id: 'j1',
          type: 'plan',
          status: 'failed',
          attempts: 1,
          timeoutMs: 60_000,
          result: {},
          verdict: null,
          reason: 'boom',
          reviewedAt: null
        }
      ]
    }))

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'] })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'queue_idle')
    assert.deepEqual(res.json.ticks, [{ tick: 1, status: 'idle', reason: 'no_actionable_tasks' }])
    assert.equal(res.json.queueStats.total, 1)
    assert.equal(res.json.queueStats.zombie, 1)
    assert.equal(res.json.queueStats.active, 1)
  })

  test('a missing queue directory is treated as empty', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-noqueue-')

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'] })

    assert.equal(res.status, 0)
    assert.equal(res.json.stopReason, 'queue_idle')
    assert.equal(res.json.queueStats.total, 0)
  })

  test('human-readable output names the stop reason and report path', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-human-')
    mkdirSync(join(workspace, 'queue'), { recursive: true })

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'], json: false })

    assert.equal(res.status, 0)
    assert.equal(res.stderr, '')
    assert.equal(
      res.stdout.trim(),
      `overnight (dry-run): queue_idle after 1 tick(s) -> ${res.reportPath}`
    )
    assert.ok(res.report, 'report must still be written in human-readable mode')
    assert.equal(res.report.stopReason, 'queue_idle')
  })

  test('quota-ledger-dir override is reported and stays separate from the report directory', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-ledger-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))
    const ledgerDir = join(workspace, 'ledger')

    const res = runCli(t, {
      workspace,
      args: ['--max-ticks', '1', '--quota-ledger-dir', ledgerDir]
    })

    assert.equal(res.status, 0)
    assert.equal(res.json.paths.quotaLedgerDir, ledgerDir)
    assert.equal(res.json.paths.overnightDir, res.stateDir)
    assert.equal(res.json.paths.queueDir, res.queueDir)
    assert.equal(res.json.paths.stateRoot, join(workspace, 'state'))
    assert.equal(existsSync(join(ledgerDir, 'pool-calls-5h.jsonl')), false)
  })

  test('default paths resolve under SWARM_STATE_DIR/overnight when no overrides are given', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-defaults-')
    const queueDir = join(workspace, 'queue')
    writeTask(queueDir, makeTask({ taskId: 'T1' }))

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'], overrides: false })

    assert.equal(res.status, 0)
    assert.equal(res.reportPath, join(workspace, 'state', 'overnight', 'overnight-report.json'))
    assert.ok(res.report, 'default report path must exist')
    assert.equal(res.json.paths.stateRoot, join(workspace, 'state'))
    assert.equal(res.json.paths.overnightDir, join(workspace, 'state', 'overnight'))
    assert.equal(res.json.paths.quotaLedgerDir, join(workspace, 'state', 'overnight'))
    assert.equal(res.json.paths.queueDir, queueDir)
    assert.equal(res.json.ticks[0].status, 'dry_run_ok')
  })

  test('full-cycle in dry-run does not run case-solve/measure and records no phases', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-fullcycle-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))

    const res = runCli(t, { workspace, args: ['--full-cycle', '--max-ticks', '1'] })

    assert.equal(res.status, 0)
    assert.equal(res.json.fullCycle, true)
    assert.equal(res.json.autoDiscover, true)
    assert.equal(res.json.fullCyclePhases, undefined)
    assert.equal(res.json.ticks.length, 1)
    assert.equal(res.json.ticks[0].status, 'dry_run_ok')
  })

  test('auto-compact enabled with a missing sessions dir records empty results', (t) => {
    const workspace = tmpDir(t, 'swarm-overnight-compact-')
    writeTask(join(workspace, 'queue'), makeTask({ taskId: 'T1' }))

    const res = runCli(t, { workspace, args: ['--max-ticks', '1'], autoCompact: true })

    assert.equal(res.status, 0)
    assert.equal(res.json.autoCompact.enabled, true)
    assert.deepEqual(res.json.autoCompact.results, [])
  })
})

describe('evaluateOvernightGuard', () => {
  function guardState(t) {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-guard-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }

  test('allows a run inside every budget', (t) => {
    const stateDir = guardState(t)
    const verdict = evaluateOvernightGuard({
      stateDir,
      startedAtMs: NOW - 60_000,
      nowMs: NOW,
      ticksCompleted: 0,
      maxTicks: 10,
      maxDurationMs: 8 * 60 * 60 * 1000,
      consecutiveFailures: 0,
      maxConsecutiveFailures: 3
    })
    assert.deepEqual(verdict, { continue: true, reason: 'ok' })
  })

  test('kill switch wins over every other limit', (t) => {
    const stateDir = guardState(t)
    writeFileSync(join(stateDir, 'STOP_SWARM'), '')
    const verdict = evaluateOvernightGuard({
      stateDir,
      startedAtMs: NOW - (8 * 60 * 60 * 1000) - 1000,
      nowMs: NOW,
      ticksCompleted: 999,
      maxTicks: 10,
      maxDurationMs: 8 * 60 * 60 * 1000,
      consecutiveFailures: 99,
      maxConsecutiveFailures: 3
    })
    assert.deepEqual(verdict, { continue: false, reason: 'kill_switch_present' })
  })

  test('stops at the max-ticks boundary inclusive', (t) => {
    const stateDir = guardState(t)
    const atLimit = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - 60_000, nowMs: NOW, ticksCompleted: 10, maxTicks: 10
    })
    assert.deepEqual(atLimit, { continue: false, reason: 'max_ticks_reached:10/10' })
    const belowLimit = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - 60_000, nowMs: NOW, ticksCompleted: 9, maxTicks: 10
    })
    assert.deepEqual(belowLimit, { continue: true, reason: 'ok' })
  })

  test('stops when the wall-clock budget is exhausted inclusive', (t) => {
    const stateDir = guardState(t)
    const maxDurationMs = 120_000
    const atLimit = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - maxDurationMs, nowMs: NOW, ticksCompleted: 0, maxDurationMs
    })
    assert.deepEqual(atLimit, { continue: false, reason: 'max_duration_reached:120s' })
    const belowLimit = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - maxDurationMs + 1000, nowMs: NOW, ticksCompleted: 0, maxDurationMs
    })
    assert.deepEqual(belowLimit, { continue: true, reason: 'ok' })
  })

  test('stops when the consecutive-failure breaker is open inclusive', (t) => {
    const stateDir = guardState(t)
    const open = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - 60_000, nowMs: NOW, ticksCompleted: 0,
      consecutiveFailures: 3, maxConsecutiveFailures: 3
    })
    assert.deepEqual(open, { continue: false, reason: 'circuit_breaker_open:3/3' })
    const closed = evaluateOvernightGuard({
      stateDir, startedAtMs: NOW - 60_000, nowMs: NOW, ticksCompleted: 0,
      consecutiveFailures: 2, maxConsecutiveFailures: 3
    })
    assert.deepEqual(closed, { continue: true, reason: 'ok' })
  })

  test('zero limits are treated as already exhausted', (t) => {
    const stateDir = guardState(t)
    assert.deepEqual(
      evaluateOvernightGuard({ stateDir, startedAtMs: NOW, nowMs: NOW, ticksCompleted: 0, maxTicks: 0 }),
      { continue: false, reason: 'max_ticks_reached:0/0' }
    )
    assert.deepEqual(
      evaluateOvernightGuard({
        stateDir, startedAtMs: NOW, nowMs: NOW, ticksCompleted: 0,
        consecutiveFailures: 0, maxConsecutiveFailures: 0
      }),
      { continue: false, reason: 'circuit_breaker_open:0/0' }
    )
    assert.deepEqual(
      evaluateOvernightGuard({ stateDir, startedAtMs: NOW, nowMs: NOW, ticksCompleted: 0, maxDurationMs: 0 }),
      { continue: false, reason: 'max_duration_reached:0s' }
    )
  })

  test('defaults are 50 ticks, 8 hours and a breaker of 3', (t) => {
    const stateDir = guardState(t)
    const startedAtMs = NOW - 8 * 60 * 60 * 1000 + 1000
    assert.equal(
      evaluateOvernightGuard({ stateDir, startedAtMs, nowMs: NOW }).continue,
      true
    )
    assert.deepEqual(
      evaluateOvernightGuard({ stateDir, startedAtMs: NOW - 8 * 60 * 60 * 1000, nowMs: NOW }),
      { continue: false, reason: 'max_duration_reached:28800s' }
    )
  })
})

describe('evaluateChildExit', () => {
  test('resolves bounded failure reason from structured child output before stderr', () => {
    assert.equal(resolveChildFailureReason({ stderr: 'fallback' }, { reason: 'worker_timeout' }), 'worker_timeout')
    assert.equal(resolveChildFailureReason({ stderr: 'stderr detail' }, null), 'stderr detail')
    assert.equal(resolveChildFailureReason({ stderr: ` ${'x'.repeat(1200)} ` }, null).length, 1000)
    assert.equal(resolveChildFailureReason({}, null), null)
  })

  test('treats exit 0 with ok JSON as success and parses the payload', () => {
    const result = evaluateChildExit({
      status: 0,
      stdout: JSON.stringify({ ok: true, status: 'ok', taskId: 'T1' })
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.childJson, { ok: true, status: 'ok', taskId: 'T1' })
  })

  test('fails when the child exits 0 but reports ok:false', () => {
    const result = evaluateChildExit({ status: 0, stdout: JSON.stringify({ ok: false, status: 'failed' }) })
    assert.equal(result.ok, false)
    assert.deepEqual(result.childJson, { ok: false, status: 'failed' })
  })

  test('fails when the child exits 0 but reports a deferred/failed status', () => {
    for (const status of ['deferred', 'failed']) {
      const result = evaluateChildExit({ status: 0, stdout: JSON.stringify({ ok: true, status }) })
      assert.equal(result.ok, false, `status ${status} must not count as success`)
    }
  })

  test('fails on any non-zero exit even when stdout says ok', () => {
    const result = evaluateChildExit({ status: 3, stdout: JSON.stringify({ ok: true, status: 'ok' }) })
    assert.equal(result.ok, false)
    assert.deepEqual(result.childJson, { ok: true, status: 'ok' })
  })

  test('accepts plain-text stdout on exit 0 and leaves childJson null', () => {
    const result = evaluateChildExit({ status: 0, stdout: 'not json\n' })
    assert.equal(result.ok, true)
    assert.equal(result.childJson, null)
  })

  test('accepts exit 0 with unparseable stdout and leaves childJson null', () => {
    const result = evaluateChildExit({ status: 0, stdout: '' })
    assert.equal(result.ok, true)
    assert.equal(result.childJson, null)
  })

  test('fails when the process was signalled with no status', () => {
    const result = evaluateChildExit({ status: null, stdout: '' })
    assert.equal(result.ok, false)
  })
})

describe('classifyReadinessPoolBlock', () => {
  const readinessBlocked = (checkIds, pool = 'cline-pi') => ({
    tick: 'readiness_blocked',
    reason: 'readiness_gate_blocked',
    pool,
    readiness: {
      dispatchEligible: false,
      verdict: 'BLOCKED',
      target: { quotaPool: pool },
      checks: checkIds.map((id) => ({ id, state: 'BLOCKED', critical: true, detail: id }))
    }
  })

  test('treats pool/CLI/evidence checks as a pool exclusion', () => {
    const result = classifyReadinessPoolBlock(readinessBlocked([
      'model_fallback_policy',
      'authentication',
      'provider_model_health',
      'quota_freshness'
    ]))
    assert.equal(result.poolBlocked, true)
    assert.deepEqual(result.causes.sort(), ['authentication', 'model_fallback_policy', 'provider_model_health', 'quota_freshness'])
    assert.deepEqual(result.hardChecks, [])
    assert.equal(result.pool, 'cline-pi')
  })

  test('does not treat task/session/workspace/global blockers as pool exclusions', () => {
    const result = classifyReadinessPoolBlock(readinessBlocked(['provider_model_health', 'workspace_identity']))
    assert.equal(result.poolBlocked, false)
    assert.deepEqual(result.hardChecks, ['workspace_identity'])
  })

  test('requires at least one blocked check', () => {
    assert.equal(classifyReadinessPoolBlock({ tick: 'readiness_blocked', reason: 'readiness_gate_blocked', readiness: { checks: [] } }).poolBlocked, false)
  })

  test('ignores non-readiness-blocked children', () => {
    assert.equal(classifyReadinessPoolBlock({ tick: 'failed', reason: 'worker_timeout', readiness: { checks: [] } }).poolBlocked, false)
  })
})

describe('resolveTaskQuotaPool', () => {
  const task = (value = null) => ({ taskId: 'T1', pinned: value?.pinned ?? value })

  test('falls back to the neutral default pool when there is no registry', () => {
    const result = resolveTaskQuotaPool(task())
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'auto_routed')
    assert.equal(result.selectedPool, DEFAULT_POOL)
    assert.equal(result.requestedPool, null)
  })

  test('falls back to the default pool when the registry has no sessions', () => {
    const result = resolveTaskQuotaPool(task(), { registry: makeRegistry([]) })
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'auto_routed')
    assert.equal(result.selectedPool, DEFAULT_POOL)
  })

  test('round-robins across eligible unpinned pools by rotation index', () => {
    const registry = makeRegistry([sess('A'), sess('B')])
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 }).selectedPool, 'A')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 1 }).selectedPool, 'B')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 2 }).selectedPool, 'A')
    const first = resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 })
    assert.equal(first.decision, 'auto_round_robin')
    assert.equal(first.requestedPool, null)
    assert.equal(first.reason, null)
    assert.equal(first.eligiblePoolsCount, 2)
  })

  test('continues rotation after the last used pool', () => {
    const registry = makeRegistry([sess('A'), sess('B')])
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 0, lastPool: 'B' }).selectedPool, 'A')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 0, lastPool: 'A' }).selectedPool, 'B')
  })

  test('de-duplicates pools before rotating', () => {
    const registry = makeRegistry([sess('A'), sess('A'), sess('B')])
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 }).eligiblePoolsCount, 2)
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 1 }).selectedPool, 'B')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 2 }).selectedPool, 'A')
  })

  test('excludes billing-guard sessions unless billable pools are allowed', () => {
    const registry = makeRegistry([sess('A', { billingGuard: true }), sess('B')])
    const excluded = resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 })
    assert.equal(excluded.selectedPool, 'B')
    const allowed = resolveTaskQuotaPool(task(), { registry, rotationIndex: 0, allowBillablePools: true })
    assert.equal(allowed.selectedPool, 'A')
  })

  test('falls back to the default pool when every unpinned candidate is excluded or unavailable', () => {
    const registry = makeRegistry([
      sess('A', { billingGuard: true }),
      sess('B', { status: 'exhausted' })
    ])
    const result = resolveTaskQuotaPool(task(), { registry })
    // Fail-open to a neutral pool rather than blocking the tick.
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'auto_routed')
    assert.equal(result.selectedPool, DEFAULT_POOL)
  })

  test('honours excludePools for auto selection but not for an explicit pin', () => {
    const registry = makeRegistry([sess('local-llama-cpp'), sess('B')])
    assert.equal(resolveTaskQuotaPool(task(), { registry }).selectedPool, 'B')
    const pinned = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'local-llama-cpp' } }), { registry })
    assert.equal(pinned.ok, true)
    assert.equal(pinned.decision, 'pinned_pool_selected')
    assert.equal(pinned.selectedPool, 'local-llama-cpp')
  })

  test('selects an explicit pinned pool', () => {
    const registry = makeRegistry([sess('A'), sess('B')])
    const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'pinned_pool_selected')
    assert.equal(result.requestedPool, 'A')
    assert.equal(result.selectedPool, 'A')
    assert.equal(result.reason, null)
  })

  test('accepts a composite-key pin and trims whitespace on a direct pin', () => {
    const registry = makeRegistry([sess('A'), sess('B')])
    const composite = resolveTaskQuotaPool(task({ pinned: { compositeKey: 'B:job-7' } }), { registry })
    assert.equal(composite.selectedPool, 'B')
    assert.equal(composite.requestedPool, 'B')
    const trimmed = resolveTaskQuotaPool(task({ pinned: { quotaPool: '  A  ' } }), { registry })
    assert.equal(trimmed.selectedPool, 'A')
    assert.equal(trimmed.requestedPool, 'A')
  })

  test('blocks a pinned pool that is not registered, with or without a registry', () => {
    const registry = makeRegistry([sess('A')])
    const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'nope' } }), { registry })
    assert.equal(result.ok, false)
    assert.equal(result.decision, 'blocked_unknown_pinned_pool')
    assert.equal(result.reason, 'unknown_pinned_pool:nope')
    assert.equal(result.selectedPool, null)
    const noRegistry = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'nope' } }))
    assert.equal(noRegistry.ok, false)
    assert.equal(noRegistry.decision, 'blocked_unknown_pinned_pool')
  })

  test('blocks a pinned billing-guard pool unless billable pools are allowed', () => {
    const registry = makeRegistry([sess('A', { billingGuard: true })])
    const blocked = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.decision, 'blocked_billing_guard')
    assert.equal(blocked.reason, 'billing_guard_excluded:A')
    const allowed = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), {
      registry,
      allowBillablePools: true
    })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.selectedPool, 'A')
  })

  test('defers a pinned pool that is cooling down, but a past cooldown is fine', (t) => {
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const past = new Date(Date.now() - 60_000).toISOString()
    const registry = makeRegistry([sess('A', { cooldownUntil: future }), sess('B')])
    const deferred = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
    assert.equal(deferred.ok, false)
    assert.equal(deferred.decision, 'deferred_unavailable_pinned_pool')
    assert.equal(deferred.reason, 'unavailable_pinned_pool:A')
    const okRegistry = makeRegistry([sess('A', { cooldownUntil: past }), sess('B')])
    const ok = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry: okRegistry })
    assert.equal(ok.ok, true)
    assert.equal(ok.selectedPool, 'A')
  })

  test('defers pinned pools whose sessions are in an unavailable status', () => {
    for (const status of ['disabled', 'exhausted', 'unavailable', 'cooldown', 'blocked']) {
      const registry = makeRegistry([sess('A', { status }), sess('B')])
      const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
      assert.equal(result.ok, false, `status ${status} must be unavailable`)
      assert.equal(result.decision, 'deferred_unavailable_pinned_pool')
      assert.equal(result.reason, 'unavailable_pinned_pool:A')
    }
  })

  test('lets quota observations veto an idle session', () => {
    const base = { sessions: [sess('A')], quotaObservations: [] }
    const vetoed = [
      { quotaPool: 'A', available: false },
      { quotaPool: 'A', disabled: true },
      { quotaPool: 'A', health: 'exhausted' },
      { quotaPool: 'A', cooldownUntil: new Date(Date.now() + 60_000).toISOString() },
      { quotaPool: 'A', fiveHourRemainingPct: 0 },
      { quotaPool: 'A', weeklyRemainingPct: 0 }
    ]
    for (const observation of vetoed) {
      const registry = makeRegistry([sess('A')], { quotaObservations: [observation] })
      const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
      assert.equal(result.ok, false, `observation ${JSON.stringify(observation)} must veto the pool`)
      assert.equal(result.decision, 'deferred_unavailable_pinned_pool')
    }
    const healthy = makeRegistry([sess('A')], {
      quotaObservations: [{ quotaPool: 'A', available: true, health: 'ok' }]
    })
    assert.equal(resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry: healthy }).selectedPool, 'A')
  })

  test('accepts a pinned pool registered only through quota observations', () => {
    const registry = makeRegistry([], {
      quotaObservations: [{ quotaPool: 'A', available: true }]
    })
    const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'pinned_pool_selected')
    assert.equal(result.selectedPool, 'A')
  })

  test('accepts a pinned pool registered only through routing cadence tiers', () => {
    const registry = makeRegistry([], {
      routingPolicy: { quotaCadenceTiers: { tier1: ['A'] } }
    })
    const result = resolveTaskQuotaPool(task({ pinned: { quotaPool: 'A' } }), { registry })
    assert.equal(result.ok, true)
    assert.equal(result.decision, 'pinned_pool_selected')
    assert.equal(result.selectedPool, 'A')
  })

  test('skips unavailable pools when auto-selecting and rotates the rest', () => {
    const registry = makeRegistry([
      sess('A', { cooldownUntil: new Date(Date.now() + 3_600_000).toISOString() }),
      sess('B'),
      sess('C')
    ])
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 }).selectedPool, 'B')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 1 }).selectedPool, 'C')
    assert.equal(resolveTaskQuotaPool(task(), { registry, rotationIndex: 2 }).selectedPool, 'B')
    assert.equal(
      resolveTaskQuotaPool(task(), { registry, rotationIndex: 0 }).eligiblePoolsCount,
      2
    )
  })
})

describe('pool ledger (recordPoolCall / count / cap admission)', () => {
  function ledgerDir(t) {
    return mkdtempSync(join(tmpdir(), 'swarm-ledger-'))
  }

  test('records an unleased entry with 0600 permissions and counts it in the window', (t) => {
    const dir = ledgerDir(t)
    const entry = recordPoolCall(dir, {
      quotaPool: 'poolA',
      taskId: 'T1',
      status: 'ok',
      nowMs: NOW,
      callsInWindow: 1
    })
    assert.equal(entry.quotaPool, 'poolA')
    assert.equal(entry.taskId, 'T1')
    assert.equal(entry.status, 'ok')
    assert.equal(entry.atMs, NOW)
    assert.equal(entry.at, new Date(NOW).toISOString())
    assert.equal(entry.leaseRunId, null)
    assert.equal(entry.leaseGeneration, null)
    assert.equal(entry.unleasedOperator, false)
    assert.equal(entry.callsInWindow, 1)

    const file = join(dir, 'pool-calls-5h.jsonl')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(countPoolCallsInWindow(dir, 'poolA', { nowMs: NOW }), 1)
    assert.equal(countPoolCallsInWindow(dir, 'poolB', { nowMs: NOW }), 0)
  })

  test('creates missing ledger directories owner-only', (t) => {
    const dir = ledgerDir(t)
    const nested = join(dir, 'a', 'b', 'ledger')
    recordPoolCall(nested, { quotaPool: 'poolA', nowMs: NOW })
    assert.equal(statSync(nested).mode & 0o077, 0)
    assert.equal(statSync(join(nested, 'pool-calls-5h.jsonl')).mode & 0o777, 0o600)
  })

  test('records the lease fence when the caller holds the quota-ledger lease', (t) => {
    const dir = ledgerDir(t)
    const lease = acquireOrchestratorLock({
      stateDir: dir,
      runId: 'ledger-run',
      resource: 'quota-ledger',
      holder: 'swarm-overnight'
    })
    assert.equal(lease.ok, true)
    const entry = recordPoolCall(dir, {
      quotaPool: 'poolA',
      taskId: 'T1',
      nowMs: NOW,
      lease: { runId: 'ledger-run', generation: lease.lock.generation, pid: process.pid }
    })
    assert.equal(entry.leaseRunId, 'ledger-run')
    assert.equal(entry.leaseGeneration, lease.lock.generation)
    assert.equal(countPoolCallsInWindow(dir, 'poolA', { nowMs: NOW }), 1)
  })

  test('refuses to write while the ledger lease is held without a lease', (t) => {
    const dir = ledgerDir(t)
    const lease = acquireOrchestratorLock({
      stateDir: dir,
      runId: 'ledger-run',
      resource: 'quota-ledger',
      holder: 'swarm-overnight'
    })
    assert.equal(lease.ok, true)
    assert.throws(
      () => recordPoolCall(dir, { quotaPool: 'poolA', nowMs: NOW }),
      /orchestrator_lock_held:ledger-run/
    )
    assert.equal(countPoolCallsInWindow(dir, 'poolA', { nowMs: NOW }), 0, 'rejected write must not append')
  })

  test('refuses a lease bound to a different run', (t) => {
    const dir = ledgerDir(t)
    acquireOrchestratorLock({
      stateDir: dir,
      runId: 'ledger-run',
      resource: 'quota-ledger',
      holder: 'swarm-overnight'
    })
    assert.throws(
      () => recordPoolCall(dir, {
        quotaPool: 'poolA',
        lease: { runId: 'other-run', generation: 1, pid: process.pid }
      }),
      /orchestrator_lock_held:ledger-run/
    )
  })

  test('refuses a stale lease generation', (t) => {
    const dir = ledgerDir(t)
    const lease = acquireOrchestratorLock({
      stateDir: dir,
      runId: 'ledger-run',
      resource: 'quota-ledger',
      holder: 'swarm-overnight'
    })
    assert.equal(lease.ok, true)
    const lockPath = ledgerLockPath(dir)
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    lock.generation = Number(lock.generation) + 1
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
    assert.throws(
      () => recordPoolCall(dir, {
        quotaPool: 'poolA',
        lease: { runId: 'ledger-run', generation: lease.lock.generation, pid: process.pid }
      }),
      /stale_lease_generation/
    )
  })

  test('refuses a lease when the lock disappeared (lease lost)', (t) => {
    const dir = ledgerDir(t)
    const lease = acquireOrchestratorLock({
      stateDir: dir,
      runId: 'ledger-run',
      resource: 'quota-ledger',
      holder: 'swarm-overnight'
    })
    assert.equal(lease.ok, true)
    rmSync(ledgerLockPath(dir), { force: true })
    assert.throws(
      () => recordPoolCall(dir, {
        quotaPool: 'poolA',
        lease: { runId: 'ledger-run', generation: lease.lock.generation, pid: process.pid }
      }),
      /lease_lost:quota-ledger/
    )
  })

  test('refuses a corrupt or wrongly-schemaed ledger lock', (t) => {
    const dir = ledgerDir(t)
    writeFileSync(join(dir, 'quota-ledger.lock.json'), '{ not json')
    assert.throws(
      () => recordPoolCall(dir, { quotaPool: 'poolA', nowMs: NOW }),
      /corrupt_quota_ledger_lock/
    )
    writeFileSync(join(dir, 'quota-ledger.lock.json'), JSON.stringify({ schema: 'something-else' }))
    assert.throws(
      () => recordPoolCall(dir, { quotaPool: 'poolA', nowMs: NOW }),
      /corrupt_quota_ledger_lock/
    )
  })

  test('records unleased operator writes when no lock exists', (t) => {
    const dir = ledgerDir(t)
    const entry = recordPoolCall(dir, {
      quotaPool: 'poolA',
      taskId: 'T1',
      unleasedOperator: true,
      nowMs: NOW
    })
    assert.equal(entry.unleasedOperator, true)
    assert.equal(entry.leaseRunId, null)
    assert.equal(countPoolCallsInWindow(dir, 'poolA', { nowMs: NOW }), 1)
  })
})

describe('countPoolCallsInWindow / checkPoolFiveHourAdmission', () => {
  function ledgerWith(t, entries) {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-count-'))
    const lines = entries.map((entry) => JSON.stringify(entry))
    writeFileSync(join(dir, 'pool-calls-5h.jsonl'), `${lines.join('\n')}\n`)
    return dir
  }

  test('returns zero when the ledger does not exist', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-count-empty-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    assert.equal(countPoolCallsInWindow(dir, 'poolA'), 0)
  })

  test('counts only the matching pool inside the window', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW - 60_000 },
      { quotaPool: 'A', atMs: NOW - 10_000 },
      { quotaPool: 'B', atMs: NOW - 1_000 },
      { quotaPool: 'A', atMs: NOW - FIVE_HOURS_MS - 1 },
      { quotaPool: 'A', atMs: NOW + 1_000 }
    ])
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW }), 2)
    assert.equal(countPoolCallsInWindow(dir, 'B', { nowMs: NOW }), 1)
  })

  test('includes an entry exactly at the window cutoff and custom window lengths', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW - FIVE_HOURS_MS },
      { quotaPool: 'A', atMs: NOW - 2 * FIVE_HOURS_MS }
    ])
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW }), 1)
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW, windowMs: 3 * FIVE_HOURS_MS }), 2)
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW, windowMs: FIVE_HOURS_MS }), 1)
  })

  test('ignores malformed lines', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-count-bad-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(
      join(dir, 'pool-calls-5h.jsonl'),
      `${JSON.stringify({ quotaPool: 'A', atMs: NOW - 1000 })}\nnot json\n{"quotaPool":\n`
    )
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW }), 1)
  })

  test('is uncapped by default and reports the usage', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW - 1000 },
      { quotaPool: 'A', atMs: NOW - 2000 }
    ])
    const verdict = checkPoolFiveHourAdmission(dir, 'A', { nowMs: NOW })
    assert.equal(verdict.admitted, true)
    assert.equal(verdict.cap, null)
    assert.equal(verdict.callsInWindow, 2)
    assert.equal(verdict.reason, 'uncapped_in_5h_window')
  })

  test('enforces a per-pool cap and leaves other pools uncapped', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW - 1000 },
      { quotaPool: 'A', atMs: NOW - 2000 },
      { quotaPool: 'B', atMs: NOW - 3000 },
      { quotaPool: 'B', atMs: NOW - 4000 }
    ])
    const caps = { A: 2 }
    const below = checkPoolFiveHourAdmission(dir, 'A', { nowMs: NOW, caps: { A: 3 } })
    assert.equal(below.admitted, true)
    assert.equal(below.callsInWindow, 2)
    assert.equal(below.remainingInWindow, 1)
    const atCap = checkPoolFiveHourAdmission(dir, 'A', { nowMs: NOW, caps })
    assert.equal(atCap.admitted, false)
    assert.equal(atCap.cap, 2)
    assert.equal(atCap.callsInWindow, 2)
    assert.equal(atCap.remainingInWindow, 0)
    assert.equal(atCap.reason, 'five_hour_window_cap_reached')
    const otherPool = checkPoolFiveHourAdmission(dir, 'B', { nowMs: NOW, caps })
    assert.equal(otherPool.admitted, true)
    assert.equal(otherPool.cap, null)
    assert.equal(otherPool.reason, 'uncapped_in_5h_window')
  })

  test('a zero cap rejects even zero calls', (t) => {
    const dir = ledgerWith(t, [])
    const verdict = checkPoolFiveHourAdmission(dir, 'A', { nowMs: NOW, caps: { A: 0 } })
    assert.equal(verdict.admitted, false)
    assert.equal(verdict.callsInWindow, 0)
    assert.equal(verdict.remainingInWindow, 0)
    assert.equal(verdict.reason, 'five_hour_window_cap_reached')
  })

  test('ignores entries outside the window when enforcing a cap', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW - FIVE_HOURS_MS - 1 },
      { quotaPool: 'A', atMs: NOW - 1000 }
    ])
    const verdict = checkPoolFiveHourAdmission(dir, 'A', { nowMs: NOW, caps: { A: 2 } })
    assert.equal(verdict.callsInWindow, 1, 'the pre-window entry must not count')
    assert.equal(verdict.admitted, true)
    assert.equal(verdict.remainingInWindow, 1)
  })

  test('ignores future-dated entries when counting', (t) => {
    const dir = ledgerWith(t, [
      { quotaPool: 'A', atMs: NOW + 60_000 },
      { quotaPool: 'A', atMs: NOW - 1000 }
    ])
    assert.equal(countPoolCallsInWindow(dir, 'A', { nowMs: NOW }), 1)
  })
})

describe('captureSelfImprovementLessons', () => {
  test('appends evidence-bearing lessons for new failures without overwriting prior entries', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-self-improve-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'lesson-register.json')
    writeFileSync(path, JSON.stringify({ lessons: { prior: { id: 'prior', rule: 'keep me' } } }))
    const now = new Date('2026-12-09T16:00:00.000Z')
    const ticks = [
      { tick: 1, status: 'discovery_failed', reason: 'orchestrator lock held' },
      { tick: 2, taskId: 'task-a', pool: 'codex', status: 'failed', exitCode: 5 }
    ]
    const first = captureSelfImprovementLessons({ ticks, registryPath: path, apply: true, now })
    assert.equal(first.errors.length, 0)
    assert.equal(first.lessonsRecorded.length, 2)
    const registry = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(registry.lessons.prior, { id: 'prior', rule: 'keep me' })
    const discoveryLesson = Object.values(registry.lessons).find((lesson) => lesson.evidence?.status === 'discovery_failed')
    assert.equal(discoveryLesson.evidence.reason, 'orchestrator lock held')

    const retry = captureSelfImprovementLessons({ ticks, registryPath: path, apply: true, now })
    assert.deepEqual(retry, { lessonsRecorded: [], errors: [] })
    assert.equal(Object.keys(JSON.parse(readFileSync(path, 'utf8')).lessons).length, 3)
  })

  test('dry-run records no lesson and malformed registries are surfaced as errors', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-self-improve-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'lesson-register.json')
    assert.deepEqual(captureSelfImprovementLessons({
      ticks: [{ status: 'failed' }], registryPath: path, apply: false
    }), { lessonsRecorded: [], errors: [] })
    writeFileSync(path, '{broken')
    const result = captureSelfImprovementLessons({
      ticks: [{ status: 'failed' }], registryPath: path, apply: true
    })
    assert.equal(result.lessonsRecorded.length, 0)
    assert.match(result.errors[0], /JSON/)
  })
})

describe('writeOvernightReport', () => {
  test('writes an owner-only atomic report with writtenAt and returns its path', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-report-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const target = join(dir, 'overnight-report.json')
    const report = {
      ok: true,
      mode: 'dry-run',
      stopReason: 'queue_idle',
      ticks: [{ tick: 1, status: 'idle' }],
      nested: { a: 1 }
    }
    const path = writeOvernightReport(dir, report)
    assert.equal(path, target)
    const saved = JSON.parse(readFileSync(target, 'utf8'))
    assert.equal(saved.ok, true)
    assert.equal(saved.mode, 'dry-run')
    assert.equal(saved.stopReason, 'queue_idle')
    assert.deepEqual(saved.ticks, report.ticks)
    assert.deepEqual(saved.nested, report.nested)
    assert.match(saved.writtenAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(statSync(target).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp-')), [])
  })

  test('overwrites an existing report atomically and leaves a single file', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-report-2-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeOvernightReport(dir, { ok: true, stopReason: 'first', ticks: [] })
    writeOvernightReport(dir, { ok: true, stopReason: 'second', ticks: [{ tick: 1, status: 'idle' }] })
    const files = readdirSync(dir)
    assert.deepEqual(files, ['overnight-report.json'])
    const saved = JSON.parse(readFileSync(join(dir, 'overnight-report.json'), 'utf8'))
    assert.equal(saved.stopReason, 'second')
    assert.deepEqual(saved.ticks, [{ tick: 1, status: 'idle' }])
    assert.ok(Number.isFinite(Date.parse(saved.writtenAt)))
  })
})

describe('spawnWithGroupTimeout', () => {
  const node = process.execPath

  test('returns stdout/stderr and a zero status for a quick child', async () => {
    const result = await spawnWithGroupTimeout(node, ['-e', "process.stdout.write('hello\\n')"], { timeoutMs: 5_000 })
    assert.equal(result.status, 0)
    assert.equal(result.signal, null)
    assert.equal(result.timedOut, false)
    assert.equal(result.errorClass, null)
    assert.equal(result.stdout, 'hello\n')
    assert.equal(result.stderr, '')
  })

  test('reports a non-zero exit as execution_failed', async () => {
    const result = await spawnWithGroupTimeout(node, ['-e', 'process.exit(3)'], { timeoutMs: 5_000 })
    assert.equal(result.status, 3)
    assert.equal(result.errorClass, 'execution_failed')
    assert.equal(result.timedOut, false)
  })

  test('kills a timed-out child in its group and reports status 130', async () => {
    const started = Date.now()
    const result = await spawnWithGroupTimeout(
      node,
      ['-e', "setTimeout(() => process.stdout.write('late'), 5000)"],
      { timeoutMs: 200, killGraceMs: 50 }
    )
    const elapsed = Date.now() - started
    assert.equal(result.timedOut, true)
    assert.equal(result.status, 130)
    assert.equal(result.errorClass, 'timeout')
    assert.ok(elapsed < 2_000, `timeout should fire quickly, took ${elapsed}ms`)
  })

  test('reports a missing command as execution_failed with ENOENT on stderr', async () => {
    const result = await spawnWithGroupTimeout('/nonexistent/binary', [], { timeoutMs: 1_000 })
    assert.equal(result.status, 1)
    assert.equal(result.errorClass, 'execution_failed')
    assert.match(result.stderr, /ENOENT/)
  })

  test('bounds captured stdout and stderr to maxOutputChars', async () => {
    const result = await spawnWithGroupTimeout(
      node,
      ['-e', "process.stdout.write('x'.repeat(5000)); process.stderr.write('y'.repeat(5000))"],
      { timeoutMs: 5_000, maxOutputChars: 100 }
    )
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'x'.repeat(100))
    assert.equal(result.stderr, 'y'.repeat(100))
  })
})

describe('resource gate', () => {
  const healthy = {
    freeMemoryMb: 4096,
    loadAvg1: 0.2,
    loadAvg: [0.2, 0.3, 0.4],
    cpuCount: 8,
    platform: 'linux'
  }

  test('resolveGateConfig returns defaults and honours env/overrides', () => {
    assert.deepEqual(resolveGateConfig(), DEFAULT_GATE_CONFIG)
    assert.deepEqual(
      resolveGateConfig({
        env: {
          DISPATCH_MAX_CONCURRENT: '4',
          DISPATCH_MIN_FREE_MEMORY_MB: '2048',
          DISPATCH_MAX_LOAD_RATIO: '0.5',
          DISPATCH_RETRY_AFTER_MS: '250'
        }
      }),
      { ...DEFAULT_GATE_CONFIG, maxConcurrentProcesses: 4, minFreeMemoryMb: 2048, maxLoadAvgRatio: 0.5, retryAfterMs: 250 }
    )
    // overrides beat env
    assert.equal(
      resolveGateConfig({ env: { DISPATCH_MAX_CONCURRENT: '9' }, overrides: { maxConcurrentProcesses: 2 } }).maxConcurrentProcesses,
      2
    )
    // empty strings fall back to defaults
    assert.equal(resolveGateConfig({ env: { DISPATCH_MAX_CONCURRENT: '' } }).maxConcurrentProcesses, DEFAULT_GATE_CONFIG.maxConcurrentProcesses)
  })

  test('resolveGateConfig rejects invalid values', () => {
    const cases = [
      { DISPATCH_MAX_CONCURRENT: '0' },
      { DISPATCH_MAX_CONCURRENT: '1.5' },
      { DISPATCH_MAX_CONCURRENT: 'abc' },
      { DISPATCH_MIN_FREE_MEMORY_MB: '-1' },
      { DISPATCH_MAX_LOAD_RATIO: '0' },
      { DISPATCH_MAX_LOAD_RATIO: '-0.1' },
      { DISPATCH_RETRY_AFTER_MS: '-1' }
    ]
    for (const env of cases) {
      assert.throws(() => resolveGateConfig({ env }), RangeError, JSON.stringify(env))
    }
  })

  test('admits a healthy host and reports no reasons', (t) => {
    const nowMs = NOW
    const verdict = evaluateResourceGate({
      activeProcesses: 0,
      telemetry: healthy,
      config: DEFAULT_GATE_CONFIG,
      nowMs
    })
    assert.equal(verdict.verdict, 'admitted')
    assert.deepEqual(verdict.reasons, [])
    assert.equal(verdict.primaryReason, null)
    assert.equal(verdict.nextEligibleAt, null)
    assert.deepEqual(verdict.notes, [])
    assert.deepEqual(verdict.limits, DEFAULT_GATE_CONFIG)
  })

  test('defers on low memory with a retry-after next-eligible time', (t) => {
    const nowMs = NOW
    const verdict = evaluateResourceGate({
      activeProcesses: 0,
      telemetry: { ...healthy, freeMemoryMb: 1024 },
      config: DEFAULT_GATE_CONFIG,
      nowMs
    })
    assert.equal(verdict.verdict, 'deferred')
    assert.deepEqual(verdict.reasons, ['resource_gate_low_memory'])
    assert.equal(verdict.primaryReason, 'resource_gate_low_memory')
    assert.equal(Date.parse(verdict.nextEligibleAt), nowMs + DEFAULT_GATE_CONFIG.retryAfterMs)
  })

  test('defers when busy and prefers the earliest slot expiry', (t) => {
    const nowMs = NOW
    const verdict = evaluateResourceGate({
      activeProcesses: 2,
      activeSlotExpiries: [nowMs + 5_000, nowMs + 1_000],
      telemetry: healthy,
      config: DEFAULT_GATE_CONFIG,
      nowMs
    })
    assert.equal(verdict.verdict, 'deferred')
    assert.deepEqual(verdict.reasons, ['resource_gate_busy'])
    assert.equal(Date.parse(verdict.nextEligibleAt), nowMs + 1_000)
  })

  test('defers on busy without slot expiries using retry-after', (t) => {
    const nowMs = NOW
    const verdict = evaluateResourceGate({
      activeProcesses: 2,
      telemetry: healthy,
      config: DEFAULT_GATE_CONFIG,
      nowMs
    })
    assert.equal(verdict.primaryReason, 'resource_gate_busy')
    assert.equal(Date.parse(verdict.nextEligibleAt), nowMs + DEFAULT_GATE_CONFIG.retryAfterMs)
  })

  test('falls back to activeCount when activeProcesses is absent', (t) => {
    const verdict = evaluateResourceGate({
      activeCount: 3,
      telemetry: healthy,
      config: DEFAULT_GATE_CONFIG,
      nowMs: NOW
    })
    assert.equal(verdict.primaryReason, 'resource_gate_busy')
  })

  test('defers on high load and reports busy before memory before load', (t) => {
    const highLoad = evaluateResourceGate({
      activeProcesses: 0,
      telemetry: { ...healthy, loadAvg1: 4, loadAvg: [4, 4, 4], cpuCount: 2 },
      config: DEFAULT_GATE_CONFIG,
      nowMs: NOW
    })
    assert.equal(highLoad.primaryReason, 'resource_gate_high_load')

    const ordered = evaluateResourceGate({
      activeProcesses: 2,
      telemetry: { ...healthy, freeMemoryMb: 512 },
      config: DEFAULT_GATE_CONFIG,
      nowMs: NOW
    })
    assert.deepEqual(ordered.reasons, ['resource_gate_busy', 'resource_gate_low_memory'])
    assert.equal(ordered.primaryReason, 'resource_gate_busy')
  })

  test('notes unavailable load but still admits when memory is fine', (t) => {
    for (const telemetry of [
      { ...healthy, platform: 'win32', loadAvg1: 0, loadAvg: [0, 0, 0] },
      { ...healthy, loadAvg1: 0, loadAvg: [0, 0, 0] },
      { ...healthy, loadAvg1: Number.NaN, loadAvg: [Number.NaN, Number.NaN, Number.NaN] }
    ]) {
      const verdict = evaluateResourceGate({
        activeProcesses: 0,
        telemetry,
        config: DEFAULT_GATE_CONFIG,
        nowMs: NOW
      })
      assert.equal(verdict.verdict, 'admitted', JSON.stringify(telemetry))
      assert.deepEqual(verdict.notes, ['load_unavailable'])
      assert.equal(verdict.telemetry.loadUnavailable, true)
    }
  })

  test('defers when free memory is missing entirely', (t) => {
    const { freeMemoryMb, ...rest } = healthy
    const verdict = evaluateResourceGate({
      activeProcesses: 0,
      telemetry: rest,
      config: DEFAULT_GATE_CONFIG,
      nowMs: NOW
    })
    assert.equal(verdict.verdict, 'deferred')
    assert.equal(verdict.primaryReason, 'resource_gate_low_memory')
  })

  test('config beats limits when both are supplied', (t) => {
    const verdict = evaluateResourceGate({
      activeProcesses: 1,
      telemetry: healthy,
      limits: { maxConcurrentProcesses: 1 },
      config: { ...DEFAULT_GATE_CONFIG, maxConcurrentProcesses: 8 },
      nowMs: NOW
    })
    assert.equal(verdict.verdict, 'admitted')
    assert.equal(verdict.limits.maxConcurrentProcesses, 8)
  })
})

describe('state path mapping', () => {
  test('maps a state root to its overnight ledger/kill-switch/lock paths', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'swarm-paths-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const previous = process.env.SWARM_STATE_DIR
    process.env.SWARM_STATE_DIR = root
    t.after(() => {
      if (previous === undefined) delete process.env.SWARM_STATE_DIR
      else process.env.SWARM_STATE_DIR = previous
    })

    assert.equal(ledgerPath(root), join(root, 'overnight', 'pool-calls-5h.jsonl'))
    assert.equal(killSwitchPath(root), join(root, 'overnight', 'STOP_SWARM'))
    assert.equal(ledgerLockPath(root), join(root, 'overnight', 'quota-ledger.lock.json'))
    // The overnight dir itself is the ledger/kill-switch directory in legacy layout.
    assert.equal(ledgerPath(join(root, 'overnight')), join(root, 'overnight', 'pool-calls-5h.jsonl'))
    assert.equal(killSwitchPath(join(root, 'overnight')), join(root, 'overnight', 'STOP_SWARM'))
    // Unrelated directories stay self-contained.
    const other = join(root, 'elsewhere')
    assert.equal(ledgerPath(other), join(other, 'pool-calls-5h.jsonl'))
    assert.equal(killSwitchPath(other), join(other, 'STOP_SWARM'))
    assert.equal(ledgerLockPath(other), join(other, 'quota-ledger.lock.json'))
  })
})

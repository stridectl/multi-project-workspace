import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { gracefulStop, reconcileResume } from '../../../../scripts/swarm-lifecycle.mjs'
import {
  acquireOrchestratorLock,
  orchestratorLockPath,
  readOrchestratorLock,
  releaseOrchestratorLock
} from '../../../../scripts/swarm-orchestrator-lock.mjs'
import {
  recordPoolCall,
  countPoolCallsInWindow,
  checkPoolFiveHourAdmission,
  evaluateOvernightGuard,
  evaluateChildExit,
  evaluateDiscoveryChild,
  buildTaskCapsule,
  formatBuildPrompt,
  killSwitchPath,
  FIVE_HOURS_MS
} from '../../src/toolchain/dispatch/overnight-supervisor.js'
import { createTask } from '../../src/toolchain/dispatch/job-queue.js'

const CLI_PATH = fileURLToPath(new URL('../../../../scripts/swarm-overnight.mjs', import.meta.url))
const DISCOVER_PATH = fileURLToPath(new URL('../../../../scripts/swarm-discover.mjs', import.meta.url))

test('build capsule carries task summary, plan reference, and worktree-only boundary', () => {
  const capsule = buildTaskCapsule('board-477', {
    jobType: 'build',
    scope: 'Implement the registry migration tooling',
    task: {
      state: 'queued',
      summary: 'Migrate registry filename identity with backwards compatibility',
      repository: '/home/sunilkr/Code/example'
    },
    planArtifactPath: '/state/plans/board-477-plan.md'
  })
  assert.match(capsule, /Task Summary: Migrate registry filename identity/)
  assert.match(capsule, /plan_artifact=\/state\/plans\/board-477-plan\.md/)
  const prompt = formatBuildPrompt('board-477', 'Implement the registry migration tooling', {
    task: { summary: 'Migrate registry filename identity', repository: '/repo' },
    planArtifactPath: '/state/plans/board-477-plan.md'
  })
  assert.match(prompt, /WORKTREE-ONLY MUTATION BOUNDARY/)
  assert.match(prompt, /Do NOT apply the migration to any live registry or state file/)
  assert.match(prompt, /Never merge or push/)
})

test('persistent 5-hour pool ledger records usage without synthetic pool call caps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-ledger-'))
  try {
    const t0 = 10_000_000_000
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 }).admitted, true)
    recordPoolCall(dir, { quotaPool: 'github-copilot', taskId: 't1', nowMs: t0 })
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 + 1000 }).admitted, true)
    // After 5h + 1s, diagnostic call count expires; admission remains availability-based
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 + FIVE_HOURS_MS + 1000 }).admitted, true)

    for (let i = 0; i < 4; i++) {
      recordPoolCall(dir, { quotaPool: 'agy-gemini', taskId: `a${i}`, nowMs: t0 + i * 1000 })
    }
    assert.strictEqual(countPoolCallsInWindow(dir, 'agy-gemini', { nowMs: t0 + 10_000 }), 4)
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'agy-gemini', { nowMs: t0 + 10_000 }).admitted, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateOvernightGuard honors kill-switch, maxTicks, maxDurationMs, and circuit breaker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-guard-'))
  try {
    const t0 = 1_000_000
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000 }).continue, true)
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000, ticksCompleted: 5, maxTicks: 5 }).reason, 'max_ticks_reached:5/5')
    assert.match(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 60_000, maxDurationMs: 30_000 }).reason, /max_duration_reached/)
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000, consecutiveFailures: 3, maxConsecutiveFailures: 3 }).reason, 'circuit_breaker_open:3/3')

    writeFileSync(killSwitchPath(dir), 'stop\n', 'utf8')
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000 }).reason, 'kill_switch_present')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight.mjs --dry-run runs bounded ticks and writes atomic overnight-report.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-cli-'))
  try {
    const stateRoot = join(dir, 'root')
    const stateDir = join(dir, 'state')
    const queueDir = join(dir, 'queue')
    createTask(queueDir, { taskId: 't-overnight-1', priority: 'P1', costTier: 'local', jobs: [{ type: 'plan' }] })

    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--state-dir', stateDir, '--queue-dir', queueDir, '--max-ticks', '2', '--dry-run', '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.strictEqual(parsed.ok, true)
    assert.strictEqual(parsed.mode, 'dry-run')
    assert.deepStrictEqual(parsed.paths, {
      stateRoot,
      overnightDir: stateDir,
      quotaLedgerDir: join(stateRoot, 'overnight'),
      queueDir
    })
    assert.strictEqual(parsed.ticksExecuted, 2)
    assert.strictEqual(parsed.stopReason, 'max_ticks_reached:2/2')
    assert.ok(parsed.reportPath.endsWith('overnight-report.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight derives overnight and active-queue defaults from --state-root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-default-paths-'))
  try {
    const stateRoot = join(dir, 'root')
    const queueDir = join(stateRoot, 'queue', 'active')
    createTask(queueDir, { taskId: 't-default-paths', priority: 'P1', costTier: 'local', jobs: [{ type: 'plan' }] })
    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--max-ticks', '1', '--no-lesson-sync', '--no-auto-compact', '--no-self-improve', '--dry-run', '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.paths, {
      stateRoot,
      overnightDir: join(stateRoot, 'overnight'),
      quotaLedgerDir: join(stateRoot, 'overnight'),
      queueDir
    })
    assert.ok(parsed.reportPath.startsWith(join(stateRoot, 'overnight')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight.mjs supports --auto-discover and --lesson-sync in --dry-run mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-discover-'))
  try {
    const stateRoot = join(dir, 'root')
    const stateDir = join(dir, 'state')
    const queueDir = join(dir, 'queue')
    const caseDir = join(dir, 'cases')
    createTask(queueDir, { taskId: 't-auto-discover-start', priority: 'P1', costTier: 'local', jobs: [{ type: 'plan' }] })
    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--state-dir', stateDir, '--queue-dir', queueDir, '--case-dir', caseDir, '--auto-discover', '--lesson-sync', '--max-ticks', '1', '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DISPATCH_MIN_FREE_MEMORY_MB: '0', DISPATCH_MAX_LOAD_RATIO: '1000000' }
      }
    )
    const parsed = JSON.parse(out)
    assert.strictEqual(parsed.ok, true)
    assert.strictEqual(parsed.autoDiscover, true)
    assert.strictEqual(parsed.discoveryRuns, 1, 'discovery runs at startup even when work is already queued')
    assert.strictEqual(parsed.lessonSyncRan, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-discover inherits only the exact orchestrator lease held by its direct parent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discover-inherited-lease-'))
  const stateRoot = join(dir, 'state')
  const queueDir = join(dir, 'queue')
  const caseDir = join(dir, 'cases')
  const repoDir = join(dir, 'repo')
  const seedPath = join(dir, 'seeds.json')
  writeFileSync(seedPath, '[]\n')
  const runId = `overnight-test-${process.pid}`
  const lease = acquireOrchestratorLock({ stateDir: stateRoot, runId, holder: 'test-parent', pid: process.pid })
  assert.equal(lease.ok, true)
  try {
    const args = [DISCOVER_PATH, '--mode', 'rediscover', '--repo', repoDir, '--queue-dir', queueDir,
      '--case-dir', caseDir, '--seed-only', '--seed-json', seedPath, '--apply', '--json']
    const inherited = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, SWARM_STATE_DIR: stateRoot, SWARM_ORCHESTRATOR_LEASE_PARENT: runId }
    })
    assert.equal(inherited.status, 0, inherited.stderr)
    assert.equal(JSON.parse(inherited.stdout).ok, true)
    assert.equal(readOrchestratorLock(orchestratorLockPath(stateRoot, { resource: 'orchestrator' })).runId, runId)

    const forged = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, SWARM_STATE_DIR: stateRoot, SWARM_ORCHESTRATOR_LEASE_PARENT: 'unrelated-run' }
    })
    assert.equal(forged.status, 3)
    assert.match(forged.stderr, /orchestrator_lock_held/)
    assert.equal(readOrchestratorLock(orchestratorLockPath(stateRoot, { resource: 'orchestrator' })).runId, runId)
  } finally {
    releaseOrchestratorLock({
      stateDir: stateRoot, runId, generation: lease.lock.generation, resource: 'orchestrator'
    })
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateChildExit treats exit-0 children with ok:false or deferred/failed status as failures', () => {
  // exit 0, healthy child JSON
  assert.deepStrictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'done' }) }), { ok: true, childJson: { tick: 'job', status: 'done' } })
  // exit 0 but child reports ok:false
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ ok: false, error: 'x' }) }).ok, false)
  // exit 0 but child reports deferred status
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'deferred' }) }).ok, false)
  // exit 0 but child reports failed status
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'failed' }) }).ok, false)
  // non-zero exit stays a failure
  assert.strictEqual(evaluateChildExit({ status: 1, stdout: JSON.stringify({ tick: 'job', status: 'done' }) }).ok, false)
  // unparseable stdout falls back to exit-code-only evaluation
  assert.deepStrictEqual(evaluateChildExit({ status: 0, stdout: 'not json' }), { ok: true, childJson: null })
  assert.strictEqual(evaluateChildExit({ status: 3, stdout: '' }).ok, false)
})

test('evaluateDiscoveryChild fails closed on child, JSON, and report failures', () => {
  const okReport = { ok: true, candidateCount: 3 }
  assert.deepEqual(evaluateDiscoveryChild({ status: 0, stdout: JSON.stringify(okReport) }), {
    ok: true, report: okReport, reason: null
  })
  assert.equal(evaluateDiscoveryChild({ status: 1, stderr: 'scanner failed' }).reason, 'scanner failed')
  assert.equal(evaluateDiscoveryChild({ status: 0, stdout: 'not-json' }).reason, 'discovery_report_invalid')
  assert.equal(evaluateDiscoveryChild({ status: 0, stdout: JSON.stringify({ ok: false }) }).ok, false)
  assert.equal(evaluateDiscoveryChild({ status: null }).reason, 'discovery_child_terminated')
})

test('gracefulStop atomically writes durable STOP_SWARM metadata and reconcileResume clears it explicitly', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'swarm-lifecycle-stop-'))
  try {
    const res = await gracefulStop({ stateRoot, drainSec: 0, reason: 'restart_safety_test' })
    assert.strictEqual(res.ok, true)
    assert.strictEqual(existsSync(res.stopFile), true)
    const raw = readFileSync(res.stopFile, 'utf8')
    assert.match(raw, /stopped_at=\d{4}-\d{2}-\d{2}T/)
    assert.match(raw, /reason=restart_safety_test/)
    assert.match(raw, /mode=durable_operator_pause/)

    const resumed = reconcileResume({ stateRoot })
    assert.strictEqual(resumed.ok, true)
    assert.strictEqual(resumed.hadStopFile, true)
    assert.strictEqual(existsSync(res.stopFile), false)
  } finally {
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('swarm-tick-notify short-circuits before lock, swarm execution, or Dropbox writes when STOP_SWARM exists', () => {
  const wrapperPath = '/home/sunilkr/Code/entry/swarm-tick-notify'
  if (!existsSync(wrapperPath)) return
  const dir = mkdtempSync(join(tmpdir(), 'swarm-tick-notify-iso-'))
  try {
    const stateDir = join(dir, 'overnight')
    const lockFile = join(dir, 'overnight.lock')
    const dropboxStatus = join(dir, 'status.json')
    const stubSwarm = join(dir, 'stub-swarm.sh')
    const markerFile = join(dir, 'swarm-was-invoked')

    writeFileSync(dropboxStatus, JSON.stringify({ handoff_revision: 72 }, null, 2) + '\n', 'utf8')
    writeFileSync(stubSwarm, `#!/usr/bin/env bash\ntouch "${markerFile}"\nexit 99\n`, 'utf8')
    chmodSync(stubSwarm, 0o755)

    // Create STOP_SWARM in isolated stateDir
    const stopFile = join(stateDir, 'STOP_SWARM')
    execFileSync('mkdir', ['-p', stateDir])
    writeFileSync(stopFile, 'stopped_at=2026-12-03T18:00:00.000Z\nreason=test_pause\n', 'utf8')

    const run = spawnSync('bash', [wrapperPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        SWARM_OVERNIGHT_STATE_DIR: stateDir,
        SWARM_OVERNIGHT_LOCK_FILE: lockFile,
        SWARM_OVERNIGHT_BIN: stubSwarm,
        SWARM_DROPBOX_STATUS_FILE: dropboxStatus
      }
    })
    assert.strictEqual(run.status, 0, run.stderr)
    assert.strictEqual(existsSync(markerFile), false, 'swarm executable must not be invoked when STOP_SWARM exists')
    assert.strictEqual(existsSync(lockFile), false, 'flock file must not be created when STOP_SWARM exists')
    assert.strictEqual(JSON.parse(readFileSync(dropboxStatus, 'utf8')).handoff_revision, 72, 'Dropbox status must remain untouched')
    assert.match(readFileSync(join(stateDir, 'cron.log'), 'utf8'), /paused_by_stop_swarm/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

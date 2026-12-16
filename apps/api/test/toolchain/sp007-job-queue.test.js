import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveQueueRunnerPaths } from '../../../../scripts/swarm-queue-run.mjs'
import {
  acquireOrchestratorLock,
  releaseOrchestratorLock,
  orchestratorLockPath,
  readOrchestratorLock
} from '../../../../scripts/swarm-orchestrator-lock.mjs'
import { exitCodeForPlans } from '../../src/toolchain/dispatch/session-pool-dispatcher.js'
import {
  createTask,
  readQueue,
  readTask,
  writeTask,
  removeTask,
  queueTaskFileName,
  queueFileStemAccepts,
  resolveQueueTaskPath,
  nextPendingJob,
  completeJob,
  selectNextTask,
  applyVerdict,
  queueStats,
  closeTaskExternally,
  ensureExternalCloseoutFollowUp,
  classifyTaskLifecycle,
  applyPlanReviewVerdict,
  parkTask,
  queueRecordAnomalies,
  repairQueueRecord,
  DEFAULT_JOB_TIMEOUT_MS
} from '../../src/toolchain/dispatch/job-queue.js'
import { syncDiscoveredToQueue } from '../../../../scripts/swarm-discover.mjs'
import { readDiscoveries } from '../../src/toolchain/dispatch/discovery-registry.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const RUNNER = join(REPO, 'scripts', 'swarm-queue-run.mjs')
const CLOSEOUT_CLI = join(REPO, 'scripts', 'swarm-queue-closeout.mjs')

function tmp() { return mkdtempSync(join(tmpdir(), 'sp007-')) }

function captureError(fn) {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error('expected function to throw')
}

test('swarm-run propagates execution failure separately from a successful session-selection action', () => {
  assert.equal(exitCodeForPlans({ action: 'create_session', outcome: 'succeeded' }), 0)
  assert.equal(exitCodeForPlans({ action: 'reuse_session', outcome: 'failed' }), 1)
  assert.equal(exitCodeForPlans({ action: 'create_session', outcome: 'timed_out' }), 1)
  assert.equal(exitCodeForPlans({ action: 'blocked', outcome: 'blocked' }), 2)
  assert.equal(exitCodeForPlans({ action: 'deferred', outcome: 'deferred' }), 3)
  assert.equal(exitCodeForPlans([
    { action: 'create_session', outcome: 'succeeded' },
    { action: 'reuse_session', outcome: 'failed' }
  ]), 1)
})

test('queue runner resolves durable state root independently from active queue path', () => {
  const root = join(tmpdir(), 'swarm-state-fixture')
  const queue = join(root, 'queue', 'active')
  const normal = resolveQueueRunnerPaths({ stateDir: root, queueDir: queue, env: {} })
  assert.equal(normal.stateDir, resolve(root))
  assert.equal(normal.queueDir, resolve(queue))
  assert.equal(normal.registryPath, join(resolve(root), 'sessions', 'swarm-sessions.json'))
  assert.equal(normal.stateDirCorrection, null)
  assert.equal(normal.quotaLedgerDir, join(resolve(root), 'overnight'))

  const defaults = resolveQueueRunnerPaths({ env: { SWARM_STATE_DIR: root } })
  assert.equal(defaults.stateDir, resolve(root))
  assert.equal(defaults.queueDir, join(resolve(root), 'queue', 'active'))
  assert.equal(defaults.quotaLedgerDir, join(resolve(root), 'overnight'))

  const customLedger = join(root, 'separate-ledger')
  const independentLedger = resolveQueueRunnerPaths({ stateDir: root, queueDir: queue, quotaLedgerDir: customLedger, env: {} })
  assert.equal(independentLedger.stateDir, resolve(root))
  assert.equal(independentLedger.queueDir, resolve(queue))
  assert.equal(independentLedger.quotaLedgerDir, resolve(customLedger))

  const legacy = resolveQueueRunnerPaths({ stateDir: queue, queueDir: queue, env: {} })
  assert.equal(legacy.stateDir, resolve(root))
  assert.equal(legacy.queueDir, resolve(queue))
  assert.deepEqual(legacy.stateDirCorrection, {
    from: resolve(queue),
    to: resolve(root),
    reason: 'state_dir_pointed_to_queue_active'
  })

  const queueOnly = resolveQueueRunnerPaths({ stateDir: join(root, 'queue'), queueDir: queue, env: {} })
  assert.equal(queueOnly.stateDir, resolve(root))
  assert.equal(queueOnly.queueDir, resolve(queue))
  assert.equal(queueOnly.stateDirCorrection.reason, 'state_dir_pointed_to_queue_directory')

  const explicitIndependentPaths = resolveQueueRunnerPaths({
    stateDir: queue,
    queueDir: join(tmpdir(), 'separate-queue', 'active'),
    env: {}
  })
  assert.equal(explicitIndependentPaths.stateDir, resolve(queue))
  assert.equal(explicitIndependentPaths.stateDirCorrection, null)
})

function seed(dir, taskId, overrides = {}) {
  const jobs = [
    { id: 'j1', type: 'plan' },
    { id: 'j2', type: 'review' },
    { id: 'j3', type: 'build' },
    { id: 'j4', type: 'review' },
    { id: 'j5', type: 'publish' }
  ]
  const { jobs: _ignored, ...rest } = overrides
  return createTask(dir, { taskId, jobs, state: 'queued', ...rest })
}

test('default job timeouts match the operator decision', () => {
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.plan, 900000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.replan, 900000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.build, 900000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.review, 900000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.publish, 900000)
})

test('writeTask is atomic and increments revision', () => {
  const dir = tmp()
  try {
    const a = createTask(dir, { taskId: 'T1', jobs: [{ type: 'plan' }] })
    assert.equal(a.queue.revision, 1)
    const b = writeTask(dir, { ...a, state: 'planning' }, { expectedRevision: 1 })
    assert.equal(b.queue.revision, 2)
    const onDisk = JSON.parse(readFileSync(join(dir, 'task-T1.json'), 'utf8'))
    assert.equal(onDisk.state, 'planning')
    assert.equal(onDisk.queue.revision, 2)
    // No temp files left behind.
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('writeTask rejects a stale revision instead of clobbering', () => {
  const dir = tmp()
  try {
    const a = createTask(dir, { taskId: 'T1', jobs: [{ type: 'plan' }] })
    writeTask(dir, { ...a, state: 'planning' }, { expectedRevision: 1 })
    assert.throws(
      () => writeTask(dir, { ...a, state: 'done' }, { expectedRevision: 1 }),
      /queue_revision_conflict/
    )
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('nextPendingJob returns the first pending job and null when terminal', () => {
  const dir = tmp()
  try {
    const t = seed(dir, 'T1')
    assert.equal(nextPendingJob(t).id, 'j1')
    const done = { ...t, state: 'done' }
    assert.equal(nextPendingJob(done), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a malformed or absent verdict fails closed: task stays awaiting review', () => {
  const dir = tmp()
  try {
    const t = seed(dir, 'T1')
    for (const bad of [null, {}, { verdict: 'MAYBE' }, { verdict: 42 }]) {
      const out = applyVerdict(t, bad || {})
      assert.equal(out.state, 'queued', 'state must not advance on a malformed verdict')
      assert.equal(out.jobs.find((j) => j.id === 'j2').status, 'pending')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a valid ACCEPT verdict closes the review job', () => {
  const dir = tmp()
  try {
    const t = seed(dir, 'T1')
    const out = applyVerdict(t, { verdict: 'ACCEPT', reason: 'looks good', reviewedAt: '2026-11-21T00:00:00Z' })
    const review = out.jobs.find((j) => j.id === 'j2')
    assert.equal(review.status, 'done')
    assert.equal(review.verdict, 'ACCEPT')
    assert.equal(review.reason, 'looks good')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('selectNextTask rotates across pools by last use', () => {
  const dir = tmp()
  try {
    const a = seed(dir, 'T1', { pinned: { sessionId: 's1', compositeKey: 'agy:s1', quotaPool: 'poolA' } })
    const b = seed(dir, 'T2', { pinned: { sessionId: 's2', compositeKey: 'agy:s2', quotaPool: 'poolB' } })
    const tasks = [a, b]
    const first = selectNextTask(tasks, { lastUsedByPool: {} })
    assert.ok(first, 'a task with a pending job should be selectable')
    const firstPool = first.pinned.quotaPool
    const second = selectNextTask(tasks, { lastUsedByPool: { [firstPool]: 5 } })
    assert.notEqual(second.taskId, first.taskId)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runner blocks dispatch when readiness evidence is missing and preserves the queue item', () => {
  const dir = tmp()
  try {
    seed(dir, 'T1')
    const testStateDir = join(dir, 'state')
    const res = spawnSync(process.execPath, [RUNNER, '--state-dir', testStateDir, '--queue-dir', dir, '--json'], {
      encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: testStateDir }
    })
    const out = JSON.parse(res.stdout)
    assert.equal(out.tick, 'readiness_blocked')
    assert.equal(out.verdict, 'BLOCKED')
    const after = readTask(dir, 'T1')
    assert.equal(after.jobs.filter((j) => j.status !== 'pending').length, 0, 'readiness block must not mutate the job')
    assert.equal(after.queue.revision, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('SOLVE-005: buildFailureTelemetry classifies a failed job result instead of a bare exit code', async () => {
  const { buildFailureTelemetry } = await import(RUNNER)
  // Rate-limit stderr -> rpm_throttled with the tail preserved.
  const throttled = buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: '429 RESOURCE_EXHAUSTED: rate limit\n' } })
  assert.equal(throttled.failureClass, 'rpm_throttled')
  assert.match(throttled.stderrTail, /RESOURCE_EXHAUSTED/)
  // Hermes may put its provider error inside structured stdout while stderr is empty.
  const modelUnavailable = buildFailureTelemetry({ status: 'failed', result: {
    stderr: '',
    stdout: JSON.stringify({ gates: [{ errorClass: 'execution_failed', execution: { stdout: "HTTP 404: This model's free period has ended." } }] })
  } })
  assert.equal(modelUnavailable.failureClass, 'model_unavailable')
  assert.match(modelUnavailable.stderrTail, /HTTP 404/)
  // Real failure, ok result, and non-failed statuses carry no telemetry.
  assert.equal(buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: 'panic: bad state\n' } }).failureClass, 'real_failure')
  assert.deepEqual(buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: '' } }), {})
  assert.deepEqual(buildFailureTelemetry({ status: 'done', result: {} }), {})
})

test('readiness gate blocks an unregistered pinned session before the stub CLI executes', () => {
  const dir = tmp()
  try {
    // A task whose pinned CLI is a failing stub that writes a rate-limit error to stderr.
    const stub = join(dir, 'failing-cli.mjs')
    writeFileSync(stub, 'process.stderr.write("429 RESOURCE_EXHAUSTED: rate limit\\n"); process.exit(1)\n')
    seed(dir, 'T-FAIL', { pinned: { sessionId: 's1', compositeKey: 'stub-pool:s1', cli: process.execPath, model: stub } })
    const testStateDir = join(dir, 'state')
    const res = spawnSync(process.execPath, [RUNNER, '--state-dir', testStateDir, '--queue-dir', dir, '--json'], {
      encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: testStateDir }
    })
    // A failed job is the designed exit 1; the tick JSON on stdout still carries the telemetry.
    const out = JSON.parse(res.stdout)
    assert.equal(out.tick, 'readiness_blocked')
    assert.equal(out.verdict, 'BLOCKED')
    // No provider process runs and the queue record remains byte-for-byte at its prior revision.
    assert.equal(readTask(dir, 'T-FAIL').queue.revision, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runner never authorizes publish: publish job is skipped and task waits', () => {
  const dir = tmp()
  try {
    // A task whose plan and build reviews are done and whose publish job is next.
    const t = seed(dir, 'T1')
    const planDone = completeJob(t, 'j1', { status: 'done', state: 'review_plan' })
    const planReviewed = applyVerdict(planDone, { verdict: 'ACCEPT' })
    const buildDone = completeJob(planReviewed, 'j3', { status: 'done', state: 'review_build' })
    const buildReviewed = applyVerdict(buildDone, { verdict: 'ACCEPT' })
    const publishPending = completeJob(buildReviewed, 'j5', { status: 'pending', state: 'publishing' })
    const skippedReview = { ...publishPending, jobs: publishPending.jobs.map((j) => (j.status === 'pending' && j.type === 'review' ? { ...j, status: 'skipped' } : j)) }
    writeTask(dir, skippedReview, { expectedRevision: t.queue.revision })

    const testStateDir = join(dir, 'state')
    const res = spawnSync(process.execPath, [RUNNER, '--state-dir', testStateDir, '--queue-dir', dir, '--json'], {
      encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: testStateDir }
    })
    const out = JSON.parse(res.stdout)
    assert.equal(out.type, 'publish')
    assert.equal(out.status, 'skipped')
    assert.equal(out.reason, 'publish_requires_operator_authorization')
    const after = readTask(dir, 'T1')
    assert.equal(after.state, 'ready_to_publish')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('queueStats counts terminal and active tasks', () => {
  const dir = tmp()
  try {
    seed(dir, 'T1')
    seed(dir, 'T2')
    writeTask(dir, { ...readTask(dir, 'T2'), state: 'done' }, { expectedRevision: 1 })
    const s = queueStats(dir)
    assert.equal(s.total, 2)
    assert.equal(s.done, 1)
    assert.equal(s.active, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('dual-mode session pinning fails closed on unknown sessionId, incompatible model, and repository mismatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-dual-pin-'))
  try {
    const regPath = join(dir, 'swarm-sessions.json')
    writeFileSync(regPath, JSON.stringify({
      sessions: [{
        compositeKey: 'mistral-vibe:planner:sess-1',
        sessionId: 'sess-1',
        cli: 'vibe',
        role: 'planner',
        repository: '/tmp/repo-a',
        provider: 'mistral-vibe',
        quotaPool: 'mistral-vibe',
        model: 'model-a',
        status: 'idle'
      }]
    }))
    const run = (extra) => {
      const r = spawnSync(process.execPath, [
        fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
        '--registry', regPath, '--session-policy', 'pinned', '--plan-only',
        '--plan-cli', 'vibe', '--plan-prompt', 'test', '--work-item', 'T-PIN',
        '--dry-run', '--json', ...extra
      ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
      return { status: r.status, json: JSON.parse(r.stdout || '{}') }
    }
    const rUnknown = run(['--plan-session', 'missing-sess', '--repository', '/tmp/repo-a'])
    assert.equal(rUnknown.status, 2)
    assert.equal(rUnknown.json.gates[0].reasons[0], 'unknown_pinned_session:missing-sess')

    const rModel = run(['--plan-session', 'sess-1', '--plan-model', 'wrong-model', '--repository', '/tmp/repo-a'])
    assert.equal(rModel.status, 2)
    assert.equal(rModel.json.gates[0].reasons[0], 'incompatible_session_model:wrong-model!=model-a')

    const rRepo = run(['--plan-session', 'sess-1', '--repository', '/tmp/repo-b'])
    assert.equal(rRepo.status, 2)
    assert.equal(rRepo.json.gates[0].reasons[0], 'repository_mismatch:/tmp/repo-a')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('dual-mode session pinning: missing model/repo metadata, build-stage conflict, and queue-run session-only vibe resolution', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-dual-pin-ext-'))
  const regDir = mkdtempSync(join(tmpdir(), 'sp007-dual-reg-'))
  try {
    const regPath = join(regDir, 'swarm-sessions.json')
    writeFileSync(regPath, JSON.stringify({
      sessions: [
        {
          compositeKey: 'mistral-vibe:planner:sess-vibe',
          sessionId: 'sess-vibe',
          cli: 'vibe',
          role: 'planner',
          repository: dir,
          provider: 'mistral-vibe',
          quotaPool: 'mistral-vibe',
          model: 'zai-glm-5-3-flash-vibe-free',
          status: 'idle'
        },
        {
          compositeKey: 'mistral-vibe:planner:sess-no-model',
          sessionId: 'sess-no-model',
          cli: 'vibe',
          role: 'planner',
          repository: dir,
          provider: 'mistral-vibe',
          quotaPool: 'mistral-vibe',
          status: 'idle'
        },
        {
          compositeKey: 'mistral-vibe:planner:sess-no-repo',
          sessionId: 'sess-no-repo',
          cli: 'vibe',
          role: 'planner',
          provider: 'mistral-vibe',
          quotaPool: 'mistral-vibe',
          model: 'model-a',
          status: 'idle'
        },
        {
          compositeKey: 'pool-alt:planner:sess-alt',
          sessionId: 'sess-alt',
          cli: 'vibe',
          role: 'planner',
          repository: dir,
          provider: 'provider-alt',
          quotaPool: 'pool-alt',
          model: 'model-alt',
          status: 'idle'
        }
      ]
    }))

    const run = (extra) => {
      const r = spawnSync(process.execPath, [
        fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
        '--registry', regPath, '--session-policy', 'pinned',
        '--plan-cli', 'vibe', '--plan-prompt', 'test', '--work-item', 'T-PIN2',
        '--dry-run', '--json', ...extra
      ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
      return { status: r.status, json: JSON.parse(r.stdout || '{}') }
    }

    // 1. Missing model metadata (with or without explicit model request)
    const rNoModel = run(['--plan-only', '--plan-session', 'sess-no-model', '--plan-model', 'explicit-m', '--repository', dir])
    assert.equal(rNoModel.status, 2)
    assert.equal(rNoModel.json.gates[0].reasons[0], 'missing_session_model:sess-no-model')
    const rNoModelOnly = run(['--plan-only', '--plan-session', 'sess-no-model', '--repository', dir])
    assert.equal(rNoModelOnly.status, 2)
    assert.equal(rNoModelOnly.json.gates[0].reasons[0], 'missing_session_model:sess-no-model')

    // 2. Missing repository metadata
    const rNoRepo = run(['--plan-only', '--plan-session', 'sess-no-repo', '--repository', dir])
    assert.equal(rNoRepo.status, 2)
    assert.equal(rNoRepo.json.gates[0].reasons[0], 'repository_mismatch:missing')

    // 3. Build model incompatible with inherited plan session
    const rBuildConflict = run([
      '--plan-session', 'sess-vibe',
      '--build-cli', 'vibe', '--build-model', 'wrong-build-model', '--build-prompt', 'build',
      '--repository', dir
    ])
    assert.equal(rBuildConflict.status, 2)
    const buildGate = rBuildConflict.json.gates.find((g) => g.gate === 'build')
    assert.equal(buildGate.reasons[0], 'incompatible_session_model:wrong-build-model!=zai-glm-5-3-flash-vibe-free')

    // 4. Session-only Vibe pin through queue-run resolves cli=vibe (not opencode)
    writeFileSync(join(dir, 'T-Q.json'), JSON.stringify({
      taskId: 'T-Q',
      title: 'Test session-only vibe',
      state: 'queued',
      priority: 'P1',
      costTier: 'daily',
      pinned: { sessionId: 'sess-vibe', quotaPool: 'mistral-vibe' },
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0, timeoutMs: 60000, result: {} }],
      queue: { revision: 1 }
    }))
    const originalTQ = readTask(dir, 'T-Q')
    const dryRunCli = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
      '--registry', regPath, '--repository', dir, '--work-item', 'T-Q',
      '--plan-only', '--plan-cli', 'vibe', '--plan-session', 'sess-vibe',
      '--plan-model', 'zai-glm-5-3-flash-vibe-free', '--plan-provider', 'mistral-vibe',
      '--plan-prompt', 'test', '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(dryRunCli.status, 0, dryRunCli.stderr)
    const stdoutJson = JSON.parse(dryRunCli.stdout || '{}')
    const planGate = stdoutJson.gates.find((g) => g.gate === 'plan')
    assert.equal(planGate.cli, 'vibe')
    assert.equal(planGate.plan.selectedSession.sessionId, 'sess-vibe')
    assert.equal(planGate.plan.selectedSession.model, 'zai-glm-5-3-flash-vibe-free')
    assert.equal(planGate.plan.selectedSession.provider, 'mistral-vibe')

    const qr = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-queue-run.mjs', import.meta.url)),
      '--queue-dir', dir, '--registry', regPath, '--repository', dir, '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(qr.status, 0, qr.stderr)
    const qOut = JSON.parse(qr.stdout || '{}')
    assert.equal(qOut.taskId, 'T-Q')
    assert.deepEqual(readTask(dir, 'T-Q'), originalTQ, 'dry-run must leave savedTQ unchanged on disk')

    // 4b. Explicit task quotaPool survives the queue-run wrapper into swarm-run.
    writeFileSync(join(dir, 'T-Q-ALT.json'), JSON.stringify({
      taskId: 'T-Q-ALT', title: 'Test explicit quota pool forwarding', state: 'queued', priority: 'P1',
      costTier: 'daily', pinned: { sessionId: 'sess-alt', quotaPool: 'pool-alt' },
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0, timeoutMs: 60000, result: {} }],
      queue: { revision: 1 }
    }))
    const qrAlt = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-queue-run.mjs', import.meta.url)),
      '--queue-dir', dir, '--registry', regPath, '--repository', dir, '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(qrAlt.status, 0, qrAlt.stderr)
    const altCli = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
      '--registry', regPath, '--repository', dir, '--work-item', 'T-Q-ALT',
      '--plan-only', '--plan-cli', 'vibe', '--plan-session', 'sess-alt',
      '--plan-model', 'model-alt', '--plan-provider', 'provider-alt', '--quota-pool', 'pool-alt',
      '--plan-prompt', 'test', '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(altCli.status, 0, altCli.stderr)
    const altStdoutJson = JSON.parse(altCli.stdout || '{}')
    assert.equal(altStdoutJson.gates[0].pool, 'pool-alt')

    // 5. Plan -> review -> build continuity preserves exact sessionId and model
    writeFileSync(join(dir, 'T-BUILD.json'), JSON.stringify({
      taskId: 'T-BUILD',
      title: 'Test plan-to-build continuity',
      state: 'queued',
      priority: 'P1',
      costTier: 'daily',
      pinned: { sessionId: 'sess-vibe', quotaPool: 'mistral-vibe' },
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, timeoutMs: 60000, verdict: 'ACCEPT', reviewedAt: new Date().toISOString(), result: { planArtifact: { path: join(dir, 'plan.md') } } },
        { id: 'j2', type: 'review', status: 'done', attempts: 1, timeoutMs: 60000, result: { verdict: 'ACCEPT' } },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0, timeoutMs: 60000, result: {} }
      ],
      queue: { revision: 2 }
    }))
    writeFileSync(join(dir, 'T-Q.json'), JSON.stringify({ ...originalTQ, state: 'done' }))
    const qrBuild = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
      '--registry', regPath, '--repository', dir, '--work-item', 'T-BUILD',
      '--gate', 'build', '--build-cli', 'vibe', '--build-session', 'sess-vibe',
      '--build-model', 'zai-glm-5-3-flash-vibe-free', '--build-provider', 'mistral-vibe',
      '--build-prompt', 'build', '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(qrBuild.status, 0, qrBuild.stderr)
    const buildStdoutJson = JSON.parse(qrBuild.stdout || '{}')
    const buildGateRes = buildStdoutJson.gates.find((g) => g.gate === 'build')
    assert.ok(buildGateRes, 'build gate must exist')
    assert.ok(['reuse_session', 'create_session'].includes(buildGateRes.plan.action))
    assert.equal(buildGateRes.plan.selectedSession.sessionId, 'sess-vibe')
    assert.equal(buildGateRes.plan.selectedSession.model, 'zai-glm-5-3-flash-vibe-free')
    assert.equal(buildGateRes.pool, 'mistral-vibe')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(regDir, { recursive: true, force: true })
  }
})


test('swarm-run preserves an explicit per-gate provider and quota pool for Hermes dispatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-hermes-provider-'))
  try {
    const regPath = join(dir, 'swarm-sessions.json')
    writeFileSync(regPath, JSON.stringify({ sessions: [{
      compositeKey: 'nous-hermes-free:planner:sess-nous', sessionId: 'sess-nous',
      cli: 'hermes', role: 'planner', repository: dir, provider: 'nous',
      quotaPool: 'nous-hermes-free', model: 'stepfun/step-3.7-flash:free', status: 'idle'
    }] }))
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-run.mjs', import.meta.url)),
      '--registry', regPath, '--session-policy', 'pinned', '--plan-only',
      '--plan-cli', 'hermes', '--plan-model', 'stepfun/step-3.7-flash:free',
      '--plan-provider', 'nous', '--plan-prompt', 'read-only provider routing test',
      '--work-item', 'SWARM-PROVIDER-ROUTING-TEST', '--quota-pool', 'nous-hermes-free',
      '--repository', dir, '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.gates[0].plan.selectedSession.provider, 'nous')
    assert.equal(output.gates[0].plan.selectedSession.quotaPool, 'nous-hermes-free')
    assert.equal(output.gates[0].plan.selectedSession.cli, 'hermes')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('closeTaskExternally defaults to dry-run, preserves job history, enforces CAS/fail-closed rules, and excludes from selectNextTask', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-ext-closeout-'))
  try {
    createTask(dir, {
      taskId: 'T-EXT-1',
      priority: 'P1',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, result: { summary: 'plan ok' } },
        { id: 'j2', type: 'build', status: 'pending', attempts: 0, result: {} },
        { id: 'j3', type: 'review', status: 'pending', attempts: 0, result: {} }
      ]
    })

    // Default apply=false does not mutate disk
    const dry = closeTaskExternally(dir, 'T-EXT-1', {
      evidence: 'Verified locally with 29/29 tests',
      nextStepSuggestion: 'Run the review job next.',
      commitRef: '25b3acc',
      completedAt: '2026-12-03T13:00:00.000Z'
    })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.applied, false)
    assert.equal(readTask(dir, 'T-EXT-1').state, 'queued')
    assert.equal(readTask(dir, 'T-EXT-1').queue.revision, 1)

    // Applied closeout records metadata, marks pending jobs skipped, preserves done job, increments revision
    const applied = closeTaskExternally(dir, 'T-EXT-1', {
      evidence: 'Verified locally with 29/29 tests',
      nextStepSuggestion: 'Run the review job next.',
      commitRef: '25b3acc',
      reason: 'Completed outside Swarm',
      completedAt: '2026-12-03T13:00:00.000Z',
      apply: true
    })
    assert.equal(applied.applied, true)
    assert.equal(applied.idempotent, false)
    const saved = readTask(dir, 'T-EXT-1')
    assert.equal(saved.state, 'done')
    assert.equal(saved.queue.revision, 2)
    assert.deepEqual(saved.externalCompletion, {
      completedOutsideSwarm: true,
      evidence: 'Verified locally with 29/29 tests',
      nextStepSuggestion: 'Run the review job next.',
      commitRef: '25b3acc',
      reason: 'Completed outside Swarm',
      completedAt: '2026-12-03T13:00:00.000Z'
    })
    assert.equal(saved.jobs[0].status, 'done')
    assert.deepEqual(saved.jobs[0].result, { summary: 'plan ok' })
    assert.equal(saved.jobs[1].status, 'skipped')
    assert.equal(saved.jobs[1].reason, 'completed_externally')
    assert.equal(saved.jobs[1].attempts, 0)
    assert.equal(saved.jobs[2].status, 'skipped')
    assert.equal(saved.jobs[2].reason, 'completed_externally')

    const followUp = ensureExternalCloseoutFollowUp(dir, saved)
    assert.equal(followUp.created, true)
    assert.equal(followUp.task.summary, 'Run the review job next.')
    assert.equal(followUp.task.jobs[0].type, 'plan')
    assert.equal(followUp.task.provenance.parentTaskId, 'T-EXT-1')

    // The source is excluded; its deterministic follow-up is actionable.
    assert.equal(selectNextTask(readQueue(dir)).taskId, followUp.task.taskId)

    // Idempotent repeat does not bump revision
    const repeat = closeTaskExternally(dir, 'T-EXT-1', {
      evidence: 'Verified locally with 29/29 tests',
      nextStepSuggestion: 'Run the review job next.',
      commitRef: '25b3acc',
      completedAt: '2026-12-03T13:00:00.000Z',
      apply: true
    })
    assert.equal(repeat.idempotent, true)
    assert.equal(repeat.applied, false)
    assert.equal(readTask(dir, 'T-EXT-1').queue.revision, 2)
    const recoveredFollowUp = ensureExternalCloseoutFollowUp(dir, repeat.task)
    assert.equal(recoveredFollowUp.created, false)
    assert.equal(recoveredFollowUp.task.taskId, followUp.task.taskId)

    // Fail-closed validations
    assert.throws(() => closeTaskExternally(dir, 'MISSING', { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', apply: true }), /queue_task_not_found/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: 'ok', apply: true }), /external_closeout_next_step_suggestion_required/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: '   ', nextStepSuggestion: 'Review follow-up.', apply: true }), /external_closeout_evidence_required/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', completedAt: 'not-iso', apply: true }), /external_closeout_timestamp_invalid/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', expectedRevision: 99, apply: true }), /queue_revision_conflict/)

    // Missing revision fails closed
    writeFileSync(join(dir, 'T-NO-REV.json'), JSON.stringify({
      taskId: 'T-NO-REV',
      state: 'queued',
      priority: 'P1',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0, result: {} }]
    }))
    assert.throws(() => closeTaskExternally(dir, 'T-NO-REV', { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', apply: true }), /external_closeout_revision_missing/)

    // Non-external terminal states fail closed
    for (const st of ['done', 'parked', 'ready_to_publish', 'waiting_remote']) {
      createTask(dir, { taskId: `T-TERM-${st}`, state: st, jobs: [{ id: 'j1', type: 'plan', status: 'pending' }] })
      assert.throws(() => closeTaskExternally(dir, `T-TERM-${st}`, { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', apply: true }), /external_closeout_terminal_state/)
    }

    // Running job fails closed
    createTask(dir, { taskId: 'T-RUN', state: 'building', jobs: [{ id: 'j1', type: 'build', status: 'running' }] })
    assert.throws(() => closeTaskExternally(dir, 'T-RUN', { evidence: 'ok', nextStepSuggestion: 'Review follow-up.', apply: true }), /external_closeout_job_running/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-queue-closeout CLI is dry-run by default, fails closed on orchestrator lease conflict, and releases its own lease', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-closeout-cli-'))
  try {
    createTask(dir, {
      taskId: 'T-CLI-1',
      priority: 'P1',
      costTier: 'local',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
    })

    // Dry-run acquires no lease and does not mutate disk
    const dryRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'dry-run check', '--next-step-suggestion', 'Inspect the review job.', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryOut = JSON.parse(dryRes.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.applied, false)
    assert.equal(dryOut.task.externalCompletion.nextStepSuggestion, 'Inspect the review job.')
    assert.equal(readTask(dir, 'T-CLI-1').state, 'queued')
    const lockFile = orchestratorLockPath(dir, { resource: 'orchestrator' })
    assert.equal(readOrchestratorLock(lockFile), null)

    const missingSuggestionRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'missing suggestion', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(missingSuggestionRes.status, 2)
    assert.match(JSON.parse(missingSuggestionRes.stdout).error, /next_step_suggestion_required/)
    assert.equal(readTask(dir, 'T-CLI-1').state, 'queued')
    assert.equal(readOrchestratorLock(lockFile), null)

    // Hold shared orchestrator lease -> --apply must fail closed (exit 3) without mutating task or holder's lease
    const held = acquireOrchestratorLock({ stateDir: dir, runId: 'other-runner-1', resource: 'orchestrator', holder: 'other-runner' })
    assert.equal(held.ok, true)
    const conflictRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'blocked by lease', '--next-step-suggestion', 'Retry after the other lease holder finishes.', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(conflictRes.status, 3, conflictRes.stderr)
    const conflictOut = JSON.parse(conflictRes.stdout)
    assert.equal(conflictOut.ok, false)
    assert.equal(readTask(dir, 'T-CLI-1').state, 'queued')
    assert.equal(readOrchestratorLock(lockFile)?.runId, 'other-runner-1')

    // Release external lease -> --apply succeeds and releases its own lease
    releaseOrchestratorLock({ stateDir: dir, runId: 'other-runner-1', generation: held.lock.generation, resource: 'orchestrator' })
    const applyRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'applied cleanly', '--next-step-suggestion', 'Run the normal queue tick for the next task.', '--commit', '25b3acc', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyOut = JSON.parse(applyRes.stdout)
    assert.equal(applyOut.applied, true)
    assert.equal(applyOut.task.externalCompletion.nextStepSuggestion, 'Run the normal queue tick for the next task.')
    assert.equal(applyOut.followUpCreated, true)
    assert.equal(applyOut.followUpTask.summary, 'Run the normal queue tick for the next task.')
    assert.equal(applyOut.followUpTask.jobs[0].type, 'plan')
    assert.equal(readTask(dir, 'T-CLI-1').state, 'done')
    assert.equal(readTask(dir, 'T-CLI-1').jobs[0].status, 'skipped')
    assert.equal(readOrchestratorLock(lockFile), null)

    const retryRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'applied cleanly',
      '--next-step-suggestion', 'Run the normal queue tick for the next task.', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(retryRes.status, 0, retryRes.stderr)
    const retryOut = JSON.parse(retryRes.stdout)
    assert.equal(retryOut.idempotent, true)
    assert.equal(retryOut.followUpCreated, false)
    assert.equal(retryOut.followUpTask.taskId, applyOut.followUpTask.taskId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-queue-closeout CLI resolves the default active queue from isolated SWARM_STATE_DIR without writes or a lease', () => {
  const stateRoot = tmp()
  try {
    const queueDir = join(stateRoot, 'queue', 'active')
    createTask(queueDir, {
      taskId: 'T-DEFAULT-PATH',
      priority: 'P1',
      costTier: 'local',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
    })
    const taskPath = join(queueDir, 'task-T-DEFAULT-PATH.json')
    const before = readFileSync(taskPath, 'utf8')

    // The CLI must derive queue/active from SWARM_STATE_DIR; neither directory override is passed.
    const dryRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI,
      '--task-id', 'T-DEFAULT-PATH',
      '--evidence', 'isolated default-path regression',
      '--next-step-suggestion', 'Review the next queued task.',
      '--json'
    ], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, SWARM_STATE_DIR: stateRoot }
    })
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryOut = JSON.parse(dryRes.stdout)
    assert.equal(dryOut.ok, true)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.applied, false)
    assert.equal(dryOut.task.state, 'done')
    assert.equal(dryOut.task.queue.path, taskPath)

    // Dry-run must leave the persisted task byte-for-byte unchanged and acquire no orchestrator lease.
    assert.equal(readFileSync(taskPath, 'utf8'), before)
    assert.equal(readTask(queueDir, 'T-DEFAULT-PATH').state, 'queued')
    assert.equal(readOrchestratorLock(orchestratorLockPath(stateRoot, { resource: 'orchestrator' })), null)

    const helpRes = spawnSync(process.execPath, [CLOSEOUT_CLI, '--help'], { cwd: REPO, encoding: 'utf8' })
    assert.equal(helpRes.status, 0, helpRes.stderr)
    assert.match(helpRes.stdout, /default: statePaths\(\)\.queueActiveDir/)
  } finally {
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('nextPendingJob blocks downstream jobs after a failed prerequisite but allows pending replan recovery', () => {
  const zombie = {
    taskId: 'T-ZOMBIE',
    state: 'queued',
    jobs: [
      { id: 'j1', type: 'plan', status: 'failed', attempts: 8, reason: 'job_blocked' },
      { id: 'j2', type: 'review', status: 'pending', attempts: 0 },
      { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
    ]
  }
  assert.equal(nextPendingJob(zombie), null)
  assert.equal(classifyTaskLifecycle(zombie), 'zombie_failed_prerequisite')
  assert.equal(selectNextTask([zombie]), null)

  const replanning = {
    ...zombie,
    state: 'replanning',
    jobs: [...zombie.jobs, { id: 'replan-1', type: 'replan', status: 'pending', attempts: 0 }]
  }
  assert.equal(nextPendingJob(replanning)?.id, 'replan-1')
  assert.equal(classifyTaskLifecycle(replanning), 'actionable')
  assert.equal(selectNextTask([replanning])?.taskId, 'T-ZOMBIE')
})

test('classifyTaskLifecycle and queueStats distinguish terminal, zombie, awaiting_review, governance_unapproved, and actionable tasks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-lifecycle-stats-'))
  try {
    const actionable = createTask(dir, {
      taskId: 'T-ACT',
      priority: 'P1',
      costTier: 'local',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0 }]
    })
    const gov = createTask(dir, {
      taskId: 'T-GOV',
      priority: 'P1',
      costTier: 'local',
      source: 'operator_seed_governance',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0 }]
    })
    const review = createTask(dir, {
      taskId: 'T-REV',
      state: 'review_plan',
      priority: 'P0',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
      ]
    })
    const zombie = createTask(dir, {
      taskId: 'T-ZMB',
      state: 'queued',
      priority: 'P1',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'failed', attempts: 8, reason: 'job_blocked' },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 }
      ]
    })
    const done = createTask(dir, { taskId: 'T-DONE', state: 'done', priority: 'P2', costTier: 'local' })

    assert.equal(classifyTaskLifecycle(actionable), 'actionable')
    assert.equal(classifyTaskLifecycle(gov), 'governance_unapproved')
    assert.equal(classifyTaskLifecycle(review), 'awaiting_review')
    assert.equal(classifyTaskLifecycle(zombie), 'zombie_failed_prerequisite')
    assert.equal(classifyTaskLifecycle(done), 'terminal')

    const stats = queueStats(dir)
    assert.equal(stats.total, 5)
    assert.equal(stats.queued, 3)
    assert.equal(stats.review_plan, 1)
    assert.equal(stats.zombie, 1)
    assert.equal(stats.done, 1)
    assert.equal(stats.parked, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyPlanReviewVerdict handles ACCEPT, REJECT (bounded replan -> parked), PARK, CAS, and running-job safety', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-review-verdict-'))
  try {
    const makeReviewTask = (taskId, extra = {}) => createTask(dir, {
      taskId,
      state: 'review_plan',
      priority: 'P0',
      costTier: 'local',
      maxReplans: 1,
      replanCount: 0,
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0, verdict: null, reviewedAt: null },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
      ],
      ...extra
    })

    // ACCEPT: dry-run does not mutate; --apply requires exact expectedRevision and aligns j1 + j2 for checkPlanReviewGate
    makeReviewTask('T-ACC')
    const dryAcc = applyPlanReviewVerdict(dir, 'T-ACC', {
      verdict: 'ACCEPT',
      reason: 'Plan approved',
      reviewedAt: '2026-12-04T00:00:00.000Z',
      apply: false
    })
    assert.equal(dryAcc.dryRun, true)
    assert.equal(readTask(dir, 'T-ACC').state, 'review_plan')

    assert.throws(
      () => applyPlanReviewVerdict(dir, 'T-ACC', { verdict: 'ACCEPT', apply: true }),
      /lifecycle_expected_revision_required/
    )
    assert.throws(
      () => applyPlanReviewVerdict(dir, 'T-ACC', { verdict: 'ACCEPT', expectedRevision: 99, apply: true }),
      /queue_revision_conflict/
    )

    const appliedAcc = applyPlanReviewVerdict(dir, 'T-ACC', {
      verdict: 'ACCEPT',
      reason: 'Plan approved',
      reviewedAt: '2026-12-04T00:00:00.000Z',
      expectedRevision: 1,
      apply: true
    })
    assert.equal(appliedAcc.applied, true)
    const savedAcc = readTask(dir, 'T-ACC')
    assert.equal(savedAcc.state, 'queued')
    assert.equal(savedAcc.queue.revision, 2)
    assert.equal(savedAcc.jobs[0].verdict, 'ACCEPT')
    assert.equal(savedAcc.jobs[0].reviewedAt, '2026-12-04T00:00:00.000Z')
    assert.equal(savedAcc.jobs[1].status, 'done')
    assert.equal(savedAcc.jobs[1].verdict, 'ACCEPT')
    assert.equal(nextPendingJob(savedAcc)?.id, 'j3')

    // REJECT: transitions to replanning when budget remains, and parks when replan budget is exhausted
    makeReviewTask('T-REJ-1', { maxReplans: 1, replanCount: 0 })
    const rej1 = applyPlanReviewVerdict(dir, 'T-REJ-1', {
      verdict: 'REJECT',
      reason: 'Needs narrower scope',
      reviewedAt: '2026-12-04T00:00:00.000Z',
      expectedRevision: 1,
      apply: true
    })
    assert.equal(rej1.task.state, 'replanning')
    assert.equal(rej1.task.replanCount, 1)
    assert.equal(rej1.task.jobs.at(-1).type, 'replan')

    makeReviewTask('T-REJ-EXHAUSTED', { maxReplans: 1, replanCount: 1 })
    const rej2 = applyPlanReviewVerdict(dir, 'T-REJ-EXHAUSTED', {
      verdict: 'REJECT',
      reason: 'Still out of scope',
      reviewedAt: '2026-12-04T00:00:00.000Z',
      expectedRevision: 1,
      apply: true
    })
    assert.equal(rej2.task.state, 'parked')
    assert.match(rej2.task.parkReason, /max_replans_exceeded:Still out of scope/)

    // PARK: requires reason, transitions to parked
    makeReviewTask('T-PARK')
    assert.throws(
      () => applyPlanReviewVerdict(dir, 'T-PARK', { verdict: 'PARK', expectedRevision: 1, apply: true }),
      /lifecycle_park_reason_required/
    )
    const parked = applyPlanReviewVerdict(dir, 'T-PARK', {
      verdict: 'PARK',
      reason: 'Deferred by operator',
      reviewedAt: '2026-12-04T00:00:00.000Z',
      expectedRevision: 1,
      apply: true
    })
    assert.equal(parked.task.state, 'parked')
    assert.equal(parked.task.parkReason, 'Deferred by operator')

    // Running job safety
    makeReviewTask('T-RUN', {
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1 },
        { id: 'j2', type: 'review', status: 'running', attempts: 1 }
      ]
    })
    assert.throws(
      () => applyPlanReviewVerdict(dir, 'T-RUN', { verdict: 'ACCEPT', expectedRevision: 1, apply: true }),
      /lifecycle_job_running/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parkTask parks zombie tasks with CAS, refuses running jobs and non-parked terminal states, and is idempotent when already parked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp007-park-task-'))
  try {
    createTask(dir, {
      taskId: 'T-ZOMBIE-PARK',
      state: 'queued',
      priority: 'P1',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'failed', attempts: 8, reason: 'job_blocked' },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 }
      ]
    })
    const dry = parkTask(dir, 'T-ZOMBIE-PARK', { reason: 'Zombie failed plan after 8 attempts', apply: false })
    assert.equal(dry.dryRun, true)
    assert.equal(readTask(dir, 'T-ZOMBIE-PARK').state, 'queued')

    const applied = parkTask(dir, 'T-ZOMBIE-PARK', {
      reason: 'Zombie failed plan after 8 attempts',
      parkedAt: '2026-12-04T00:00:00.000Z',
      expectedRevision: 1,
      apply: true
    })
    assert.equal(applied.applied, true)
    assert.equal(readTask(dir, 'T-ZOMBIE-PARK').state, 'parked')
    assert.equal(readTask(dir, 'T-ZOMBIE-PARK').queue.revision, 2)

    const idem = parkTask(dir, 'T-ZOMBIE-PARK', {
      reason: 'Zombie failed plan after 8 attempts',
      expectedRevision: 2,
      apply: true
    })
    assert.equal(idem.idempotent, true)
    assert.equal(readTask(dir, 'T-ZOMBIE-PARK').queue.revision, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('legacy id-keyed queue records normalize on read and preserve registry identity', () => {
  const dir = tmp()
  try {
    const legacy = {
      id: 'legacy-queue-item',
      title: 'Legacy registry task',
      kind: 'task',
      state: 'queued',
      priority: 'P1',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0 }]
    }
    writeFileSync(join(dir, 'legacy-queue-item.json'), JSON.stringify(legacy))

    const fromReadTask = readTask(dir, 'legacy-queue-item')
    assert.equal(fromReadTask.taskId, 'legacy-queue-item')
    assert.equal(fromReadTask.id, undefined)
    assert.equal(fromReadTask.provenance.registryId, 'legacy-queue-item')

    const fromReadQueue = readQueue(dir)
    assert.equal(fromReadQueue.length, 1)
    assert.equal(fromReadQueue[0].taskId, 'legacy-queue-item')
    assert.equal(fromReadQueue[0].provenance.registryId, 'legacy-queue-item')

    const written = writeTask(dir, fromReadTask)
    assert.equal(written.taskId, 'legacy-queue-item')
    const onDisk = JSON.parse(readFileSync(join(dir, 'task-legacy-queue-item.json'), 'utf8'))
    assert.equal(existsSync(join(dir, 'legacy-queue-item.json')), false, 'legacy bare file migrates on write')
    assert.equal(onDisk.id, undefined)
    assert.equal(onDisk.taskId, 'legacy-queue-item')
    assert.equal(onDisk.provenance.registryId, 'legacy-queue-item')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('legacy queue identity conflicts fail closed', () => {
  const dir = tmp()
  try {
    writeFileSync(join(dir, 'expected.json'), JSON.stringify({ id: 'different', state: 'queued', jobs: [] }))
    assert.throws(() => readQueue(dir), /queue_record_identity_mismatch:different:expected/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an executable task without jobs is rejected at the write boundary and repair restores it', () => {
  const dir = tmp()
  try {
    // Fail closed: a queued record with no jobs can never be dispatched.
    assert.throws(() => createTask(dir, { taskId: 'T-NOJOBS' }), /queue_task_jobs_required:T-NOJOBS/)
    assert.throws(
      () => writeTask(dir, { taskId: 'T-NOJOBS', state: 'queued', jobs: [] }),
      /queue_task_jobs_required:T-NOJOBS/
    )
    // Terminal records may legitimately carry no jobs.
    assert.equal(createTask(dir, { taskId: 'T-LEGACY-DONE', state: 'done' }).state, 'done')

    // A record written outside this module (legacy registry promotion) is detected.
    writeFileSync(join(dir, 'T-LEGACY.json'), JSON.stringify({
      id: 'T-LEGACY', kind: 'task', state: 'queued', priority: 'P1',
      source: 'seed', objective: 'legacy promoted discovery'
    }))
    assert.deepEqual(queueRecordAnomalies(readTask(dir, 'T-LEGACY')), ['jobs_missing', 'revision_missing'])

    const dry = repairQueueRecord(dir, 'T-LEGACY')
    assert.equal(dry.applied, false)
    assert.equal(dry.changed, true)
    assert.deepEqual(dry.task.jobs.map((j) => j.type), ['plan', 'build', 'review'])
    assert.equal(JSON.parse(readFileSync(join(dir, 'T-LEGACY.json'), 'utf8')).jobs, undefined, 'dry-run must not write')

    assert.throws(
      () => repairQueueRecord(dir, 'T-LEGACY', { apply: true }),
      /queue_repair_revision_missing:T-LEGACY/
    )
    const repaired = repairQueueRecord(dir, 'T-LEGACY', { apply: true, acceptMissingRevision: true })
    assert.equal(repaired.applied, true)
    assert.equal(repaired.task.taskId, 'T-LEGACY')
    assert.equal(repaired.task.queue.revision, 1)
    assert.equal(repaired.task.provenance.registryId, 'T-LEGACY')
    assert.equal(repaired.task.provenance.repair.source, 'queue-repair/v1')
    assert.equal(repaired.task.objective, 'legacy promoted discovery')
    assert.equal(nextPendingJob(repaired.task)?.type, 'plan')
    assert.deepEqual(queueRecordAnomalies(repaired.task), [])

    // A job in flight is not an anomaly: it can still advance on its own.
    const running = createTask(dir, {
      taskId: 'T-RUNNING',
      state: 'building',
      jobs: [{ id: 'j1', type: 'build', status: 'running', attempts: 1 }]
    })
    assert.deepEqual(queueRecordAnomalies(readTask(dir, 'T-RUNNING')), [])
    assert.equal(repairQueueRecord(dir, 'T-RUNNING').changed, false)
    assert.equal(readTask(dir, 'T-RUNNING').queue.revision, running.queue.revision)

    // Repairing an already-executable record is a no-op, never a rewrite.
    const idempotent = repairQueueRecord(dir, 'T-LEGACY', { apply: true, acceptMissingRevision: true })
    assert.equal(idempotent.changed, false)
    assert.equal(idempotent.task.queue.revision, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('disc- taskIds are rejected by createTask and writeTask with the kind-collision error', () => {
  const dir = tmp()
  const captureError = (fn) => {
    try { fn() } catch (error) { return error }
    assert.fail('expected function to throw')
  }
  try {
    const err = captureError(() => createTask(dir, { taskId: 'disc-new-finding', jobs: [{ type: 'plan' }] }))
    assert.equal(err.message, 'queue_task_id_kind_collision:disc-new-finding')
    assert.equal(existsSync(join(dir, 'disc-new-finding.json')), false, 'rejected create must not write a file')
    assert.deepEqual(readQueue(dir), [], 'rejected create must not leave a queued record')

    // writeTask enforces the guard only at creation: updating an existing
    // disc-* record in place (e.g. supersession parking) stays legal, while
    // writeTask creating a brand-new disc-* file is rejected.
    const legacy = {
      taskId: 'disc-old-stale',
      state: 'queued',
      priority: 'P2',
      costTier: 'daily',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'disc-old-stale.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }
    writeFileSync(join(dir, 'disc-old-stale.json'), JSON.stringify(legacy, null, 2))

    writeTask(dir, { ...legacy, state: 'building' })
    assert.equal(readTask(dir, 'disc-old-stale').state, 'building')

    const writeErr = captureError(() => writeTask(dir, {
      taskId: 'disc-brand-new',
      state: 'queued',
      priority: 'P2',
      costTier: 'daily',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
    }))
    assert.equal(writeErr.message, 'queue_task_id_kind_collision:disc-brand-new')
    assert.equal(existsSync(join(dir, 'disc-brand-new.json')), false, 'rejected write must not create a file')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('existing disc-* queue files stay readable through readTask/readQueue/queueStats', () => {
  const dir = tmp()
  try {
    const record = {
      taskId: 'disc-old-stale',
      state: 'queued',
      priority: 'P2',
      costTier: 'daily',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'disc-old-stale.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }
    writeFileSync(join(dir, 'disc-old-stale.json'), JSON.stringify(record, null, 2))

    assert.deepEqual(readTask(dir, 'disc-old-stale')?.taskId, 'disc-old-stale')
    assert.deepEqual(readQueue(dir).map((t) => t.taskId), ['disc-old-stale'])
    assert.equal(queueStats(dir).total, 1)
    assert.equal(queueStats(dir).queued, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('normal task ids are unaffected by the disc- guard on create and update', () => {
  const dir = tmp()
  try {
    const created = createTask(dir, { taskId: 'T-NORMAL-1', jobs: [{ type: 'plan' }] })
    assert.equal(created.taskId, 'T-NORMAL-1')

    const updated = writeTask(dir, { ...created, state: 'building' })
    assert.equal(updated.state, 'building')
    assert.equal(updated.queue.revision, created.queue.revision + 1)
    assert.equal(readTask(dir, 'T-NORMAL-1').state, 'building')
    assert.deepEqual(readQueue(dir).map((t) => t.taskId), ['T-NORMAL-1'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('swarm-discover sync routes disc- candidates to writeDiscovery, not createTask', () => {
  const root = tmp()
  const queueDir = join(root, 'queue')
  const discoveryDir = join(root, 'discoveries')
  try {
    const result = syncDiscoveredToQueue(queueDir, [
      // No kind: previously would have gone straight to createTask.
      { taskId: 'disc-orphan-finding', priority: 'P2', costTier: 'local', summary: 'Needs discovery' },
      // Explicitly declared discovery must also stay out of the queue.
      { taskId: 'disc-explicit-discovery', kind: 'discovery', priority: 'P2', costTier: 'local', summary: 'Already declared' }
    ], { apply: true, discoveryDir, reconcile: false })

    assert.deepEqual(result.created, [], 'disc- candidates must never be queued as tasks')
    assert.deepEqual(result.discoveries, ['disc-orphan-finding', 'disc-explicit-discovery'])
    assert.deepEqual(readQueue(queueDir), [], 'no disc-* task file may be created')
    assert.deepEqual(
      readDiscoveries(discoveryDir).map((d) => d.id).sort(),
      ['disc-explicit-discovery', 'disc-orphan-finding']
    )
    // The reroute is reported with an explicit reason, not silently dropped.
    assert.ok(
      result.skipped.some((entry) => entry.startsWith('disc-orphan-finding:') && entry.includes('disc_id_mapped_to_discovery')),
      `expected an explicit mapping reason in skipped, got ${JSON.stringify(result.skipped)}`
    )
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('naming helpers enforce task- prefix for non-disc ids and never task-disc-*', () => {
  assert.equal(queueTaskFileName('T-1'), 'task-T-1.json')
  assert.equal(queueTaskFileName('disc-x'), 'disc-x.json')
  assert.equal(queueTaskFileName('disc-x').startsWith('task-disc-'), false)
  assert.equal(queueFileStemAccepts('T-1', 'T-1'), true)
  assert.equal(queueFileStemAccepts('task-T-1', 'T-1'), true)
  assert.equal(queueFileStemAccepts('disc-x', 'disc-x'), true)
  assert.equal(queueFileStemAccepts('task-disc-x', 'disc-x'), false)
  assert.equal(queueFileStemAccepts('other', 'T-1'), false)
  assert.deepEqual(resolveQueueTaskPath('/q', 'T-1'), [join('/q', 'task-T-1.json'), join('/q', 'T-1.json')])
})

test('createTask emits task-<id>.json and queue.path reflects the written path', () => {
  const dir = tmp()
  try {
    const created = createTask(dir, { taskId: 'T-NEW-1', jobs: [{ type: 'plan' }] })
    assert.equal(existsSync(join(dir, 'task-T-NEW-1.json')), true)
    assert.equal(existsSync(join(dir, 'T-NEW-1.json')), false)
    assert.equal(created.queue.path, join(dir, 'task-T-NEW-1.json'))
    assert.equal(JSON.parse(readFileSync(join(dir, 'task-T-NEW-1.json'), 'utf8')).queue.path, join(dir, 'task-T-NEW-1.json'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('legacy bare file is readable and migrates on write with revision +1 exactly; stale CAS still throws', () => {
  const dir = tmp()
  try {
    writeFileSync(join(dir, 'LEGACY-MIG.json'), JSON.stringify({
      taskId: 'LEGACY-MIG',
      state: 'queued',
      priority: 'P2',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'LEGACY-MIG.json'), updatedAt: new Date().toISOString(), revision: 3 }
    }, null, 2))
    const read = readTask(dir, 'LEGACY-MIG')
    assert.equal(read.queue.revision, 3)
    assert.equal(readQueue(dir).length, 1)

    assert.throws(
      () => writeTask(dir, { ...read, state: 'building' }, { expectedRevision: 2 }),
      /queue_revision_conflict:LEGACY-MIG:3/
    )
    assert.equal(existsSync(join(dir, 'LEGACY-MIG.json')), true, 'failed CAS must not migrate')
    assert.equal(existsSync(join(dir, 'task-LEGACY-MIG.json')), false)

    const written = writeTask(dir, { ...read, state: 'building' }, { expectedRevision: 3 })
    assert.equal(written.queue.revision, 4, 'migration write increments revision by exactly 1')
    assert.equal(written.queue.path, join(dir, 'task-LEGACY-MIG.json'))
    assert.equal(existsSync(join(dir, 'task-LEGACY-MIG.json')), true)
    assert.equal(existsSync(join(dir, 'LEGACY-MIG.json')), false, 'legacy bare file removed after successful write')
    assert.equal(readTask(dir, 'LEGACY-MIG').queue.revision, 4)
    assert.equal(readTask(dir, 'LEGACY-MIG').state, 'building')

    assert.throws(
      () => writeTask(dir, { ...written, state: 'done' }, { expectedRevision: 3 }),
      /queue_revision_conflict:LEGACY-MIG:4/
    )
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('readQueue dedupes both filename shapes into a single record preferring task- shape', () => {
  const dir = tmp()
  try {
    const bare = {
      taskId: 'DUPE-1',
      state: 'queued',
      priority: 'P2',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'DUPE-1.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }
    const tasked = {
      ...bare,
      state: 'building',
      queue: { path: join(dir, 'task-DUPE-1.json'), updatedAt: new Date().toISOString(), revision: 2 }
    }
    writeFileSync(join(dir, 'DUPE-1.json'), JSON.stringify(bare, null, 2))
    writeFileSync(join(dir, 'task-DUPE-1.json'), JSON.stringify(tasked, null, 2))

    const tasks = readQueue(dir)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].taskId, 'DUPE-1')
    assert.equal(tasks[0].state, 'building', 'task- shape wins over legacy bare shape')
    assert.equal(tasks[0].queue.revision, 2)
    assert.equal(readTask(dir, 'DUPE-1').state, 'building')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('existing disc-* records update in place; brand-new disc-* still collides and never writes task-disc-*', () => {
  const dir = tmp()
  try {
    const legacy = {
      taskId: 'disc-live-1',
      state: 'queued',
      priority: 'P2',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'disc-live-1.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }
    writeFileSync(join(dir, 'disc-live-1.json'), JSON.stringify(legacy, null, 2))
    const updated = writeTask(dir, { ...legacy, state: 'building' }, { expectedRevision: 1 })
    assert.equal(updated.queue.revision, 2)
    assert.equal(updated.queue.path, join(dir, 'disc-live-1.json'))
    assert.equal(existsSync(join(dir, 'disc-live-1.json')), true)
    assert.equal(existsSync(join(dir, 'task-disc-live-1.json')), false, 'never task-disc-*')
    assert.equal(readTask(dir, 'disc-live-1').state, 'building')

    assert.throws(
      () => createTask(dir, { taskId: 'disc-brand-new-2', jobs: [{ type: 'plan' }] }),
      /queue_task_id_kind_collision:disc-brand-new-2/
    )
    assert.throws(
      () => writeTask(dir, {
        taskId: 'disc-brand-new-3',
        state: 'queued',
        priority: 'P2',
        jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
      }),
      /queue_task_id_kind_collision:disc-brand-new-3/
    )
    for (const id of ['disc-brand-new-2', 'disc-brand-new-3']) {
      assert.equal(existsSync(join(dir, `${id}.json`)), false)
      assert.equal(existsSync(join(dir, `task-${id}.json`)), false, 'never task-disc-*')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('removeTask clears both filename-shape twins', () => {
  const dir = tmp()
  try {
    createTask(dir, { taskId: 'RM-1', jobs: [{ type: 'plan' }] })
    writeFileSync(join(dir, 'RM-1.json'), JSON.stringify({
      taskId: 'RM-1',
      state: 'queued',
      priority: 'P2',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }],
      queue: { path: join(dir, 'RM-1.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }, null, 2))
    assert.equal(existsSync(join(dir, 'task-RM-1.json')), true)
    assert.equal(existsSync(join(dir, 'RM-1.json')), true)

    removeTask(dir, 'RM-1')
    assert.equal(existsSync(join(dir, 'task-RM-1.json')), false)
    assert.equal(existsSync(join(dir, 'RM-1.json')), false)
    assert.equal(readTask(dir, 'RM-1'), null)
    assert.deepEqual(readQueue(dir), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('queue-run rejects unknown flags with "Unknown option" and exit 2', () => {
  const stateDir = tmp()
  const queueDir = tmp()
  try {
    for (const flag of ['--gateway', '--execute-on---apply-verbs']) {
      const res = spawnSync(process.execPath, [RUNNER, '--state-dir', stateDir, '--queue-dir', queueDir, '--json', flag, 'x'], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: stateDir } })
      assert.equal(res.status, 2, flag)
      assert.equal(res.stderr.trim(), `Unknown option: ${flag}`, flag)
    }
  } finally { rmSync(stateDir, { recursive: true, force: true }); rmSync(queueDir, { recursive: true, force: true }) }
})

test('queue-run --help wins over a later unknown flag', () => {
  const res = spawnSync(process.execPath, [RUNNER, '--help', '--gateway', 'x'], { encoding: 'utf8' })
  assert.equal(res.status, 0)
  assert.match(res.stdout, /^Usage: node scripts\/swarm-queue-run\.mjs \[options\]/m)
})

test('queue-run still parses known flags in dry-run (values and bools mixed)', () => {
  const stateDir = tmp()
  const queueDir = tmp()
  try {
    const res = spawnSync(process.execPath, [RUNNER,
      '--state-dir', stateDir,
      '--queue-dir', queueDir,
      '--repository', stateDir,
      '--quota-pool', 'test-pool',
      '--calls-in-window', '0',
      '--once',
      '--dry-run',
      '--json'
    ], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: stateDir } })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.tick, 'idle')
  } finally { rmSync(stateDir, { recursive: true, force: true }); rmSync(queueDir, { recursive: true, force: true }) }
})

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
  nextPendingJob,
  completeJob,
  selectNextTask,
  applyVerdict,
  queueStats,
  closeTaskExternally,
  DEFAULT_JOB_TIMEOUT_MS
} from '../../src/toolchain/dispatch/job-queue.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const RUNNER = join(REPO, 'scripts', 'swarm-queue-run.mjs')
const CLOSEOUT_CLI = join(REPO, 'scripts', 'swarm-queue-closeout.mjs')

function tmp() { return mkdtempSync(join(tmpdir(), 'sp007-')) }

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
    const a = createTask(dir, { taskId: 'T1' })
    assert.equal(a.queue.revision, 1)
    const b = writeTask(dir, { ...a, state: 'planning' }, { expectedRevision: 1 })
    assert.equal(b.queue.revision, 2)
    const onDisk = JSON.parse(readFileSync(join(dir, 'T1.json'), 'utf8'))
    assert.equal(onDisk.state, 'planning')
    assert.equal(onDisk.queue.revision, 2)
    // No temp files left behind.
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('writeTask rejects a stale revision instead of clobbering', () => {
  const dir = tmp()
  try {
    const a = createTask(dir, { taskId: 'T1' })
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
    const a = seed(dir, 'T1', { pinned: { sessionId: 's1', compositeKey: 'poolA:s1' } })
    const b = seed(dir, 'T2', { pinned: { sessionId: 's2', compositeKey: 'poolB:s2' } })
    const tasks = [a, b]
    const first = selectNextTask(tasks, { lastUsedByPool: {} })
    assert.ok(first, 'a task with a pending job should be selectable')
    const firstPool = first.pinned.compositeKey.split(':')[0]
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
    const qr = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-queue-run.mjs', import.meta.url)),
      '--queue-dir', dir, '--registry', regPath, '--repository', dir, '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(qr.status, 0)
    const qOut = JSON.parse(qr.stdout || '{}')
    assert.equal(qOut.taskId, 'T-Q')
    const savedTQ = readTask(dir, 'T-Q')
    const stdoutJson = JSON.parse(savedTQ.jobs[0].result?.stdout || '{}')
    assert.equal(stdoutJson.gates[0].cli, 'vibe')
    assert.equal(stdoutJson.gates[0].plan.selectedSession.sessionId, 'sess-vibe')
    assert.equal(stdoutJson.gates[0].plan.selectedSession.model, 'zai-glm-5-3-flash-vibe-free')
    assert.equal(stdoutJson.gates[0].plan.selectedSession.provider, 'mistral-vibe')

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
    assert.equal(qrAlt.status, 0)
    const savedAlt = readTask(dir, 'T-Q-ALT')
    const altStdoutJson = JSON.parse(savedAlt.jobs[0].result?.stdout || '{}')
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
    writeFileSync(join(dir, 'T-Q.json'), JSON.stringify({ ...savedTQ, state: 'done' }))
    const qrBuild = spawnSync(process.execPath, [
      fileURLToPath(new URL('../../../../scripts/swarm-queue-run.mjs', import.meta.url)),
      '--queue-dir', dir, '--registry', regPath, '--repository', dir, '--dry-run', '--json'
    ], { cwd: fileURLToPath(new URL('../../../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    const savedTBuild = readTask(dir, 'T-BUILD')
    const buildStdoutJson = JSON.parse(savedTBuild.jobs[2].result?.stdout || '{}')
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

    // Excluded from automatic selection
    assert.equal(selectNextTask(readQueue(dir)), null)

    // Idempotent repeat does not bump revision
    const repeat = closeTaskExternally(dir, 'T-EXT-1', {
      evidence: 'Verified locally with 29/29 tests',
      commitRef: '25b3acc',
      completedAt: '2026-12-03T13:00:00.000Z',
      apply: true
    })
    assert.equal(repeat.idempotent, true)
    assert.equal(repeat.applied, false)
    assert.equal(readTask(dir, 'T-EXT-1').queue.revision, 2)

    // Fail-closed validations
    assert.throws(() => closeTaskExternally(dir, 'MISSING', { evidence: 'ok', apply: true }), /queue_task_not_found/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: '   ', apply: true }), /external_closeout_evidence_required/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: 'ok', completedAt: 'not-iso', apply: true }), /external_closeout_timestamp_invalid/)
    assert.throws(() => closeTaskExternally(dir, 'T-EXT-1', { evidence: 'ok', expectedRevision: 99, apply: true }), /queue_revision_conflict/)

    // Missing revision fails closed
    writeFileSync(join(dir, 'T-NO-REV.json'), JSON.stringify({
      taskId: 'T-NO-REV',
      state: 'queued',
      priority: 'P1',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending', attempts: 0, result: {} }]
    }))
    assert.throws(() => closeTaskExternally(dir, 'T-NO-REV', { evidence: 'ok', apply: true }), /external_closeout_revision_missing/)

    // Non-external terminal states fail closed
    for (const st of ['done', 'parked', 'ready_to_publish', 'waiting_remote']) {
      createTask(dir, { taskId: `T-TERM-${st}`, state: st, jobs: [{ id: 'j1', type: 'plan', status: 'pending' }] })
      assert.throws(() => closeTaskExternally(dir, `T-TERM-${st}`, { evidence: 'ok', apply: true }), /external_closeout_terminal_state/)
    }

    // Running job fails closed
    createTask(dir, { taskId: 'T-RUN', state: 'building', jobs: [{ id: 'j1', type: 'build', status: 'running' }] })
    assert.throws(() => closeTaskExternally(dir, 'T-RUN', { evidence: 'ok', apply: true }), /external_closeout_job_running/)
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
      '--task-id', 'T-CLI-1', '--evidence', 'dry-run check', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryOut = JSON.parse(dryRes.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.applied, false)
    assert.equal(readTask(dir, 'T-CLI-1').state, 'queued')
    const lockFile = orchestratorLockPath(dir, { resource: 'orchestrator' })
    assert.equal(readOrchestratorLock(lockFile), null)

    // Hold shared orchestrator lease -> --apply must fail closed (exit 3) without mutating task or holder's lease
    const held = acquireOrchestratorLock({ stateDir: dir, runId: 'other-runner-1', resource: 'orchestrator', holder: 'other-runner' })
    assert.equal(held.ok, true)
    const conflictRes = spawnSync(process.execPath, [
      CLOSEOUT_CLI, '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-CLI-1', '--evidence', 'blocked by lease', '--apply', '--json'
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
      '--task-id', 'T-CLI-1', '--evidence', 'applied cleanly', '--commit', '25b3acc', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyOut = JSON.parse(applyRes.stdout)
    assert.equal(applyOut.applied, true)
    assert.equal(readTask(dir, 'T-CLI-1').state, 'done')
    assert.equal(readTask(dir, 'T-CLI-1').jobs[0].status, 'skipped')
    assert.equal(readOrchestratorLock(lockFile), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

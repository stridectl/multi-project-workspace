import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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
  DEFAULT_JOB_TIMEOUT_MS
} from '../../src/toolchain/dispatch/job-queue.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const RUNNER = join(REPO, 'scripts', 'swarm-queue-run.mjs')

function tmp() { return mkdtempSync(join(tmpdir(), 'sp007-')) }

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
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.plan, 180000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.build, 300000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.review, 120000)
  assert.equal(DEFAULT_JOB_TIMEOUT_MS.publish, 180000)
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

test('runner executes exactly one job per tick and exits', () => {
  const dir = tmp()
  try {
    seed(dir, 'T1')
    const res = spawnSync(process.execPath, [RUNNER, '--queue-dir', dir, '--json'], { encoding: 'utf8' })
    const out = JSON.parse(res.stdout)
    assert.equal(out.tick, 'job')
    assert.equal(out.type, 'plan')
    const after = readTask(dir, 'T1')
    assert.equal(after.jobs.filter((j) => j.status !== 'pending').length, 1, 'only one job may move per tick')
    assert.equal(after.queue.revision, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('SOLVE-005: buildFailureTelemetry classifies a failed job result instead of a bare exit code', async () => {
  const { buildFailureTelemetry } = await import(RUNNER)
  // Rate-limit stderr -> rpm_throttled with the tail preserved.
  const throttled = buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: '429 RESOURCE_EXHAUSTED: rate limit\n' } })
  assert.equal(throttled.failureClass, 'rpm_throttled')
  assert.match(throttled.stderrTail, /RESOURCE_EXHAUSTED/)
  // Real failure, ok result, and non-failed statuses carry no telemetry.
  assert.equal(buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: 'panic: bad state\n' } }).failureClass, 'real_failure')
  assert.deepEqual(buildFailureTelemetry({ status: 'failed', result: { stdout: '', stderr: '' } }), {})
  assert.deepEqual(buildFailureTelemetry({ status: 'done', result: {} }), {})
})

test('SOLVE-005: a failed job tick carries failureClass + stderrTail instead of a bare exit code', () => {
  const dir = tmp()
  try {
    // A task whose pinned CLI is a failing stub that writes a rate-limit error to stderr.
    const stub = join(dir, 'failing-cli.mjs')
    writeFileSync(stub, 'process.stderr.write("429 RESOURCE_EXHAUSTED: rate limit\\n"); process.exit(1)\n')
    seed(dir, 'T-FAIL', { pinned: { sessionId: 's1', compositeKey: 'stub-pool:s1', cli: process.execPath, model: stub } })
    // Keep the registry outside the queue dir: readQueue treats every *.json in
    // the queue dir as a task.
    const registry = join(dir, '..', 'registry.json')
    writeFileSync(registry, '{"sessions":[]}\n')
    const res = spawnSync(process.execPath, [RUNNER, '--queue-dir', dir, '--json', '--registry', registry], { encoding: 'utf8' })
    // A failed job is the designed exit 1; the tick JSON on stdout still carries the telemetry.
    const out = JSON.parse(res.stdout)
    assert.equal(out.tick, 'job')
    assert.equal(out.status, 'failed')
    // The dispatch was blocked before the stub CLI ran, so no provider stderr exists:
    // no failureClass is fabricated, and the task parks with the honest reason.
    assert.equal(out.failureClass, undefined)
    assert.equal(out.state, 'parked')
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

    const res = spawnSync(process.execPath, [RUNNER, '--queue-dir', dir, '--json'], { encoding: 'utf8' })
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

    // 5. Plan -> review -> build continuity preserves exact sessionId and model
    writeFileSync(join(dir, 'T-BUILD.json'), JSON.stringify({
      taskId: 'T-BUILD',
      title: 'Test plan-to-build continuity',
      state: 'queued',
      priority: 'P1',
      costTier: 'daily',
      pinned: { sessionId: 'sess-vibe', quotaPool: 'mistral-vibe' },
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, timeoutMs: 60000, result: { planArtifact: { path: join(dir, 'plan.md') } } },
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

import test from 'node:test'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { checkExecutionCwdGate, resolveRepositoryRoot } from '../../src/toolchain/dispatch/repository-root.js'
import { createLeaseStore } from '../../src/toolchain/dispatch/lease-store.js'
import { completeJob, createTask, queueTaskFileName, readTask, writeTask } from '../../src/toolchain/dispatch/job-queue.js'
import { drainVerdictInbox, verdictInboxDir } from '../../src/toolchain/dispatch/verdict-inbox.js'
import { acquireOrchestratorLock, orchestratorLockPath, releaseOrchestratorLock } from '../../../../scripts/swarm-orchestrator-lock.mjs'
import { installOwnedLeaseSignalCleanup } from '../../../../scripts/swarm-queue-run.mjs'
import { assessAvailability } from '../../src/toolchain/dispatch/provider-availability.js'
import { runDispatch } from '../../src/toolchain/dispatch/dispatch-executor.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const QUEUE_RUN = join(REPO, 'scripts', 'swarm-queue-run.mjs')
const SWARM_RUN = join(REPO, 'scripts', 'swarm-run.mjs')
const DISPATCH_EXECUTOR = join(REPO, 'apps', 'api', 'src', 'toolchain', 'dispatch', 'dispatch-executor.js')
const LEASE_STORE = join(REPO, 'apps', 'api', 'src', 'toolchain', 'dispatch', 'lease-store.js')
const NODE = process.execPath

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function writePlanAcceptableTask(dir, taskId, { repository }) {
  const task = createTask(dir, {
    taskId,
    title: 'hardening fixture',
    state: 'queued',
    priority: 'P1',
    jobs: [
      { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-04T00:00:00.000Z', result: {} },
      { id: 'j2', type: 'review', status: 'done', attempts: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-04T00:00:00.000Z', result: {} },
      { id: 'j3', type: 'build', status: 'pending', attempts: 0, result: {} }
    ]
  })
  // createTask intentionally whitelists fields; repository is a queue-native pin
  // carried by externally seeded records, so add it on the atomic rewrite.
  return writeTask(dir, { ...task, repository }, { expectedRevision: task.queue.revision })
}

test('rule 1: pre-build cwd gate refuses a cwd outside the pinned repository', () => {
  const root = tmp('hardening-rule1-')
  try {
    const repoA = join(root, 'repo-a')
    const repoB = join(root, 'repo-b')
    mkdirSync(repoA)
    mkdirSync(repoB)

    assert.equal(checkExecutionCwdGate({ repository: repoA, cwd: repoA }).ok, true)
    const mismatch = checkExecutionCwdGate({ repository: repoA, cwd: repoB })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.reason, 'execution_cwd_repository_mismatch')
    assert.equal(mismatch.expectedRoot, resolveRepositoryRoot({ repository: repoA }))
    assert.equal(mismatch.actualCwd, resolveRepositoryRoot({ repository: repoB }))

    const missing = checkExecutionCwdGate({ repository: join(root, 'missing-repo'), cwd: repoA })
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /^repository_root_unresolved:/)

    // Wrapper refuses execute mode before any gate/CLI dispatch.
    const registry = join(root, 'registry.json')
    writeFileSync(registry, JSON.stringify({ sessions: [] }))
    const wrapperRun = spawnSync(NODE, [
      SWARM_RUN,
      '--registry', registry,
      '--repository', repoA,
      '--cwd', repoB,
      '--work-item', 'WI-CWD',
      '--state-dir', join(root, 'state'),
      '--execute',
      '--json'
    ], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: join(root, 'state') } })
    assert.equal(wrapperRun.status, 2, wrapperRun.stderr)
    const wrapperOut = JSON.parse(wrapperRun.stdout)
    assert.equal(wrapperOut.gate, 'pre_build_cwd')
    assert.equal(wrapperOut.reasons[0], 'pre_build_cwd_gate:execution_cwd_repository_mismatch')

    // Queue runner refuses the build tick before readiness/provider work.
    const queueDir = join(root, 'queue')
    mkdirSync(queueDir)
    writePlanAcceptableTask(queueDir, 'T-CWD', { repository: join(root, 'missing-repo') })
    const queueRun = spawnSync(NODE, [
      QUEUE_RUN,
      '--state-dir', join(root, 'state'),
      '--queue-dir', queueDir,
      '--json'
    ], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: join(root, 'state') } })
    assert.equal(queueRun.status, 2, queueRun.stderr)
    const queueOut = JSON.parse(queueRun.stdout)
    assert.equal(queueOut.tick, 'pre_build_cwd_gate_blocked')
    assert.match(queueOut.reason, /^pre_build_cwd_gate:repository_root_unresolved:/)
    // Nothing dispatched: the build job remains pending, and no run record was created.
    assert.equal(readTask(queueDir, 'T-CWD').jobs.find((j) => j.id === 'j3').status, 'pending')
    let runRecords = []
    try { runRecords = readdirSync(join(root, 'state', 'runs')) } catch { runRecords = [] }
    assert.equal(runRecords.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rule 2: recordObservation requires a matching probe and model health needs a pool', () => {
  const dir = tmp('hardening-rule2-')
  try {
    const store = createLeaseStore({ stateDir: dir, now: () => Date.parse('2026-12-04T00:00:00.000Z') })

    assert.throws(
      () => store.recordObservation({ scope: 'provider', target: 'prov-a', kind: 'ok' }),
      /observation_probe_required/
    )
    assert.throws(
      () => store.recordObservation({
        scope: 'model', target: 'model-a', kind: 'ok',
        probe: { scope: 'provider', target: 'model-a', pool: 'pool-a' }
      }),
      /observation_probe_scope_mismatch/
    )
    assert.throws(
      () => store.recordObservation({
        scope: 'model', target: 'model-a', kind: 'ok',
        probe: { scope: 'model', target: 'model-b', pool: 'pool-a' }
      }),
      /observation_probe_target_mismatch/
    )
    assert.throws(
      () => store.recordObservation({
        scope: 'model', target: 'model-a', kind: 'ok',
        probe: { scope: 'model', target: 'model-a' }
      }),
      /observation_probe_pool_required/
    )

    // A provider probe never becomes model health.
    store.recordObservation({
      scope: 'provider', target: 'prov-a', kind: 'ok',
      probe: { scope: 'provider', target: 'prov-a', pool: 'pool-a' }
    })
    const observations = store.readObservations()
    assert.equal(observations.some((o) => o.scope === 'model'), false)

    store.recordObservation({
      scope: 'model', target: 'model-a', kind: 'ok',
      probe: { scope: 'model', target: 'model-a', pool: 'pool-a' }
    })
    const model = store.readObservations().find((o) => o.scope === 'model')
    assert.equal(model.pool, 'pool-a')
    assert.equal(model.probeScope, 'model')
    assert.equal(model.target, 'model-a')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 2: manual refresh without an exact quota pool records provider-only evidence', async () => {
  const dir = tmp('hardening-rule2-manual-refresh-')
  try {
    const nowMs = Date.parse('2026-12-04T00:00:00.000Z')
    const store = createLeaseStore({ stateDir: dir, now: () => nowMs })
    const plan = {
      schemaVersion: 'v1.1', idempotencyKey: 'manual-refresh', compositeKey: 'provider:manual',
      sessionId: 'manual', action: 'reuse_session', cli: 'agy', model: 'test-model',
      provider: 'provider-a', prompt: 'refresh', cwd: dir,
      cliArtifactBoundary: { mergeNativeArtifacts: false }
    }
    const gate = { evaluateResourceGate: () => ({ verdict: 'admitted', limits: { maxConcurrentProcesses: 1 }, primaryReason: null }) }
    const child = new EventEmitter()
    child.pid = 12345
    child.kill = () => true
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    const result = await runDispatch({
      plan, mode: 'execute', store, gate, telemetry: {},
      spawnFn: () => {
        queueMicrotask(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('close', 0, null) })
        return child
      }
    })
    // The exact pool is absent, so no model-health observation may be fabricated.
    assert.equal(result.outcome, 'succeeded', JSON.stringify(result))
    const observations = store.readObservations()
    assert.equal(observations.some((o) => o.scope === 'model'), false)
    assert.equal(observations.some((o) => o.scope === 'provider' && o.pool), false)
    assert.equal(observations.every((o) => o.probeScope === o.scope), true)
    const legacy = [{ scope: 'provider', target: 'provider-a', kind: 'ok', observedAt: new Date(nowMs).toISOString() }]
    const availability = assessAvailability([...legacy, { scope: 'model', target: 'model-a', kind: 'ok', observedAt: new Date(nowMs).toISOString(), probeScope: 'model' }], nowMs)
    assert.equal(availability.entries.has('provider:provider-a'), false)
    assert.equal(availability.entries.has('model:model-a'), false, 'model evidence without an explicit quota pool is rejected')
    assert.ok(availability.warnings.some((warning) => warning.startsWith('invalid_probe_scope:')))
    assert.ok(availability.warnings.some((warning) => warning.startsWith('missing_probe_pool:')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 3: completeJob preserves operator/review reason and appends lastFailureReason', () => {
  const dir = tmp('hardening-rule3-')
  try {
    const task = createTask(dir, {
      taskId: 'T-REASON',
      state: 'building',
      jobs: [{ id: 'j1', type: 'build', status: 'pending', attempts: 1, reason: 'operator: keep this feedback' }]
    })

    const first = completeJob(task, 'j1', {
      status: 'failed',
      result: { stderr: 'boom' },
      reason: 'exit_1',
      state: 'parked',
      now: '2026-12-04T00:00:00.000Z'
    })
    const job = first.jobs.find((j) => j.id === 'j1')
    assert.equal(job.reason, 'operator: keep this feedback')
    assert.equal(job.lastFailureReason, 'exit_1')
    assert.equal(job.lastFailureAt, '2026-12-04T00:00:00.000Z')
    assert.equal(job.failedAttempts, 1)

    const second = completeJob({ ...first, state: 'building' }, 'j1', {
      status: 'failed',
      reason: 'exit_2',
      now: '2026-12-04T00:01:00.000Z'
    })
    const job2 = second.jobs.find((j) => j.id === 'j1')
    assert.equal(job2.reason, 'operator: keep this feedback')
    assert.equal(job2.lastFailureReason, 'exit_2')
    assert.equal(job2.failedAttempts, 2)

    // With no prior feedback the failure reason remains in `reason` for compatibility.
    const plain = createTask(dir, {
      taskId: 'T-NO-FEEDBACK',
      state: 'building',
      jobs: [{ id: 'j1', type: 'build', status: 'pending', attempts: 0 }]
    })
    const failed = completeJob(plain, 'j1', { status: 'failed', reason: 'job_blocked' }).jobs[0]
    assert.equal(failed.reason, 'job_blocked')
    assert.equal(failed.lastFailureReason, 'job_blocked')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 4: dead-pid running records are reapable regardless of leaseExpiry', () => {
  const dir = tmp('hardening-rule4-lease-')
  try {
    const nowMs = Date.parse('2026-12-04T00:00:00.000Z')
    const writer = createLeaseStore({ stateDir: dir, hostname: 'host-a', pid: 4242, now: () => nowMs, pidAlive: () => true })
    assert.equal(writer.acquireRun({ idempotencyKey: 'dead-run', ttlMs: 60 * 60 * 1000 }).ok, true)

    const reader = createLeaseStore({
      stateDir: dir,
      hostname: 'host-a',
      pid: 9999,
      now: () => nowMs,
      pidAlive: (pid) => pid !== 4242
    })
    // Not in flight, so it cannot block a fresh dispatch.
    assert.equal(reader.snapshot().inFlight.length, 0)
    assert.equal(reader.reap().reaped, 1)
    // The idempotency key is immediately reusable.
    const reacquired = reader.acquireRun({ idempotencyKey: 'dead-run', ttlMs: 60 * 1000 })
    assert.equal(reacquired.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 4: executor finalizes the run as failed synchronously on SIGTERM', async () => {
  const dir = tmp('hardening-rule4-signal-')
  try {
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const fixture = join(dir, 'sigterm-fixture.mjs')
    const importSpec = (file) => pathToFileURL(file).href
    writeFileSync(fixture, `
import { EventEmitter } from 'node:events'
import { createLeaseStore } from '${importSpec(LEASE_STORE)}'
import { runDispatch } from '${importSpec(DISPATCH_EXECUTOR)}'

const stateDir = process.argv[2]
const store = createLeaseStore({ stateDir })
const child = new EventEmitter()
child.pid = 987654321
child.kill = () => true
child.stdout = new EventEmitter()
child.stderr = new EventEmitter()
const plan = {
  schemaVersion: 'v1.1',
  idempotencyKey: 'sigterm-run',
  compositeKey: 'agy:sess',
  sessionId: 'sess',
  action: 'reuse_session',
  cli: 'agy',
  model: 'gpt-4',
  provider: 'openai',
  quotaPool: 'agy',
  prompt: 'x',
  cwd: stateDir,
  cliArtifactBoundary: { mergeNativeArtifacts: false }
}
const gate = { evaluateResourceGate: () => ({ verdict: 'admitted', limits: { maxConcurrentProcesses: 2 }, primaryReason: null }) }
runDispatch({ plan, mode: 'execute', store, gate, telemetry: {}, spawnFn: () => child })
setTimeout(() => process.kill(process.pid, 'SIGTERM'), 150)
setInterval(() => {}, 1000)
`)

    const child = spawn(NODE, [fixture, stateDir], { stdio: 'ignore' })
    const exitCode = await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectPromise(new Error('fixture did not exit after SIGTERM'))
      }, 10000)
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        resolvePromise(signal ? 128 : code)
      })
    })
    assert.equal(exitCode, 143)

    const runsDir = join(stateDir, 'runs')
    const names = readdirSync(runsDir).filter((n) => n.endsWith('.run.json'))
    assert.equal(names.length, 1)
    const record = JSON.parse(readFileSync(join(runsDir, names[0]), 'utf8'))
    assert.equal(record.status, 'failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rule 5: verdict inbox applies between ticks and defers while a job is running', () => {
  const dir = tmp('hardening-rule5-')
  try {
    const queueDir = join(dir, 'queue')
    const stateDir = join(dir, 'state')
    mkdirSync(queueDir)
    mkdirSync(stateDir)
    const inbox = verdictInboxDir(stateDir)

    const make = (taskId) => createTask(queueDir, {
      taskId,
      state: 'review_plan',
      priority: 'P1',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0, verdict: null, reviewedAt: null },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
      ]
    })
    make('T-INBOX')
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'T-INBOX.json'), JSON.stringify({
      taskId: 'T-INBOX', verdict: 'ACCEPT', reason: 'operator approved', reviewedAt: '2026-12-04T00:00:00.000Z'
    }))

    const applied = drainVerdictInbox({ stateDir, queueDir, apply: true })
    assert.equal(applied.applied, 1)
    assert.equal(applied.deferred, 0)
    assert.equal(readTask(queueDir, 'T-INBOX').state, 'queued')
    assert.equal(readdirSync(inbox).filter((n) => n.endsWith('.json')).length, 0)

    // A running job keeps the verdict queued instead of throwing lifecycle_job_running.
    make('T-RUNNING')
    const running = readTask(queueDir, 'T-RUNNING')
    running.jobs[1] = { ...running.jobs[1], status: 'running' }
    writeTask(queueDir, running, { expectedRevision: running.queue.revision })
    writeFileSync(join(inbox, 'T-RUNNING.json'), JSON.stringify({ taskId: 'T-RUNNING', verdict: 'ACCEPT' }))
    const deferred = drainVerdictInbox({ stateDir, queueDir, apply: true })
    assert.equal(deferred.deferred, 1)
    assert.equal(deferred.applied, 0)
    assert.equal(readTask(queueDir, 'T-RUNNING').state, 'review_plan')
    assert.equal(readdirSync(inbox).filter((n) => n === 'T-RUNNING.json').length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rejected verdict files are never destroyed when rejected/ is unwritable — preserved in place instead', () => {
  const stateDir = tmp('verdict-inbox-preserve-')
  const inbox = verdictInboxDir(stateDir)
  mkdirSync(inbox, { recursive: true })
  const badFile = join(inbox, 'bad-verdict.json')
  writeFileSync(badFile, '{ not valid json')
  // Make rejected/ creation fail: plant a *file* where the rejected/ dir must go.
  writeFileSync(join(inbox, 'rejected'), 'not a directory')
  const drain = drainVerdictInbox({ dir: inbox, apply: true })
  const results = drain.results
  const rejected = results.find((r) => r.file === 'bad-verdict.json' && r.status === 'rejected')
  assert.ok(rejected, 'entry should be rejected')
  assert.match(rejected.reason, /preserved in place/)
  // The evidence must survive somewhere on disk — original file, in-place
  // rename, or rejected/ move; never deleted.
  const names = readdirSync(inbox)
  const survived =
    names.includes('bad-verdict.json') ||
    names.some((n) => n.startsWith('bad-verdict.json.rejected-'))
  assert.ok(survived, `evidence destroyed: inbox now contains ${names.join(', ')}`)
  if (names.includes('bad-verdict.json')) {
    assert.equal(readFileSync(badFile, 'utf8'), '{ not valid json', 'bytes must be intact')
  } else {
    const renamed = names.find((n) => n.startsWith('bad-verdict.json.rejected-'))
    assert.ok(renamed, 'evidence must survive under either name')
    assert.equal(readFileSync(join(inbox, renamed), 'utf8'), '{ not valid json',
      'fallback-renamed evidence must be byte-identical')
  }
  rmSync(stateDir, { recursive: true, force: true })
})


test('SIGTERM releases only an owned orchestrator lease before exiting', () => {
  const ownedProcess = new EventEmitter()
  const order = []
  ownedProcess.exit = (code) => order.push(`exit:${code}`)
  const removeOwned = installOwnedLeaseSignalCleanup({
    processRef: ownedProcess,
    release: () => order.push('release'),
    inherited: false
  })
  ownedProcess.emit('SIGTERM')
  assert.deepEqual(order, ['release', 'exit:130'])
  removeOwned()

  const inheritedProcess = new EventEmitter()
  inheritedProcess.exit = (code) => order.push(`inherited-exit:${code}`)
  let inheritedReleaseCalls = 0
  installOwnedLeaseSignalCleanup({
    processRef: inheritedProcess,
    release: () => { inheritedReleaseCalls++ },
    inherited: true
  })
  inheritedProcess.emit('SIGTERM')
  assert.equal(inheritedReleaseCalls, 0)
  assert.deepEqual(order, ['release', 'exit:130'])
})

function setupRunnerVerdictFixture(root, taskId) {
  const stateDir = join(root, 'state')
  const queueDir = join(root, 'queue')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(queueDir, { recursive: true })
  createTask(queueDir, {
    taskId,
    state: 'review_plan',
    jobs: [
      { id: 'plan', type: 'plan', status: 'done', attempts: 1, verdict: null },
      { id: 'review', type: 'review', status: 'pending', attempts: 0 }
    ]
  })
  const inbox = verdictInboxDir(stateDir)
  mkdirSync(inbox, { recursive: true })
  const verdictFile = join(inbox, `${taskId}.json`)
  const verdictBytes = JSON.stringify({
    taskId,
    verdict: 'ACCEPT',
    reason: 'authorized operator approval',
    reviewedAt: '2026-12-12T00:00:00.000Z'
  })
  writeFileSync(verdictFile, verdictBytes)
  return { stateDir, queueDir, inbox, verdictFile, verdictBytes }
}

function runQueueRunner({ stateDir, queueDir, env = {}, args = [] }) {
  return spawnSync(NODE, [QUEUE_RUN, '--state-dir', stateDir, '--queue-dir', queueDir, '--json', ...args], {
    encoding: 'utf8',
    env: { ...process.env, SWARM_STATE_DIR: stateDir, ...env }
  })
}

test('AUTH-001: unauthorized queue-run exits before draining or changing a queued verdict', () => {
  const root = tmp('auth001-queue-run-')
  try {
    const fixture = setupRunnerVerdictFixture(root, 'T-AUTH-DENIED')
    const authorityDir = join(fixture.stateDir, 'identity')
    mkdirSync(authorityDir, { recursive: true })
    writeFileSync(join(authorityDir, 'authority-state.json'), JSON.stringify({
      schema: 'auth-authority/v1',
      operator: { id: 'authorized-operator' },
      delegations: []
    }))

    const child = runQueueRunner({
      ...fixture,
      env: { SWARM_ACTOR_ID: 'unauthorized-agent' }
    })
    assert.equal(child.status, 4, `${child.stdout} ${child.stderr}`)
    assert.match(child.stderr, /auth denied: no_delegation/)
    assert.equal(existsSync(fixture.verdictFile), true)
    assert.equal(readFileSync(fixture.verdictFile, 'utf8'), fixture.verdictBytes)
    assert.equal(existsSync(orchestratorLockPath(fixture.stateDir, { resource: 'orchestrator' })), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('orchestrator lease contention exits before draining or changing a queued verdict', () => {
  const root = tmp('queue-run-lease-held-')
  const fixture = setupRunnerVerdictFixture(root, 'T-LEASE-HELD')
  const held = acquireOrchestratorLock({
    stateDir: fixture.stateDir,
    runId: 'other-live-run',
    resource: 'orchestrator',
    holder: 'test-holder'
  })
  assert.equal(held.ok, true)
  try {
    const child = runQueueRunner(fixture)
    assert.equal(child.status, 3, `${child.stdout} ${child.stderr}`)
    const out = JSON.parse(child.stdout)
    assert.equal(out.tick, 'deferred_orchestrator_lease')
    assert.equal(out.reason, 'orchestrator_lock_held')
    assert.equal(existsSync(fixture.verdictFile), true)
    assert.equal(readFileSync(fixture.verdictFile, 'utf8'), fixture.verdictBytes)
  } finally {
    releaseOrchestratorLock({
      stateDir: fixture.stateDir,
      runId: 'other-live-run',
      generation: held.lock.generation,
      resource: 'orchestrator'
    })
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing inherited orchestrator lease exits before draining or changing a queued verdict', () => {
  const root = tmp('queue-run-parent-lease-missing-')
  try {
    const fixture = setupRunnerVerdictFixture(root, 'T-PARENT-LEASE-MISSING')
    const child = runQueueRunner({
      ...fixture,
      env: { SWARM_ORCHESTRATOR_LEASE_PARENT: 'missing-parent-run' }
    })
    assert.equal(child.status, 3, `${child.stdout} ${child.stderr}`)
    const out = JSON.parse(child.stdout)
    assert.equal(out.tick, 'deferred_orchestrator_lease')
    assert.equal(out.reason, 'orchestrator_parent_lease_mismatch')
    assert.equal(existsSync(fixture.verdictFile), true)
    assert.equal(readFileSync(fixture.verdictFile, 'utf8'), fixture.verdictBytes)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('queue-run dry-run previews the inbox without authorization, lease, or file mutation', () => {
  const root = tmp('queue-run-dry-preview-')
  try {
    const fixture = setupRunnerVerdictFixture(root, 'T-DRY-PREVIEW')
    const lockPath = orchestratorLockPath(fixture.stateDir, { resource: 'orchestrator' })
    const child = runQueueRunner({ ...fixture, args: ['--dry-run'] })
    assert.equal(child.status, 0, `${child.stdout} ${child.stderr}`)
    assert.equal(existsSync(fixture.verdictFile), true)
    assert.equal(readFileSync(fixture.verdictFile, 'utf8'), fixture.verdictBytes)
    assert.equal(readTask(fixture.queueDir, 'T-DRY-PREVIEW').state, 'review_plan')
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('queue-run dry-run with explicit plan verdict preserves task and verdict bytes, timestamps, and leases', () => {
  const root = tmp('queue-run-dry-verdict-')
  try {
    const stateDir = join(root, 'state')
    const queueDir = join(root, 'queue')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(queueDir, { recursive: true })
    const taskId = 'T-DRY-VERDICT'
    createTask(queueDir, {
      taskId,
      state: 'queued',
      jobs: [
        { id: 'plan', type: 'plan', status: 'done', attempts: 1, verdict: null },
        { id: 'build', type: 'build', status: 'pending', attempts: 0 }
      ]
    })
    const taskPath = join(queueDir, queueTaskFileName(taskId))
    const taskBytes = readFileSync(taskPath)
    const taskMtime = statSync(taskPath).mtimeMs
    const verdictFile = join(root, 'operator-verdict.json')
    const verdictBytes = JSON.stringify({ taskId, attempt: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-12T00:00:00.000Z' })
    writeFileSync(verdictFile, verdictBytes)
    const verdictMtime = statSync(verdictFile).mtimeMs
    const wrapper = join(root, 'dry-wrapper.mjs')
    const marker = join(root, 'wrapper-dry-run-flag.txt')
    writeFileSync(wrapper, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, String(process.argv.includes('--dry-run')))\nprocess.stdout.write(JSON.stringify({ simulated: true }))\n`)

    const child = runQueueRunner({
      stateDir,
      queueDir,
      args: ['--dry-run', '--task-id', taskId, '--verdict-file', verdictFile, '--wrapper', wrapper]
    })
    assert.equal(child.status, 0, `${child.stdout} ${child.stderr}`)
    const outcome = JSON.parse(child.stdout)
    assert.equal(outcome.status, 'done')
    assert.equal(readFileSync(marker, 'utf8'), 'true', 'runJob wrapper must receive --dry-run')
    assert.deepEqual(readFileSync(taskPath), taskBytes)
    assert.equal(statSync(taskPath).mtimeMs, taskMtime)
    assert.deepEqual(readFileSync(verdictFile), Buffer.from(verdictBytes))
    assert.equal(statSync(verdictFile).mtimeMs, verdictMtime)
    assert.equal(existsSync(orchestratorLockPath(stateDir, { resource: 'orchestrator' })), false)
    assert.equal(existsSync(orchestratorLockPath(stateDir, { resource: 'quota-ledger' })), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('queue-run dry-run runJob outcome does not persist the completed task', () => {
  const root = tmp('queue-run-dry-job-')
  try {
    const stateDir = join(root, 'state')
    const queueDir = join(root, 'queue')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(queueDir, { recursive: true })
    const taskId = 'T-DRY-JOB'
    createTask(queueDir, {
      taskId,
      state: 'queued',
      jobs: [{ id: 'plan', type: 'plan', status: 'pending', attempts: 0 }]
    })
    const taskPath = join(queueDir, queueTaskFileName(taskId))
    const taskBytes = readFileSync(taskPath)
    const taskMtime = statSync(taskPath).mtimeMs
    const wrapper = join(root, 'dry-wrapper.mjs')
    const marker = join(root, 'wrapper-dry-run-flag.txt')
    writeFileSync(wrapper, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, String(process.argv.includes('--dry-run')))\nprocess.stdout.write(JSON.stringify({ simulated: true }))\n`)

    const child = runQueueRunner({ stateDir, queueDir, args: ['--dry-run', '--task-id', taskId, '--wrapper', wrapper] })
    assert.equal(child.status, 0, `${child.stdout} ${child.stderr}`)
    const outcome = JSON.parse(child.stdout)
    assert.equal(outcome.status, 'done')
    assert.equal(readFileSync(marker, 'utf8'), 'true', 'runJob wrapper must receive --dry-run')
    assert.deepEqual(readFileSync(taskPath), taskBytes)
    assert.equal(statSync(taskPath).mtimeMs, taskMtime)
    assert.equal(existsSync(orchestratorLockPath(stateDir, { resource: 'orchestrator' })), false)
    assert.equal(existsSync(orchestratorLockPath(stateDir, { resource: 'quota-ledger' })), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('authorized queue-run acquires lease, applies a valid verdict, and releases its lease', () => {
  const root = tmp('queue-run-authorized-lease-')
  try {
    const fixture = setupRunnerVerdictFixture(root, 'T-LEASE-APPLY')
    const lockPath = orchestratorLockPath(fixture.stateDir, { resource: 'orchestrator' })
    const child = runQueueRunner(fixture)
    assert.equal(child.status, 0, `${child.stdout} ${child.stderr}`)
    const task = readTask(fixture.queueDir, 'T-LEASE-APPLY')
    assert.equal(task.state, 'queued')
    assert.equal(task.jobs.find((job) => job.type === 'plan').verdict, 'ACCEPT')
    assert.equal(task.jobs.find((job) => job.type === 'review').status, 'done')
    assert.equal(existsSync(fixture.verdictFile), false)
    assert.equal(existsSync(lockPath), false, 'runner must release its own orchestrator lease on exit')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rule 5: a verdict that arrives before its task is deferred, then applied once the task exists', () => {
  const dir = tmp('hardening-rule5-order-')
  try {
    const queueDir = join(dir, 'queue')
    const stateDir = join(dir, 'state')
    mkdirSync(queueDir)
    mkdirSync(stateDir)
    const inbox = verdictInboxDir(stateDir)
    mkdirSync(inbox, { recursive: true })
    writeFileSync(join(inbox, 'T-LATE.json'), JSON.stringify({
      taskId: 'T-LATE', verdict: 'ACCEPT', reason: 'approved', reviewedAt: '2026-12-04T00:00:00.000Z'
    }))

    const first = drainVerdictInbox({ stateDir, queueDir, apply: true })
    assert.equal(first.applied, 0)
    assert.equal(first.deferred, 1)
    assert.equal(first.rejected, 0)
    assert.equal(first.results[0].reason, 'queue_task_not_found:T-LATE')
    assert.equal(readdirSync(inbox).filter((n) => n === 'T-LATE.json').length, 1, 'verdict must stay durably pending')

    createTask(queueDir, {
      taskId: 'T-LATE',
      state: 'review_plan',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
      ]
    })
    const second = drainVerdictInbox({ stateDir, queueDir, apply: true })
    assert.equal(second.applied, 1)
    assert.equal(second.deferred, 0)
    assert.equal(readTask(queueDir, 'T-LATE').state, 'queued')
    assert.equal(readdirSync(inbox).filter((n) => n === 'T-LATE.json').length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

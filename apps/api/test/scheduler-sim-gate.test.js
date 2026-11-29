// SCHED-C-321 increment 3: simulation-gated admission. A queue task that
// declares mutationPlan {steps, testCmd} must pass the increment-2 sandbox
// simulation before its live mutating build job runs. A failed or timed-out
// simulation is fail-closed: job skipped as deferred_sim_fail, real tree
// untouched, exit 0. Tasks without a declared plan admit as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { readTask, createTask } from '../src/toolchain/dispatch/job-queue.js'

const QUEUE_SCRIPT = resolve(new URL('../../../scripts/swarm-queue-run.mjs', import.meta.url).pathname)

function setupRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sim-gate-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  mkdirSync(join(root, 'queue'), { recursive: true })
  return root
}

/** Minimal git fixture repo whose HEAD archive seeds the simulation sandbox. */
function setupFixtureRepo(root) {
  const repo = join(root, 'fixture-repo')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'test'])
  writeFileSync(join(repo, 'marker.txt'), 'fixture\n')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'fixture'])
  return repo
}

function runQueue(root, extra = []) {
  return spawnSync(
    process.execPath,
    [QUEUE_SCRIPT, '--state-dir', join(root, 'state'), '--queue-dir', join(root, 'queue'), '--json', ...extra],
    { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: root }, cwd: root }
  )
}

test('SIM-GATE: failing declared plan skips the build job fail-closed (deferred_sim_fail)', () => {
  const root = setupRoot()
  const repo = setupFixtureRepo(root)
  try {
    createTask(join(root, 'queue'), {
      taskId: 'T-SIMGATE-FAIL',
      state: 'queued',
      jobs: [{ type: 'build' }],
      mutationPlan: { steps: ['echo mutating'], testCmd: 'test -f marker.txt && test -f definitely-missing-file', timeoutMs: 30000 }
    })
    const child = runQueue(root, ['--execute', '--repository', repo])
    assert.equal(child.status, 0, `expected exit 0, got ${child.status}: ${child.stdout} ${child.stderr}`)
    const out = JSON.parse(String(child.stdout))
    assert.equal(out.tick, 'job')
    assert.equal(out.status, 'skipped')
    assert.ok(String(out.reason).startsWith('deferred_sim_fail:'), `unexpected reason: ${out.reason}`)
    assert.equal(out.simOk, false)
    assert.equal(out.simScore, 0)
    // Fail-closed persistence: the job is skipped, the task never advances state.
    const stored = readTask(join(root, 'queue'), 'T-SIMGATE-FAIL')
    assert.equal(stored.jobs[0].status, 'skipped')
    assert.equal(stored.state, 'queued')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SIM-GATE: passing declared plan admits the build job (sim telemetry attached)', () => {
  const root = setupRoot()
  const repo = setupFixtureRepo(root)
  try {
    createTask(join(root, 'queue'), {
      taskId: 'T-SIMGATE-PASS',
      state: 'queued',
      jobs: [{ type: 'build' }],
      mutationPlan: { steps: ['echo step-ok > step.txt'], testCmd: 'test -f marker.txt && test -f step.txt', timeoutMs: 30000 }
    })
    const child = runQueue(root, ['--execute', '--repository', repo])
    const out = JSON.parse(String(child.stdout))
    assert.notEqual(out.tick, 'undefined')
    // The gate admitted: the reason must NOT be a sim failure.
    assert.ok(out.reason === null || !String(out.reason).startsWith('deferred_sim_fail'), `unexpected sim rejection: ${out.reason}`)
    assert.equal(out.simOk, true)
    assert.ok(out.simScore > 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SIM-GATE: tasks without a declared mutationPlan admit without simulation', () => {
  const root = setupRoot()
  const repo = setupFixtureRepo(root)
  try {
    createTask(join(root, 'queue'), {
      taskId: 'T-SIMGATE-NOPLAN',
      state: 'queued',
      jobs: [{ type: 'build' }]
    })
    const child = runQueue(root, ['--execute', '--repository', repo])
    const out = JSON.parse(String(child.stdout))
    // No sim fields, no sim rejection — the pre-increment behavior is unchanged.
    assert.equal(out.simOk, undefined)
    assert.ok(out.reason === null || !String(out.reason).startsWith('deferred_sim_fail'), `unexpected sim rejection: ${out.reason}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SIM-GATE: simulation gate does not run for non-mutating (plan) jobs', () => {
  const root = setupRoot()
  const repo = setupFixtureRepo(root)
  try {
    createTask(join(root, 'queue'), {
      taskId: 'T-SIMGATE-PLAN',
      state: 'queued',
      jobs: [{ type: 'plan' }],
      mutationPlan: { steps: ['echo x'], testCmd: 'exit 1', timeoutMs: 30000 }
    })
    const child = runQueue(root, ['--execute', '--repository', repo])
    const out = JSON.parse(String(child.stdout))
    // The failing plan is never simulated for a non-mutating job; outcome comes
    // from the normal job executor, not the gate.
    assert.ok(!String(out.reason || '').startsWith('deferred_sim_fail'), `gate fired on non-mutating job: ${out.reason}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

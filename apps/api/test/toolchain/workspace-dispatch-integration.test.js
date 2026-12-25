import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTask } from '../../src/toolchain/dispatch/job-queue.js'
import { selectGovernedTask } from '../../../../scripts/swarm-queue-run.mjs'
import { WORKSPACE_DISPATCH_POLICY_SCHEMA } from '../../src/toolchain/dispatch/workspace-dispatch-policy.js'

const OVERNIGHT = fileURLToPath(new URL('../../../../scripts/swarm-overnight.mjs', import.meta.url))

function makeRepo(root, name) {
  const repo = join(root, name)
  mkdirSync(join(repo, '.git'), { recursive: true })
  return repo
}

function writePolicy(path, rules = []) {
  writeFileSync(path, JSON.stringify({ schemaVersion: WORKSPACE_DISPATCH_POLICY_SCHEMA, defaultMode: 'active', rules }, null, 2))
}

test('queue runner selection enforces policy for automatic and explicit task IDs', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-dispatch-select-'))
  const alpha = makeRepo(root, 'alpha')
  const held = makeRepo(root, 'stridenet-fabric')
  const context = {
    workspaceRoot: root,
    policy: {
      schemaVersion: WORKSPACE_DISPATCH_POLICY_SCHEMA,
      defaultMode: 'active',
      rules: [{ id: 'hold-stridenet', match: { repositoryPrefix: 'stridenet-' }, mode: 'hold' }]
    }
  }
  try {
    const tasks = [
      { taskId: 'held-task', state: 'queued', priority: 'P0', repository: held, jobs: [{ type: 'plan', status: 'pending' }] },
      { taskId: 'active-task', state: 'queued', priority: 'P2', repository: alpha, jobs: [{ type: 'plan', status: 'pending' }] }
    ]
    const automatic = selectGovernedTask(tasks, { dispatchPolicyContext: context })
    assert.equal(automatic.ok, true)
    assert.equal(automatic.task.taskId, 'active-task')
    assert.equal(automatic.policyBlocked[0].reason, 'policy_hold')
    const explicit = selectGovernedTask(tasks, { taskId: 'held-task', dispatchPolicyContext: context })
    assert.equal(explicit.ok, false)
    assert.equal(explicit.reason, 'workspace_dispatch_policy_blocked')
    const unpinned = selectGovernedTask([{ ...tasks[1], taskId: 'unpinned', repository: undefined }], { dispatchPolicyContext: context })
    assert.equal(unpinned.ok, true)
    assert.equal(unpinned.task, null)
    assert.equal(unpinned.policyBlocked[0].reason, 'repository_pin_required')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('overnight workspace mode selects across repositories and keeps policy HOLDs parked', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-dispatch-overnight-'))
  const alpha = makeRepo(root, 'alpha')
  const held = makeRepo(root, 'stridenet-fabric')
  const stateRoot = join(root, 'state-root')
  const stateDir = join(root, 'overnight')
  const queueDir = join(root, 'queue')
  const policyPath = join(root, 'workspace-policy.json')
  writePolicy(policyPath, [{ id: 'hold-stridenet', match: { repositoryPrefix: 'stridenet-' }, mode: 'hold' }])
  createTask(queueDir, { taskId: 'held-p0', repository: held, priority: 'P0', jobs: [{ type: 'plan' }] })
  createTask(queueDir, { taskId: 'alpha-p2', repository: alpha, priority: 'P2', jobs: [{ type: 'plan' }] })
  try {
    const out = execFileSync(process.execPath, [
      OVERNIGHT,
      '--state-root', stateRoot,
      '--state-dir', stateDir,
      '--queue-dir', queueDir,
      '--workspace-root', root,
      '--dispatch-policy-file', policyPath,
      '--max-ticks', '1',
      '--no-lesson-sync', '--no-auto-compact', '--no-self-improve',
      '--dry-run', '--json'
    ], {
      encoding: 'utf8',
      env: { ...process.env, DISPATCH_MIN_FREE_MEMORY_MB: '0', DISPATCH_MAX_LOAD_RATIO: '1000000' }
    })
    const result = JSON.parse(out)
    assert.equal(result.ok, true)
    assert.equal(result.workspaceDispatch.enabled, true)
    assert.equal(result.ticks[0].taskId, 'alpha-p2')
    assert.equal(result.ticks[0].status, 'dry_run_ok')
    assert.equal(result.ticksExecuted, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('overnight workspace mode fails closed when its policy file is missing', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-dispatch-no-policy-'))
  try {
    const result = spawnSync(process.execPath, [
      OVERNIGHT,
      '--state-root', join(root, 'state'),
      '--queue-dir', join(root, 'queue'),
      '--workspace-root', root,
      '--dispatch-policy-file', join(root, 'missing-policy.json'),
      '--dry-run', '--json'
    ], { encoding: 'utf8' })
    assert.equal(result.status, 4)
    assert.match(result.stderr, /dispatch_policy_unavailable/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

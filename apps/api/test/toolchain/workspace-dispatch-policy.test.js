import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  evaluateWorkspaceDispatchPolicy,
  filterWorkspaceDispatchTasks,
  loadWorkspaceDispatchPolicy,
  WORKSPACE_DISPATCH_POLICY_SCHEMA
} from '../../src/toolchain/dispatch/workspace-dispatch-policy.js'

function makeRepo(root, name) {
  const repo = join(root, name)
  mkdirSync(join(repo, '.git'), { recursive: true })
  return repo
}

function policy(rules = [], defaultMode = 'active') {
  return { schemaVersion: WORKSPACE_DISPATCH_POLICY_SCHEMA, defaultMode, rules }
}

test('workspace dispatch requires a pinned Git repository inside the configured root', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-policy-root-'))
  const repo = makeRepo(root, 'alpha')
  const outside = mkdtempSync(join('/tmp', 'workspace-policy-outside-'))
  mkdirSync(join(outside, '.git'))
  try {
    const p = policy()
    assert.equal(evaluateWorkspaceDispatchPolicy({ taskId: 'missing' }, { policy: p, workspaceRoot: root }).reason, 'repository_pin_required')
    assert.equal(evaluateWorkspaceDispatchPolicy({ taskId: 'outside', repository: outside }, { policy: p, workspaceRoot: root }).reason, 'repository_outside_workspace')
    assert.equal(evaluateWorkspaceDispatchPolicy({ taskId: 'bad', repository: join(root, 'not-a-repo') }, { policy: p, workspaceRoot: root }).reason, 'repository_pin_unresolved')
    const accepted = evaluateWorkspaceDispatchPolicy({ taskId: 'good', repository: repo }, { policy: p, workspaceRoot: root })
    assert.equal(accepted.eligible, true)
    assert.equal(accepted.repository, repo)
    assert.equal(accepted.project, 'alpha')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('project, repository and work-item HOLD rules are absolute and priority overrides are specificity ordered', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-policy-priority-'))
  const alpha = makeRepo(root, 'alpha')
  const stridenet = makeRepo(root, 'stridenet-fabric')
  try {
    const p = policy([
      { id: 'project-priority', match: { project: 'alpha' }, priority: 'P2' },
      { id: 'repo-priority', match: { repository: 'alpha' }, priority: 'P1' },
      { id: 'item-priority', match: { workItem: 'urgent-alpha' }, priority: 'P0' },
      { id: 'stridenet-hold', match: { repositoryPrefix: 'stridenet-' }, mode: 'hold' },
      { id: 'item-hold', match: { workItem: 'hold-alpha' }, mode: 'hold' }
    ])
    const alphaTask = evaluateWorkspaceDispatchPolicy({ taskId: 'urgent-alpha', repository: alpha, priority: 'P3' }, { policy: p, workspaceRoot: root })
    assert.equal(alphaTask.eligible, true)
    assert.equal(alphaTask.priority, 'P0')
    assert.equal(alphaTask.task.repository, alpha)
    assert.equal(evaluateWorkspaceDispatchPolicy({ taskId: 'hold-alpha', repository: alpha }, { policy: p, workspaceRoot: root }).reason, 'policy_hold')
    assert.equal(evaluateWorkspaceDispatchPolicy({ taskId: 'ordinary', repository: stridenet }, { policy: p, workspaceRoot: root }).reason, 'policy_hold')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('notBefore and recurring local schedule windows defer work without changing its priority', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-policy-schedule-'))
  const repo = makeRepo(root, 'alpha')
  try {
    const p = policy([
      { id: 'future', match: { workItem: 'future' }, priority: 'P1', notBefore: '2027-01-01T00:00:00Z' },
      { id: 'weekday-window', match: { workItem: 'windowed' }, schedule: { timezone: 'Asia/Kolkata', daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '18:00' } }
    ])
    const before = evaluateWorkspaceDispatchPolicy({ taskId: 'future', repository: repo }, { policy: p, workspaceRoot: root, now: new Date('2026-12-31T00:00:00Z') })
    assert.equal(before.eligible, false)
    assert.equal(before.reason, 'not_before')
    const inWindow = evaluateWorkspaceDispatchPolicy({ taskId: 'windowed', repository: repo }, { policy: p, workspaceRoot: root, now: new Date('2026-12-21T06:00:00Z') })
    assert.equal(inWindow.eligible, true)
    const outOfWindow = evaluateWorkspaceDispatchPolicy({ taskId: 'windowed', repository: repo }, { policy: p, workspaceRoot: root, now: new Date('2026-12-21T20:00:00Z') })
    assert.equal(outOfWindow.eligible, false)
    assert.equal(outOfWindow.reason, 'outside_schedule_window')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('filterWorkspaceDispatchTasks returns policy-blocked records separately', () => {
  const root = mkdtempSync(join('/tmp', 'workspace-policy-filter-'))
  const alpha = makeRepo(root, 'alpha')
  const held = makeRepo(root, 'held')
  try {
    const result = filterWorkspaceDispatchTasks([
      { taskId: 'a', state: 'queued', jobs: [{ type: 'plan', status: 'pending' }], repository: alpha, priority: 'P2' },
      { taskId: 'b', state: 'queued', jobs: [{ type: 'plan', status: 'pending' }], repository: held, priority: 'P1' },
      { taskId: 'c', state: 'queued', jobs: [{ type: 'plan', status: 'pending' }], priority: 'P0' }
    ], { policy: policy([{ id: 'hold-held', match: { repository: 'held' }, mode: 'hold' }]), workspaceRoot: root })
    assert.deepEqual(result.eligible.map((t) => t.taskId), ['a'])
    assert.deepEqual(result.blocked.map((t) => [t.taskId, t.reason]), [['b', 'policy_hold'], ['c', 'repository_pin_required']])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('loadWorkspaceDispatchPolicy fails closed for missing and malformed policy files', () => {
  const dir = mkdtempSync(join('/tmp', 'workspace-policy-load-'))
  try {
    const missing = loadWorkspaceDispatchPolicy({ policyPath: join(dir, 'missing.json'), workspaceRoot: dir })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'dispatch_policy_missing')
    const file = join(dir, 'bad.json')
    writeFileSync(file, '{bad json')
    const invalid = loadWorkspaceDispatchPolicy({ policyPath: file, workspaceRoot: dir })
    assert.equal(invalid.ok, false)
    assert.match(invalid.reason, /^dispatch_policy_unreadable:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

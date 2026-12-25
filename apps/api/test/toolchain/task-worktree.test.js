import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureTaskWorktree } from '../../src/toolchain/dispatch/task-worktree.js'
import { checkExecutionWorktreeGate } from '../../src/toolchain/dispatch/repository-root.js'

test('task worktree is created on a deterministic branch and safely reused', () => {
  const root = mkdtempSync('/tmp/task-worktree-')
  const repo = join(root, 'alpha')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.invalid'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'README.md'), 'base\\n')
  execFileSync('git', ['-C', repo, 'add', 'README.md'])
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'base'])
  try {
    const first = ensureTaskWorktree({ repository: repo, taskId: 'TASK/42', workspaceRoot: root })
    assert.equal(first.ok, true)
    assert.equal(first.reused, false)
    assert.equal(execFileSync('git', ['-C', first.path, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), first.branch)
    const second = ensureTaskWorktree({ repository: repo, taskId: 'TASK/42', workspaceRoot: root, existingWorktree: first.path, existingBranch: first.branch })
    assert.equal(second.path, first.path)
    assert.equal(second.reused, true)
    const gate = checkExecutionWorktreeGate({ repository: repo, worktree: first.path, cwd: first.path })
    assert.equal(gate.ok, true, JSON.stringify(gate))
    assert.equal(checkExecutionWorktreeGate({ repository: repo, worktree: first.path, cwd: repo }).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('task worktree refuses repositories outside the workspace root', () => {
  const root = mkdtempSync('/tmp/task-worktree-root-')
  const outside = mkdtempSync('/tmp/task-worktree-outside-')
  mkdirSync(join(outside, '.git'))
  try {
    assert.throws(() => ensureTaskWorktree({ repository: outside, taskId: 'TASK-1', workspaceRoot: root }), /repository_outside_workspace/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

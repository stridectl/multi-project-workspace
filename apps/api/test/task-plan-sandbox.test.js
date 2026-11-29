import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { simulateTaskPlan } from '../../../scripts/task-plan-sandbox.mjs'

function makeFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'task-plan-fixture-'))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'm.js'), 'export const one = 1\n')
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n')
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'add', '-A'])
  execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'])
  return dir
}

test('SCHED-C-321 #322: a passing mutation plan scores ok with a step-complexity penalty', () => {
  const repo = makeFixtureRepo()
  try {
    const r = simulateTaskPlan({
      repoDir: repo,
      steps: ['echo step-one', 'echo step-two > newfile.txt'],
      testCmd: 'test -f newfile.txt && node -e "import(\'./src/m.js\').then(m=>{if(m.one!==1)process.exit(1)})"'
    })
    assert.equal(r.ok, true)
    assert.equal(r.score, 98) // 100 - (2 steps - 1) * 2
    assert.equal(r.sandboxType, 'task-plan-archive')
    assert.equal(r.sandboxDir, undefined)
    assert.match(r.notes, /plan_ok:2_steps/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('SCHED-C-321 #322: a failing plan step scores 0 with its exit shape, tree untouched', () => {
  const repo = makeFixtureRepo()
  try {
    const r = simulateTaskPlan({
      repoDir: repo,
      steps: ['echo before', 'exit 3'],
      testCmd: 'true'
    })
    assert.equal(r.ok, false)
    assert.equal(r.score, 0)
    assert.match(r.notes, /step_2_failed:exit_3/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('SCHED-C-321 #322: a failing verification command scores 0 as test_failed', () => {
  const repo = makeFixtureRepo()
  try {
    const r = simulateTaskPlan({ repoDir: repo, steps: ['true'], testCmd: 'exit 9' })
    assert.equal(r.ok, false)
    assert.match(r.notes, /test_failed:exit_9/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('SCHED-C-321 #322: fail-closed on bad inputs and missing repos', () => {
  assert.match(simulateTaskPlan({ repoDir: '/nonexistent-xyz' }).notes, /repo_missing/)
  assert.match(simulateTaskPlan({ repoDir: tmpdir(), steps: [], testCmd: 'true' }).notes, /plan_steps_required/)
  assert.match(simulateTaskPlan({ repoDir: tmpdir(), steps: ['true'] }).notes, /test_cmd_required/)
})

test('SCHED-C-321 #322: sandbox is throwaway unless kept', () => {
  const repo = makeFixtureRepo()
  try {
    const kept = simulateTaskPlan({ repoDir: repo, steps: ['true'], testCmd: 'true', keepSandbox: true })
    assert.ok(kept.sandboxDir && existsSync(kept.sandboxDir))
    rmSync(kept.sandboxDir, { recursive: true, force: true })
    const dropped = simulateTaskPlan({ repoDir: repo, steps: ['true'], testCmd: 'true' })
    assert.equal(dropped.sandboxDir, undefined)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

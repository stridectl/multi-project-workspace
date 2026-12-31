// Proposed L2D v2.1 rollback integration test: dirty production refuses, disposable
// resets to base_HEAD, clean status/marker removal/audit verified. No production repo.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { rollbackL2DWorktree } from '../src/l2dRollback.js'

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

async function makeRepo() {
  const root = await mkdtemp(join(tmpdir(), 'l2d-rollback-'))
  const repo = join(root, 'repo')
  const wt = join(root, 'wt')
  await mkdir(repo)
  await mkdir(wt)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'test'])
  await writeFile(join(repo, 'base.txt'), 'base')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'base'])
  const base = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['worktree', 'add', '-b', 'l2d/run', wt])
  await writeFile(join(wt, 'marker.txt'), 'marker')
  git(wt, ['add', '.'])
  git(wt, ['commit', '-m', 'dirty marker'])
  return { root, repo, wt, base }
}

test('dirty production worktree is refused, no force delete', async () => {
  const { root, wt, base } = await makeRepo()
  assert.throws(
    () => rollbackL2DWorktree({ repoRoot: root, worktreePath: wt, baseHEAD: base, ownership: 'production', markerPaths: ['marker.txt'] }),
    /production_dirty_force_delete_refused/
  )
  await rm(root, { recursive: true, force: true })
})

test('dirty disposable with explicit allow resets, cleans, removes markers, audits', async () => {
  const { root, wt, base } = await makeRepo()
  const events = []
  const result = rollbackL2DWorktree({
    repoRoot: root,
    worktreePath: wt,
    baseHEAD: base,
    ownership: 'disposable',
    allowDirtyDisposable: true,
    markerPaths: ['marker.txt'],
    audit: (event) => events.push(event),
  })
  assert.equal(result.clean, true)
  assert.equal(events[0].event, 'l2d_rollback')
  assert.equal(events[0].clean_after, true)
  assert.equal(events[0].marker_paths_removed.length, 1)
  await rm(root, { recursive: true, force: true })
})

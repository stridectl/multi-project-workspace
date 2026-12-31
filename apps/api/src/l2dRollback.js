// L2D v2.1 concrete rollback guard. Proposed; not applied.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function rollbackL2DWorktree({
  repoRoot,
  worktreePath,
  baseHEAD,
  ownership = 'production',
  allowDirtyDisposable = false,
  markerPaths = [],
  audit,
}) {
  if (!repoRoot || !worktreePath || !baseHEAD) throw new Error('rollback_inputs_invalid')
  if (!['production', 'task', 'disposable'].includes(ownership)) throw new Error('rollback_ownership_invalid')
  if (ownership === 'production') allowDirtyDisposable = false
  if (!existsSync(worktreePath)) throw new Error('worktree_missing')
  const before = git(worktreePath, ['status', '--porcelain'])
  const head = git(worktreePath, ['rev-parse', 'HEAD'])
  if (ownership === 'production' && (before || head !== baseHEAD)) throw new Error('production_dirty_force_delete_refused')
  if (before && ownership !== 'production' && !allowDirtyDisposable) throw new Error('dirty_worktree_refused')
  git(worktreePath, ['reset', '--hard', baseHEAD])
  if (before && allowDirtyDisposable) git(worktreePath, ['clean', '-fd'])
  const after = git(worktreePath, ['status', '--porcelain'])
  if (after) throw new Error('rollback_not_clean')
  for (const marker of markerPaths) {
    if (existsSync(join(worktreePath, marker))) throw new Error(`rollback_marker_remaining:${marker}`)
  }
  audit?.({
    event: 'l2d_rollback',
    ownership,
    base_HEAD: baseHEAD,
    dirty_before: Boolean(before),
    allow_dirty_disposable: allowDirtyDisposable,
    clean_after: true,
    marker_paths_removed: markerPaths,
  })
  return { clean: true, base_HEAD: baseHEAD, dirty_before: Boolean(before) }
}

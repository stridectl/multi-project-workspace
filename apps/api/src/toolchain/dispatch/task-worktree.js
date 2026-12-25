import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, join, relative, resolve, sep, isAbsolute } from 'node:path'
import { spawnSync } from 'node:child_process'

function within(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('git_' + args.slice(0, 2).join('_') + '_failed:' + String(result.stderr || '').trim())
  return String(result.stdout || '').trim()
}

function parseWorktrees(output) {
  const entries = []
  let current = null
  for (const line of String(output || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice(9), branch: null }
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '')
    }
  }
  if (current) entries.push(current)
  return entries
}

export function ensureTaskWorktree({
  repository,
  taskId,
  workspaceRoot,
  existingWorktree = null,
  existingBranch = null
} = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('task_id_required')
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) throw new Error('workspace_root_required')
  const root = realpathSync(resolve(workspaceRoot))
  const repo = realpathSync(resolve(repository))
  if (!within(root, repo) || repo === root) throw new Error('repository_outside_workspace')
  const top = realpathSync(git(['rev-parse', '--show-toplevel'], repo))
  if (top !== repo) throw new Error('repository_pin_not_git_root')
  const baseCommit = git(['rev-parse', 'HEAD'], repo)
  const safe = taskId.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72) || 'task'
  const hash = createHash('sha256').update(repo + '\0' + taskId).digest('hex').slice(0, 10)
  const branch = 'swarm/' + safe + '-' + hash
  const base = join(root, '.worktrees', basename(repo))
  mkdirSync(base, { recursive: true })
  const canonicalBase = realpathSync(base)
  if (!within(root, canonicalBase)) throw new Error('worktree_root_outside_workspace')
  const path = resolve(canonicalBase, safe + '-' + hash)
  if (!within(canonicalBase, path)) throw new Error('worktree_path_invalid')
  if (existingWorktree && resolve(existingWorktree) !== path) throw new Error('task_worktree_path_mismatch')
  if (existingBranch && existingBranch !== branch) throw new Error('task_worktree_branch_mismatch')

  const entries = parseWorktrees(git(['worktree', 'list', '--porcelain'], repo))
  const atPath = entries.find((entry) => {
    try { return realpathSync(entry.path) === path } catch { return resolve(entry.path) === path }
  })
  if (atPath) {
    if (atPath.branch !== branch) throw new Error('worktree_registered_with_wrong_branch')
    const actualTop = realpathSync(git(['rev-parse', '--show-toplevel'], path))
    if (actualTop !== path) throw new Error('worktree_root_mismatch')
    return { ok: true, path, branch, baseCommit, reused: true }
  }
  if (existsSync(path)) throw new Error('worktree_path_exists_unregistered')
  if (entries.some((entry) => entry.branch === branch)) throw new Error('task_branch_already_attached')
  const branchExists = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], { cwd: repo }).status === 0
  if (branchExists) git(['worktree', 'add', path, branch], repo)
  else git(['worktree', 'add', '-b', branch, path, baseCommit], repo)
  const actualTop = realpathSync(git(['rev-parse', '--show-toplevel'], path))
  if (actualTop !== path) throw new Error('worktree_root_mismatch_after_create')
  const actualBranch = git(['branch', '--show-current'], path)
  if (actualBranch !== branch) throw new Error('worktree_branch_mismatch_after_create')
  return { ok: true, path, branch, baseCommit, reused: false }
}

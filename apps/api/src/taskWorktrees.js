// Objective: Manage task-scoped Git worktrees so task execution is isolated and cleanable.
// Requirements: Worktrees live outside the main checkout, every Git call is bounded and shell-free, and lifecycle actions are explicit.
// Decisions: Location convention is parent-of-repo/repo-name-worktrees/task-id-slug with branch task/id-slug, overridable via WORKSPACE_TASK_WORKTREE_ROOT; porcelain parsing is shared with the git-context scan.
// Relevant Files: apps/api/src/taskWorktrees.js, apps/api/src/app.js, apps/api/src/database.js
// Important Context: User file. The opencode CLI has no worktree subcommand, so the workspace manages git worktrees directly and runs the OpenCode CLI inside them.
// Work State: Completed: Implemented; Active: None; Blocked: None; Next Move: Maintain as needed.
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { promisify } from 'node:util'
import { basename, dirname, join, resolve } from 'node:path'

const execFileAsync = promisify(execFile)
function canonicalizePath(targetPath) {
  const resolved = resolve(String(targetPath))
  try {
    return realpathSync.native(resolved)
  } catch {
    const parent = dirname(resolved)
    if (parent !== resolved) {
      try {
        return join(realpathSync.native(parent), basename(resolved))
      } catch {
        return resolved
      }
    }
    return resolved
  }
}

export function defaultWorktreeRoot(repoRoot) {
  return join(dirname(resolve(repoRoot)), `${basename(resolve(repoRoot))}-worktrees`)
}

/**
 * Build the task worktree manager for one repository. All Git access runs
 * through execFile without a shell and is bounded by a timeout.
 */
import {
  DEFAULT_GIT_TIMEOUT_MS,
  parseWorktreePorcelainCore,
  slugifyTaskTitle,
} from './taskWorktreesCore.js'

export {
  slugifyTaskTitle,
} from './taskWorktreesCore.js'

export function parseWorktreePorcelain(output, repositoryRoot) {
  return parseWorktreePorcelainCore(output, repositoryRoot, { canonicalizePath, pathExists: existsSync })
}

export function createTaskWorktrees({
  repoRoot,
  worktreeRoot,
  execFileImpl = execFileAsync,
  env = process.env,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS
} = {}) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('Task worktrees require a repository root.')
  }
  const root = canonicalizePath(repoRoot)
  const resolvedWorktreeRoot = canonicalizePath(
    worktreeRoot ?? env.WORKSPACE_TASK_WORKTREE_ROOT ?? defaultWorktreeRoot(root)
  )

  async function git(args, options = {}) {
    const { stdout } = await execFileImpl('git', ['-C', root, ...args], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      ...options
    })
    return stdout
  }

  function resolveWorktree({ taskId, title, name, branch } = {}) {
    if (!Number.isSafeInteger(taskId) || taskId < 1) {
      throw new Error('A worktree links to a task id.')
    }
    const slug = slugifyTaskTitle(name ?? title)
    return {
      path: join(resolvedWorktreeRoot, `task-${taskId}-${slug}`),
      branch: branch ?? `task/${taskId}-${slug}`
    }
  }

  async function branchExists(branch) {
    try {
      await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      return true
    } catch {
      return false
    }
  }

  async function create({ taskId, title, name, branch }) {
    const location = resolveWorktree({ taskId, title, name, branch })
    // A branch left behind by a hand-removed worktree is reused rather than
    // recreated, so a self-healing relink keeps the task's history.
    if (await branchExists(location.branch)) {
      await git(['worktree', 'add', location.path, location.branch])
    } else {
      await git(['worktree', 'add', '-b', location.branch, location.path])
    }
    return location
  }

  async function remove({ path, force = false }) {
    await git(['worktree', 'remove', ...(force ? ['--force'] : []), path])
    await git(['worktree', 'prune'])
  }

  async function prune() {
    await git(['worktree', 'prune'])
  }

  async function listEntries() {
    const output = await git(['worktree', 'list', '--porcelain'])
    return parseWorktreePorcelain(output, root)
  }

  return {
    repoRoot: root,
    worktreeRoot: resolvedWorktreeRoot,
    resolveWorktree,
    create,
    remove,
    prune,
    listEntries
  }
}

/**
 * SWARM-DISPATCH-RULES-HARDENING-001 rule 1 — pre-build execution-CWD gate.
 *
 * A task pins the repository its work belongs to (`task.repository`); the queue
 * runner derives an execution cwd from that pin and passes it to the wrapper.
 * Before a mutating CLI is spawned the wrapper must prove that the resolved cwd
 * is exactly that repository. Anything else fails closed instead of running a
 * real build against the wrong checkout (the 2026-12-11 `71377f3` gap).
 *
 * Resolution order for a repository value:
 *   1. path-like value (absolute, `./`, `../`, or contains a slash) -> that path;
 *   2. bare slug equal to this checkout's `workspace-repo.json` repoId -> this
 *      checkout root (works inside git worktrees, not just the primary copy);
 *   3. bare slug -> `$SWARM_REPOS_ROOT/<slug>` (default `~/Code/<slug>`).
 *
 * No network, no Git calls, no writes: the gate is a pure filesystem check.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// apps/api/src/toolchain/dispatch/repository-root.js -> repository root
export const MODULE_REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')

const defaultFs = Object.freeze({ existsSync, readFileSync, realpathSync, statSync })

export function isPathLikeRepository(repository) {
  const value = String(repository ?? '').trim()
  if (!value) return false
  return value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || value.includes('/')
}

function canonicalDirectory(candidate, fsImpl = defaultFs) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  try {
    if (!fsImpl.existsSync(candidate)) return null
    if (!fsImpl.statSync(candidate).isDirectory()) return null
    return fsImpl.realpathSync(candidate)
  } catch {
    return null
  }
}

function readRepositoryId(selfRoot, fsImpl = defaultFs) {
  if (!selfRoot) return null
  try {
    const doc = JSON.parse(fsImpl.readFileSync(join(selfRoot, 'workspace-repo.json'), 'utf8'))
    const id = typeof doc?.repoId === 'string' ? doc.repoId.trim() : ''
    return id || null
  } catch {
    return null
  }
}

/**
 * Resolve a repository slug/path to its canonical (realpath) directory.
 * Returns null when the value is empty or cannot be proven to be a directory.
 */
export function resolveRepositoryRoot({
  repository,
  cwd = process.cwd(),
  reposRoot = null,
  home = null,
  selfRoot = MODULE_REPOSITORY_ROOT,
  fsImpl = defaultFs
} = {}) {
  const value = String(repository ?? '').trim()
  if (!value) return null

  if (isPathLikeRepository(value)) {
    const absolute = isAbsolute(value) ? value : resolve(cwd, value)
    return canonicalDirectory(absolute, fsImpl)
  }

  if (readRepositoryId(selfRoot, fsImpl) === value) {
    const selfDirectory = canonicalDirectory(selfRoot, fsImpl)
    if (selfDirectory) return selfDirectory
  }

  const workspaceRoot = reposRoot ? resolve(String(reposRoot)) : join(home || homedir(), 'Code')
  return canonicalDirectory(join(workspaceRoot, value), fsImpl)
}

/**
 * Fail-closed pre-spawn gate.
 *
 * `expectedRoot` is the repository the task pins (or the default when unpinned);
 * `actualCwd` is the realpath of the directory the CLI would run in. Equality is
 * required: a subdirectory of the pinned repository is still a wrong worktree for
 * a mutating build.
 */
export function checkExecutionCwdGate({
  repository,
  cwd = process.cwd(),
  reposRoot = null,
  home = null,
  selfRoot = MODULE_REPOSITORY_ROOT,
  fsImpl = defaultFs
} = {}) {
  const pinned = String(repository ?? '').trim()
  const expectedRoot = resolveRepositoryRoot({ repository: pinned, cwd, reposRoot, home, selfRoot, fsImpl })
  if (!expectedRoot) {
    return {
      ok: false,
      reason: `repository_root_unresolved:${pinned || 'missing'}`,
      expectedRoot: null,
      actualCwd: null
    }
  }
  const actualCwd = canonicalDirectory(resolve(cwd), fsImpl)
  if (!actualCwd) {
    return {
      ok: false,
      reason: `execution_cwd_unresolved:${cwd}`,
      expectedRoot,
      actualCwd: null
    }
  }
  if (actualCwd !== expectedRoot) {
    return {
      ok: false,
      reason: 'execution_cwd_repository_mismatch',
      expectedRoot,
      actualCwd
    }
  }
  return { ok: true, reason: null, expectedRoot, actualCwd }
}


/**
 * Verify that an execution cwd is a linked Git worktree belonging to the
 * task's pinned primary repository. The cwd must equal the worktree root.
 */
export function checkExecutionWorktreeGate({ repository, worktree, cwd = process.cwd(), reposRoot = null, home = null, selfRoot = MODULE_REPOSITORY_ROOT, fsImpl = defaultFs } = {}) {
  const expectedRoot = resolveRepositoryRoot({ repository, cwd, reposRoot, home, selfRoot, fsImpl })
  if (!expectedRoot) return { ok: false, reason: 'repository_root_unresolved', expectedRoot: null, actualCwd: null }
  const actualCwd = canonicalDirectory(resolve(cwd), fsImpl)
  const actualWorktree = canonicalDirectory(resolve(worktree || ''), fsImpl)
  if (!actualWorktree) return { ok: false, reason: 'execution_worktree_unresolved', expectedRoot, actualCwd }
  if (!actualCwd || actualCwd !== actualWorktree) return { ok: false, reason: 'execution_cwd_worktree_mismatch', expectedRoot, actualCwd, actualWorktree }
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: actualWorktree, encoding: 'utf8' })
  if (top.status !== 0 || canonicalDirectory(String(top.stdout || '').trim(), fsImpl) !== actualWorktree) {
    return { ok: false, reason: 'execution_worktree_git_root_invalid', expectedRoot, actualCwd, actualWorktree }
  }
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: actualWorktree, encoding: 'utf8' })
  if (common.status !== 0) return { ok: false, reason: 'execution_worktree_common_dir_unresolved', expectedRoot, actualCwd, actualWorktree }
  const commonPath = resolve(actualWorktree, String(common.stdout || '').trim())
  const expectedCommon = canonicalDirectory(join(expectedRoot, '.git'), fsImpl)
  const actualCommon = canonicalDirectory(commonPath, fsImpl)
  if (!expectedCommon || actualCommon !== expectedCommon) {
    return { ok: false, reason: 'execution_worktree_repository_mismatch', expectedRoot, actualCwd, actualWorktree, actualCommon }
  }
  return { ok: true, reason: null, expectedRoot, actualCwd, actualWorktree, actualCommon }
}

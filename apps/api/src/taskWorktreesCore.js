// Objective: Pure task-worktree algebra - porcelain parsing, path normalization and slug generation.
// Requirements: Zero host I/O. Git output, repository roots and titles are values; the adapter owns processes and the clock.
// Relevant Files: apps/api/src/taskWorktrees.js (adapter), apps/api/src/taskWorktreesCore.js
// Important Context: Extracted from the user file taskWorktrees.js without behavior change.

export const DEFAULT_GIT_TIMEOUT_MS = 60000

const MAX_SLUG_LENGTH = 40

function normalizePorcelainPath(rawPath, { canonicalizePath, pathExists }) {
  const value = String(rawPath ?? '')
  if (!value) return value
  if (/^[A-Za-z]:[\\/]/.test(value) || pathExists(value)) {
    return canonicalizePath(value)
  }
  return value
}

/**
 * Turn a task title into a filesystem-safe slug fragment.
 */

export function slugifyTaskTitle(title) {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '')
  return slug || 'task'
}

/**
 * Parse `git worktree list --porcelain` output into tracking entries with the
 * same shape the git-context scan persists. Shared so the task worktree
 * lifecycle and the scan route never drift apart.
 */

export function parseWorktreePorcelainCore(
  output,
  repositoryRoot,
  { canonicalizePath = (value) => value, pathExists = () => false } = {}
) {
  const normalize = (rawPath) => normalizePorcelainPath(rawPath, { canonicalizePath, pathExists })
  const normalizedRoot = normalize(String(repositoryRoot))
  const entries = []
  let current = {}
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current.worktreePath) entries.push(current)
      current = {
        repositoryRoot: normalizedRoot,
        worktreePath: normalize(line.slice(9).trim())
      }
    } else if (line.startsWith('HEAD ')) {
      current.headCommit = line.slice(5).trim()
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice(7).trim().replace('refs/heads/', '')
    } else if (line === '') {
      if (current.worktreePath) entries.push(current)
      current = {}
    }
  }
  if (current.worktreePath) entries.push(current)
  for (const entry of entries) {
    entry.branch ??= ''
    entry.headCommit ??= ''
  }
  return entries
}

/**
 * Default worktree root: a sibling directory of the repository so the main
 * checkout, its scans, and git status stay clean.
 */

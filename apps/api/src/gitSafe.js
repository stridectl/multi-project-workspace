/**
 * Repository-scoped Git trust for services/agents running under a different OS user
 * than the checkout owner. Never changes global/system Git configuration.
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export function findGitRoot(startDir = process.cwd()) {
  let current = resolve(startDir)
  while (true) {
    if (existsSync(join(current, '.git'))) return realpathSync(current)
    const parent = dirname(current)
    if (parent === current) return resolve(startDir)
    current = parent
  }
}

/** Build argv with trust scoped to exactly one repository/worktree. */
export function safeGitArgs(repoDir, args = []) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) throw new TypeError('git_repository_path_required')
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new TypeError('git_arguments_must_be_strings')
  const root = findGitRoot(repoDir)
  return ['-c', 'safe.directory=' + root, '-C', root, ...args]
}

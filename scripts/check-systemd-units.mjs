#!/usr/bin/env node
/**
 * Self-check gate: entry/systemd/*.{service,timer} (repo source of truth)
 * vs ~/.config/systemd/user/ (installed). Missing or differing units fail
 * the check (exit 1) so installed-unit drift cannot accumulate silently.
 * Baseline is drift-free as of 2026-12-16 (MM-NAMING-SYSTEM program).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
let workspaceRoot = resolve(repoRoot, '..')
try {
  // In a linked worktree, the shared Git directory identifies the primary
  // MPW checkout and therefore the stable workspace root.
  const commonGitDir = execFileSync(
    'git',
    ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  ).trim()
  if (commonGitDir) workspaceRoot = resolve(dirname(commonGitDir), '..')
} catch {
  // Keep the historical repository-relative fallback for source archives.
}
const repoSystemdDir = resolve(workspaceRoot, 'entry', 'systemd')
const installedDir = join(homedir(), '.config', 'systemd', 'user')

if (!existsSync(repoSystemdDir)) {
  console.log('[warn] check-systemd-units: entry/systemd not found, skipping')
  process.exit(0)
}

let drift = 0
for (const name of readdirSync(repoSystemdDir).sort()) {
  if (!/\.(service|timer)$/.test(name)) continue
  const repoPath = join(repoSystemdDir, name)
  const installedPath = join(installedDir, name)
  if (!existsSync(installedPath)) {
    console.log(`[warn] systemd unit not installed: ${name}`)
    drift += 1
    continue
  }
  const repoText = readFileSync(repoPath, 'utf8')
  const installedText = readFileSync(installedPath, 'utf8')
  if (repoText !== installedText) {
    console.log(`[warn] systemd unit drift (repo != installed): ${name}`)
    drift += 1
  }
}
console.log(drift === 0
  ? '[ok] check-systemd-units: repo and installed units match'
  : `[fail] check-systemd-units: ${drift} drifted/missing unit(s) — sync entry/systemd with ~/.config/systemd/user/`)
process.exit(drift === 0 ? 0 : 1)

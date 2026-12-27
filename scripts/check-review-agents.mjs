#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
let workspaceRoot = resolve(repoRoot, '..')
try {
  const commonDir = spawnSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
    timeout: 5000
  })
  if (commonDir.status === 0) {
    const gitCommonDir = String(commonDir.stdout || '').trim()
    if (gitCommonDir) workspaceRoot = resolve(dirname(gitCommonDir), '..')
  }
} catch {
  // Keep the filesystem fallback when git metadata is unavailable.
}

const checker = resolve(workspaceRoot, '.opencode', 'scripts', 'review-agents.py')
const python = process.env.SWARM_PYTHON || process.env.PYTHON || resolve(workspaceRoot, '.venv', 'bin', 'python')

if (!existsSync(checker)) {
  console.error(`[fail] check-review-agents: ${checker} not found, skipping is not allowed`)
  process.exit(1)
}

const result = spawnSync(python, [checker, '--check'], {
  cwd: workspaceRoot,
  encoding: 'utf8',
  env: process.env,
  timeout: 30000
})

if (result.stdout) process.stdout.write(result.stdout)
if (result.stderr) process.stderr.write(result.stderr)

if (result.error) {
  console.error(`[fail] check-review-agents: ${result.error.message}`)
  process.exit(1)
}

process.exit(result.status ?? 1)

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveStateRoot } from '../../../scripts/swarm-state-paths.mjs'

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_MPW_DIR = resolve(PKG_DIR, '..', '..', '..')

/** Canonical SWARM_* environment contract shared by CLI, API, TUI, GUI, and SDKs. */
export function resolveEnv(env = process.env) {
  const mpwDir = env.MPW_DIR ? resolve(env.MPW_DIR) : DEFAULT_MPW_DIR
  const workspaceRoot = env.SWARM_WORKSPACE_ROOT ? resolve(env.SWARM_WORKSPACE_ROOT) : dirname(mpwDir)
  const stateDir = resolveStateRoot(env)
  const boardDb = env.SWARM_BOARD_DB ? resolve(env.SWARM_BOARD_DB) : join(mpwDir, 'apps', 'api', 'data', 'workspace.sqlite')
  const apiUrl = env.SWARM_API_URL || 'http://127.0.0.1:4100/api/swarm'
  const windowSec = Number(env.SWARM_WINDOW_SEC || 300) || 300
  const horizonMs = Number(env.SWARM_HORIZON_MS || 18000000) || 18000000
  // Unified stop sources (MM-NAMING-SYSTEM): canonical ledger/STOP_SWARM,
  // legacy overnight/STOP_SWARM, agents kill-switch file, env override.
  const stopFiles = [
    join(stateDir, 'ledger', 'STOP_SWARM'),
    join(stateDir, 'overnight', 'STOP_SWARM'),
    join(stateDir, 'active', 'overnight', 'kill-switch'),
    join(stateDir, 'active', 'overnight', 'STOP_SWARM'),
  ]
  const stopFile = stopFiles[0]
  return {
    MPW_DIR: mpwDir,
    SWARM_WORKSPACE_ROOT: workspaceRoot,
    SWARM_STATE_DIR: stateDir,
    SWARM_BOARD_DB: boardDb,
    SWARM_API_URL: apiUrl,
    SWARM_WINDOW_SEC: windowSec,
    SWARM_HORIZON_MS: horizonMs,
    NODE_VERSION: process.version,
    killSwitch: env.SWARM_KILL_SWITCH === '1' || stopFiles.some((f) => existsSync(f)) ? 'ARMED' : 'clear'
  }
}

/** Standard success envelope across SDK, CLI (--json), and HTTP API. */
export function ok(domain, data) {
  return { ok: true, schema: `swarm.${domain}/v1`, data }
}

/** Standard error envelope across SDK, CLI (--json), and HTTP API. */
export function err(domain, code, message, { recoverable = true } = {}) {
  return { ok: false, schema: `swarm.${domain}/v1`, error: { code, message, recoverable } }
}

import { accessSync, constants } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * Legacy dispatch command table. FAIL-CLOSED: a CLI without a verified entry, or whose `--help`
 * does not contain every required flag, is refused. This table remains the executor's current command path.
 * The expanded Vibe/Copilot/Codex/Hermes capability contract lives in headless-cli-adapters.js and is
 * not wired into dispatch until the separate HCLI-07 integration gate. Authentication/readiness is separate.
 * Resume applies only to `reuse_session` plans; `create_session` lets the CLI mint its own id.
 */

import { CLI_COMMAND_SPECS, CLI_VERIFIED_AT } from './cli-command-specs.js';

export { CLI_COMMAND_SPECS, CLI_VERIFIED_AT };

import { buildCliCommand as coreBuildCliCommand, resolveOpencodeAgent } from './cli-command-core.js'

export { resolveOpencodeAgent };

export function buildCliCommand(options = {}) {
  return coreBuildCliCommand({
    ...options,
    env: options.env ?? process.env,
    resolveBinary: resolveCliBinary,
    evaluateCompaction: evaluateSessionCompaction,
    applyCompactPrefixFn: applyCompactPrefix,
    hermesSessionOverride: process.env.SWARM_HERMES_SESSION_OVERRIDE ?? null
  });
}


/** Resolve the isolated headless OpenCode binary without consulting Desktop or HTTP services. */
export function resolveCliBinary(cli, env = process.env) {
  const spec = CLI_COMMAND_SPECS[cli]
  if (!spec) return null
  if (cli !== 'opencode') return spec.bin
  const candidates = [
    env.OPENCODE_BIN,
    join(env.HOME || homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch { /* try the next explicitly known headless location */ }
  }
  return spec.bin
}

/** Check the resolved CLI executable without starting it or contacting a provider. */
export function isCliBinaryAvailable(cli, env = process.env) {
  const bin = resolveCliBinary(cli, env)
  if (!bin) return false
  if (isAbsolute(bin)) {
    try { accessSync(bin, constants.X_OK); return true } catch { return false }
  }
  const locator = process.platform === 'win32' ? 'where' : 'which'
  return spawnSync(locator, [bin], { encoding: 'utf8', env }).status === 0
}

import { applyCompactPrefix, evaluateSessionCompaction } from './session-compactor.js'


/**
 * Enforce explicit OpenCode agent isolation:
 * - Explicit `agent` must be `'plan'` or `'build'`.
 * - Otherwise `role` maps planner/reviewer roles -> `'plan'` and builder/worker roles -> `'build'`.
 * - Missing or invalid agent/role fails closed; never silently defaults to `'build'`.
 */
/** Alias groups: several CLIs spell the same concept with a short flag
 * (verified per-CLI in --help): model -m|--model, session -s|--session,
 * prompt/print -p|--prompt|--print. Dual-accept in help verification. */
const REQUIRED_FLAG_ALIASES = Object.freeze({
  '--model': ['-m'],
  '--session': ['-s'],
  '--prompt': ['-p'],
  '--print': ['-p']
})

function helpHasFlag(text, flag) {
  if (text.includes(flag)) return true
  for (const alias of REQUIRED_FLAG_ALIASES[flag] || []) {
    if (new RegExp(`(^|[\\s,])${alias.replace(/-/g, '\\-')}(\\s|=|:|$)`).test(text)) return true
  }
  return false
}

/** Fail-closed check of a CLI's own `--help` output for every required flag. */
export function verifyHelpOutput(cli, helpText) {
  const spec = CLI_COMMAND_SPECS[cli]
  if (!spec) return { ok: false, missing: [], reason: `cli_flags_unverified:${cli}` }
  const text = String(helpText || '')
  const missing = spec.requiredFlags.filter((f) => !helpHasFlag(text, f))
  return missing.length
    ? { ok: false, missing, reason: `cli_flags_unverified:${cli}:${missing.join(',')}` }
    : { ok: true, missing: [] }
}

const SECRET_PATTERNS = [/sk-[A-Za-z0-9_-]{16,}/g, /gh[pousr]_[A-Za-z0-9_]{20,}/g, /AKIA[0-9A-Z]{16}/g, /AIza[0-9A-Za-z_-]{30,}/g]
const SECRET_FLAGS = new Set(['-k', '--key', '--api-key', '--token'])

/** argv safe for logs/dry-run output: prompt masked, secret-looking values and secret-flag values redacted. */
export function redactArgv(argv, prompt) {
  const out = []
  let redactNext = false
  for (const arg of argv) {
    if (redactNext) { out.push('<redacted>'); redactNext = false; continue }
    if (SECRET_FLAGS.has(arg)) { out.push(arg); redactNext = true; continue }
    if (arg === prompt) { out.push('<prompt>'); continue }
    out.push(SECRET_PATTERNS.reduce((s, re) => s.replace(re, '<redacted>'), String(arg)))
  }
  return out
}

const SAFE_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'PATHEXT',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'NO_COLOR', 'CI'
])
const CLI_ENV = {
  agy: [],
  opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'],
  cline: ['CLINE_DIR'],
  vibe: ['VIBE_HOME', 'VIBE_CWD', 'DBUS_SESSION_BUS_ADDRESS'],
  hermes: ['HERMES_HOME'],
  kilo: ['KILO_HOME'],
  copilot: ['COPILOT_HOME']
}

/**
 * Child env: safe base variables + CLI home/config variables + explicitly named passthrough + explicit overrides.
 * Credentials are NOT inherited implicitly (CLIs normally authenticate from their own config). Callers get
 * back only key NAMES for logging, never values.
 */
export function buildChildEnv({ env = process.env, cli, passthrough = [], overrides = {} } = {}) {
  const allowed = new Set([...SAFE_ENV, ...(CLI_ENV[cli] || []), ...passthrough])
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (allowed.has(k) || k.startsWith('LC_'))) out[k] = v
  }
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined && v !== null) out[k] = String(v)
  return out
}

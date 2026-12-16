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
export const CLI_VERIFIED_AT = '2026-11-20'

export const CLI_COMMAND_SPECS = Object.freeze({
  agy: {
    bin: 'agy',
    helpArgs: ['--help'],
    requiredFlags: ['--print', '--model', '--conversation']
  },
  opencode: {
    bin: 'opencode',
    helpArgs: ['run', '--help'],
    requiredFlags: ['--standalone', '--session', '--model']
  },
  cline: {
    bin: 'cline',
    helpArgs: ['--help'],
    requiredFlags: ['--cwd', '--model', '--id', '--json']
  },
  vibe: {
    bin: 'vibe',
    helpArgs: ['--help'],
    requiredFlags: ['--workdir', '--prompt', '--resume', '--model', '--output']
  },
  hermes: {
    bin: 'hermes',
    helpArgs: ['--help'],
    requiredFlags: ['--oneshot', '--resume', '--provider', '--in']
  },
  kilo: {
    bin: 'kilo',
    helpArgs: ['run', '--help'],
    requiredFlags: ['--session', '--model', '--format']
  },
  copilot: {
    bin: 'copilot',
    helpArgs: ['--help'],
    requiredFlags: ['-p', '--model', '--resume']
  }
})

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

const fail = (reason) => ({ ok: false, reason })

const ALLOWED_OPENCODE_AGENTS = new Set(['plan', 'build'])

/**
 * Enforce explicit OpenCode agent isolation:
 * - Explicit `agent` must be `'plan'` or `'build'`.
 * - Otherwise `role` maps planner/reviewer roles -> `'plan'` and builder/worker roles -> `'build'`.
 * - Missing or invalid agent/role fails closed; never silently defaults to `'build'`.
 */
export function resolveOpencodeAgent({ agent = null, role = null } = {}) {
  if (agent !== null && agent !== undefined && String(agent).trim() !== '') {
    const norm = String(agent).trim().toLowerCase()
    if (!ALLOWED_OPENCODE_AGENTS.has(norm)) {
      return { ok: false, reason: `opencode_invalid_agent:${norm}` }
    }
    return { ok: true, agent: norm }
  }
  if (role !== null && role !== undefined && String(role).trim() !== '') {
    const r = String(role).trim().toLowerCase()
    if (r === 'plan' || r === 'planner' || r.startsWith('planner') || r === 'reviewer' || r.startsWith('reviewer')) {
      return { ok: true, agent: 'plan' }
    }
    if (r === 'build' || r === 'builder' || r.startsWith('builder') || r === 'worker' || r.startsWith('worker')) {
      return { ok: true, agent: 'build' }
    }
    return { ok: false, reason: `opencode_invalid_agent:${r}` }
  }
  return { ok: false, reason: 'opencode_agent_required' }
}

export function buildCliCommand({
  cli,
  model,
  provider = null,
  sessionId = null,
  resume = false,
  prompt,
  cwd,
  role = null,
  agent = null,
  autoCompact = true,
  transcriptPath = null,
  compactThresholds = undefined,
  env = process.env
}) {
  const spec = CLI_COMMAND_SPECS[cli]
  if (!spec) return fail(`cli_flags_unverified:${cli}`)
  if (!model) return fail('model_required')
  if (typeof prompt !== 'string' || !prompt.trim()) return fail('prompt_required')
  if (prompt.startsWith('-')) return fail('prompt_must_not_start_with_dash')
  if (resume && !sessionId) return fail('resume_requires_session_id')

  let effectivePrompt = prompt
  let effectiveResume = resume
  let compaction = null
  if (autoCompact && resume) {
    const decision = evaluateSessionCompaction({ cli, sessionId, transcriptPath, thresholds: compactThresholds })
    if (decision.action === 'compact_prefix') {
      effectivePrompt = applyCompactPrefix(prompt, decision.action)
      compaction = { action: decision.action, reason: decision.reason, bytes: decision.bytes, lines: decision.lines }
    } else if (decision.action === 'rotate_session') {
      effectiveResume = false
      compaction = { action: decision.action, reason: decision.reason, bytes: decision.bytes, lines: decision.lines }
    }
  }

  let argv
  switch (cli) {
    case 'agy':
      argv = ['--print', effectivePrompt, '--model', model, ...(effectiveResume ? ['--conversation', sessionId] : [])]
      break
    case 'opencode': {
      const resolvedAgent = resolveOpencodeAgent({ agent, role })
      if (!resolvedAgent.ok) return fail(resolvedAgent.reason)
      const modelSpec = provider
        ? (model.startsWith(`${provider}/`) ? model : `${provider}/${model}`)
        : (model.includes('/') ? model : null)
      if (!modelSpec) return fail('opencode_requires_provider_for_model')
      argv = ['--standalone', 'run', '--agent', resolvedAgent.agent, '--model', modelSpec, ...(effectiveResume ? ['--session', sessionId] : []), effectivePrompt]
      break
    }
    case 'cline': {
      // Safe default is --plan (read-only); --yolo only for explicit write roles.
      const normRole = String(role || '').trim().toLowerCase()
      const clineWrite = normRole === 'build' || normRole.startsWith('builder') || normRole.startsWith('worker')
      argv = ['--cwd', cwd, '--json', ...(clineWrite ? ['--yolo'] : ['--plan']), '--model', model, ...(provider ? ['--provider', provider] : []), ...(effectiveResume ? ['--id', sessionId] : []), effectivePrompt]
      break
    }
    case 'vibe':
      // `--model` applies to new sessions only; a resumed session keeps its pinned model.
      argv = ['--workdir', cwd, '--output', 'json', ...(effectiveResume ? ['--resume', sessionId] : ['--model', model]), '-p', effectivePrompt]
      break
    case 'hermes': {
      const effectiveSession = effectiveResume ? (sessionId || process.env.SWARM_HERMES_SESSION_OVERRIDE || null) : null
      const shouldResume = Boolean(effectiveResume || (!resume && !sessionId && process.env.SWARM_HERMES_SESSION_OVERRIDE))
      const resumeId = effectiveSession || (shouldResume ? process.env.SWARM_HERMES_SESSION_OVERRIDE : null)
      argv = ['-z', effectivePrompt, '-m', model, ...(provider ? ['--provider', provider] : []), '--in', cwd, ...(shouldResume && resumeId ? ['--resume', resumeId] : [])]
      break
    }
    case 'kilo':
      argv = ['run', '--format', 'json', '--model', model, ...(effectiveResume ? ['--session', sessionId] : []), effectivePrompt]
      break
    case 'copilot':
      argv = [...(effectiveResume ? [`--resume=${sessionId}`] : []), '--model', model, '-p', effectivePrompt]
      break
    default:
      return fail(`cli_flags_unverified:${cli}`)
  }
  return { ok: true, bin: resolveCliBinary(cli, env), argv, prompt: effectivePrompt, ...(compaction ? { compaction } : {}) }
}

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

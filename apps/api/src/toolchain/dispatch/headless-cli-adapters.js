/**
 * Provider-neutral headless CLI adapter registry.
 * Metadata and builders only: no provider calls, credential reads, or process execution.
 * Unknown capabilities fail closed; native CLI semantics remain adapter-specific.
 */
export const HEADLESS_ADAPTER_SCHEMA = 'swarm.headless-adapter/v1'

const freeze = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) freeze(child)
  return Object.freeze(value)
}

export const HEADLESS_CLI_ADAPTERS = freeze({
  vibe: {
    id: 'vibe', bin: 'vibe', prompt: ['-p'],
    model: { flag: '--model', pinnedOnResume: false },
    sessions: { create: true, resume: ['--resume', '<sessionId>'], continue: null },
    output: { text: ['--output', 'text'], json: ['--output', 'json'], jsonl: null, parser: { text: 'text', json: 'json_document', jsonl: null } },
    permissions: { kind: 'coarse_auto_approve', scopedAllowDeny: false, requiresExternalSandboxForUnattended: true },
    budgets: { maxTurns: '--max-turns', maxTokens: '--max-tokens', maxPrice: '--max-price', timeLimit: '--time-limit' },
    authentication: { method: 'unknown', evidence: 'No verified CLI-native status command in this adapter' },
    fallbackPolicy: 'unknown_until_inspected',
    notes: ['--auto-approve is deliberately never added implicitly', 'A resumed session retains its original model; model mismatch requires a new session']
  },
  copilot: {
    id: 'copilot', bin: 'copilot', prompt: ['-p'],
    model: { flag: '--model', pinnedOnResume: true },
    sessions: { create: true, resume: ['--resume=<sessionId>'], continue: ['--continue'] },
    output: { text: ['-s'], json: null, jsonl: ['--output-format', 'json'], parser: { text: 'text', json: null, jsonl: 'jsonl_events' } },
    permissions: { kind: 'allow_deny_tools', allow: '--allow-tool', deny: '--deny-tool', defaultDeny: ['write'] },
    budgets: { maxTurns: '--max-autopilot-continues' },
    authentication: { method: 'unknown', evidence: 'GitHub CLI login is not definitive evidence of Copilot CLI authentication' },
    fallbackPolicy: 'unknown_until_inspected',
    notes: ['JSON output is a JSONL event stream, not a single JSON document']
  },
  codex: {
    id: 'codex', bin: 'codex', prompt: ['exec'],
    model: { flag: '--model', alias: '-m', pinnedOnResume: true },
    sessions: { create: true, resume: ['exec', 'resume', '<sessionId>'], resumeLast: ['exec', 'resume', '--last'] },
    output: { text: [], json: null, jsonl: ['--json'], finalMessage: ['-o', '<file>'], parser: { text: 'text', json: null, jsonl: 'jsonl_events' } },
    permissions: { kind: 'sandbox', flag: '--sandbox', profiles: { read_only: 'read-only', workspace_write: 'workspace-write' } },
    budgets: {},
    authentication: { method: 'codex_login_status', command: ['login', 'status'] },
    fallbackPolicy: 'unknown_until_inspected',
    notes: ['Progress/events are emitted as JSONL; -o writes the final message separately']
  },
  hermes: {
    id: 'hermes', bin: 'hermes', prompt: ['-z'],
    model: { flag: '-m', pinnedOnResume: true },
    sessions: { create: true, resume: ['--resume', '<sessionId>'] },
    output: { text: [], json: null, jsonl: null, parser: { text: 'text', json: null, jsonl: null } },
    permissions: { kind: 'external_sandbox_required', nativeScopedControls: false },
    budgets: {},
    authentication: { method: 'hermes_auth_status', command: ['auth', 'status', '<provider>'] },
    fallbackPolicy: 'hermes_local_fallback_list',
    notes: ['Strict model pinning requires an empty configured fallback chain', 'Native CLI permissions are not normalized; external sandbox evidence is required']
  }
})

const fail = (reason) => ({ ok: false, reason })
const isNonEmpty = value => typeof value === 'string' && value.trim().length > 0

export function getHeadlessAdapter(id) {
  return HEADLESS_CLI_ADAPTERS[id] || null
}

/**
 * Build a native argv vector. No shell is used and no command is executed.
 * Permission defaults are read-only; write access must be requested explicitly.
 */
export function buildHeadlessInvocation({
  adapterId, prompt, model, provider = null, cwd = process.cwd(),
  output = 'text', session = null, permissions = { mode: 'read_only' },
  budgets = {}, finalMessagePath = null, externalSandbox = null, timeoutMs = 30 * 60 * 1000
} = {}) {
  const adapter = getHeadlessAdapter(adapterId)
  if (!adapter) return fail(`adapter_unknown:${adapterId}`)
  if (!isNonEmpty(prompt)) return fail('prompt_required')
  if (prompt.startsWith('-')) return fail('prompt_must_not_start_with_dash')
  if (!isNonEmpty(model)) return fail('model_required')
  if (!isNonEmpty(cwd)) return fail('cwd_required')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60 * 60 * 1000) return fail('invalid_timeout_ms')
  if (!['text', 'json', 'jsonl'].includes(output)) return fail(`output_format_unsupported:${output}`)
  const outputArgs = adapter.output[output]
  if (outputArgs === null) return fail(`output_format_unsupported:${adapterId}:${output}`)

  const permissionMode = permissions?.mode || 'read_only'
  if (!['read_only', 'workspace_write'].includes(permissionMode)) return fail(`permission_mode_unsupported:${permissionMode}`)
  const sandboxVerified = externalSandbox?.verified === true && externalSandbox?.mode === permissionMode
  if (adapterId === 'hermes' && !sandboxVerified) return fail(`external_sandbox_required:hermes:${permissionMode}`)
  if (adapterId === 'vibe' && !sandboxVerified) return fail(`external_sandbox_required:vibe:${permissionMode}`)
  if (adapterId === 'vibe' && permissionMode === 'workspace_write' && permissions?.authorized !== true) return fail('operator_authorization_required:vibe_auto_approve')
  if (adapterId === 'copilot' && permissionMode === 'workspace_write' && !(permissions?.allowTools || []).length) return fail('explicit_tool_allowlist_required:copilot_workspace_write')

  const sessionMode = session?.mode || 'create'
  if (!['create', 'resume', 'continue'].includes(sessionMode)) return fail(`session_mode_unsupported:${sessionMode}`)
  const sessionId = session?.id || null
  const resuming = sessionMode === 'resume' || sessionMode === 'continue'
  if (sessionMode === 'resume' && !isNonEmpty(sessionId)) return fail('resume_requires_session_id')
  if (sessionMode === 'continue' && !['copilot', 'codex'].includes(adapterId)) return fail(`session_continue_unsupported:${adapterId}`)
  if (adapterId === 'vibe' && resuming && session?.model !== model) return fail('resumed_session_model_mismatch:create_new_session')

  const argv = []
  if (adapterId === 'codex' && resuming) {
    argv.push('exec', 'resume', ...(sessionMode === 'continue' || sessionId === 'last' ? ['--last'] : [sessionId]), prompt)
  } else if (adapterId === 'hermes') {
    argv.push('-z', prompt, '-m', model)
  } else {
    argv.push(...adapter.prompt, prompt)
  }

  if (adapterId === 'vibe') {
    argv.push('--workdir', cwd)
    if (!resuming) argv.push('--model', model)
    if (resuming) argv.push('--resume', sessionId)
    if (permissionMode === 'workspace_write') argv.push('--auto-approve')
    for (const [key, flag] of Object.entries(adapter.budgets)) {
      const value = budgets[key]
      if (value !== undefined && value !== null) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fail(`invalid_budget:${key}`)
        argv.push(flag, String(value))
      }
    }
  } else if (adapterId === 'copilot') {
    argv.push('--model', model)
    if (sessionMode === 'continue') argv.unshift('--continue')
    else if (resuming) argv.unshift(`--resume=${sessionId}`)
    if (permissionMode === 'read_only') { argv.push('--allow-tool', 'read', '--deny-tool', 'write') }
    const allow = permissions?.allowTools || []
    const deny = permissions?.denyTools || []
    if (!Array.isArray(allow) || !Array.isArray(deny) || [...allow, ...deny].some(x => !isNonEmpty(x))) return fail('invalid_tool_permission_rules')
    for (const rule of allow) argv.push('--allow-tool', rule)
    for (const rule of deny) argv.push('--deny-tool', rule)
    if (budgets.maxTurns !== undefined) {
      if (!Number.isInteger(budgets.maxTurns) || budgets.maxTurns < 1) return fail('invalid_budget:maxTurns')
      argv.push('--max-autopilot-continues', String(budgets.maxTurns))
    }
  } else if (adapterId === 'codex') {
    argv.push('--model', model)
    const sandbox = adapter.permissions.profiles[permissionMode]
    if (!sandbox) return fail(`permission_profile_unsupported:${permissionMode}`)
    argv.push('--sandbox', sandbox)
    if (finalMessagePath) argv.push('-o', finalMessagePath)
  } else if (adapterId === 'hermes') {
    if (provider) argv.push('--provider', provider)
    argv.push('--in', cwd)
    if (resuming) argv.push('--resume', sessionId)
  }

  if (outputArgs.length) argv.push(...outputArgs)
  return {
    ok: true, schema: HEADLESS_ADAPTER_SCHEMA, adapterId, bin: adapter.bin, argv,
    cwd, output, parser: adapter.output.parser[output],
    permissionMode,
    session: { mode: sessionMode, id: sessionId },
    execution: { timeoutMs, retry: 'dispatcher_owned_no_adapter_retry', cancellation: 'parent_process_tree' },
    model: { requested: model, pinned: true, requiresNewSession: adapterId === 'vibe' && resuming ? false : undefined },
    warnings: adapterId === 'vibe' && permissionMode === 'workspace_write'
      ? ['Vibe --auto-approve is broad; an independently verified external sandbox is required']
      : adapterId === 'hermes' ? ['Hermes permission isolation is external to this adapter'] : []
  }
}

function redactHeadlessOutput(value) {
  return String(value ?? '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]')
    .replace(/([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)([^\s'\"]+)/gi, '$1[REDACTED]')
}

function finalTextFromEvents(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (typeof event?.text === 'string') return event.text
    if (typeof event?.output_text === 'string') return event.output_text
    if (event?.type === 'item.completed' && event?.item?.type === 'agent_message' && typeof event.item.text === 'string') return event.item.text
  }
  return null
}

/** Normalize native output without discarding original JSONL events. */
export function normalizeHeadlessOutput({ adapterId, format = 'text', stdout = '', stderr = '', exitCode = 0 } = {}) {
  const adapter = getHeadlessAdapter(adapterId)
  if (!adapter) return fail(`adapter_unknown:${adapterId}`)
  if (!adapter.output.parser[format]) return fail(`output_format_unsupported:${adapterId}:${format}`)
  const text = redactHeadlessOutput(stdout)
  const safeStderr = redactHeadlessOutput(stderr)
  let payload
  if (format === 'text') payload = { kind: 'text', text }
  else if (format === 'json') {
    try { payload = { kind: 'json_document', value: JSON.parse(text) } }
    catch { return fail('output_parse_error:invalid_json_document') }
  } else if (format === 'jsonl') {
    const lines = text.split(/\r?\n/).filter(line => line.trim())
    const events = []
    try {
      for (const line of lines) events.push(JSON.parse(line))
    } catch {
      return fail('output_parse_error:invalid_jsonl_event')
    }
    payload = { kind: 'jsonl_events', events, finalText: finalTextFromEvents(events) }
  } else return fail(`output_format_unsupported:${format}`)
  return {
    ok: true, schema: HEADLESS_ADAPTER_SCHEMA, adapterId, exitCode,
    succeeded: exitCode === 0, payload, stderr: safeStderr
  }
}

/** Native/local auth evidence only. Never reads or returns credential values. */
export function inspectNativeAuth(adapterId, { spawnSyncFn, provider = null } = {}) {
  const adapter = getHeadlessAdapter(adapterId)
  if (!adapter) return { state: 'unknown', detail: `Unknown adapter: ${adapterId}` }
  if (!['codex_login_status', 'hermes_auth_status'].includes(adapter.authentication.method)) {
    return { state: 'unknown', detail: adapter.authentication.evidence || 'No verified native auth status adapter' }
  }
  if (typeof spawnSyncFn !== 'function') return { state: 'unknown', detail: 'No local command inspector supplied' }
  if (adapterId === 'hermes' && !isNonEmpty(provider)) return { state: 'unknown', detail: 'Hermes provider is not pinned' }
  const args = adapterId === 'hermes' ? ['auth', 'status', provider] : adapter.authentication.command
  let result
  try { result = spawnSyncFn(adapter.bin, args, { encoding: 'utf8', timeout: 10000, windowsHide: true }) }
  catch { return { state: 'unknown', detail: `${adapterId} native authentication inspection failed` } }
  const output = `${result?.stdout || ''}\n${result?.stderr || ''}`
  const authenticated = result?.status === 0 && /logged in|authenticated/i.test(output)
  return authenticated
    ? { state: 'authenticated', detail: `${adapterId} native authentication status confirmed` }
    : { state: 'unknown', detail: `${adapterId} native authentication status not confirmed` }
}

/** Only Hermes has a locally inspected fallback adapter at this stage. */
export function inspectFallbackPolicy(adapterId, { spawnSyncFn } = {}) {
  const adapter = getHeadlessAdapter(adapterId)
  if (!adapter) return { state: 'unknown', detail: `Unknown adapter: ${adapterId}`, models: [] }
  if (adapterId !== 'hermes') return { state: 'unknown', detail: `Fallback policy adapter not implemented for ${adapterId}`, models: [] }
  if (typeof spawnSyncFn !== 'function') return { state: 'unknown', detail: 'No local command inspector supplied', models: [] }
  let result
  try { result = spawnSyncFn('hermes', ['fallback', 'list'], { encoding: 'utf8', timeout: 10000, windowsHide: true }) }
  catch { return { state: 'unknown', detail: 'Hermes fallback inspection failed', models: [] } }
  const output = `${result?.stdout || ''}\n${result?.stderr || ''}`
  if (result?.status !== 0) return { state: 'unknown', detail: 'Hermes fallback configuration could not be read locally', models: [] }
  const match = output.match(/Fallback chain \((\d+) entr(?:y|ies)\):([\s\S]*?)(?:\n\s*Tried in order|\n\s*Docs:|$)/i)
  if (!match) return { state: 'unknown', detail: 'Hermes fallback output was not recognized', models: [] }
  const models = [...match[2].matchAll(/^\s*\d+\.\s+(.+?)\s+\(via\s+[^)]+\)\s*$/gm)].map(m => m[1].trim())
  if (models.length !== Number(match[1])) return { state: 'unknown', detail: 'Hermes fallback chain could not be parsed completely', models }
  return models.length
    ? { state: 'unrestricted', detail: 'Configured fallback models can change the task-pinned model', models }
    : { state: 'strict', detail: 'Hermes fallback chain is empty', models }
}

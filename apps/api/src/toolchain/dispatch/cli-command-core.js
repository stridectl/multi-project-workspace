/**
 * Pure CLI command builder (MPW-CLI-BUILD-CORE-001).
 *
 * Zero host I/O: the environment, binary resolver, and compaction policy are
 * injected. The adapter in cli-commands.js supplies the real ports.
 */
import { CLI_COMMAND_SPECS } from './cli-command-specs.js'

const fail = (reason) => ({ ok: false, reason })

const ALLOWED_OPENCODE_AGENTS = new Set(['plan', 'build'])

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
  env,
  resolveBinary,
  evaluateCompaction = null,
  applyCompactPrefixFn = null,
  hermesSessionOverride = null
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
    const decision = typeof evaluateCompaction === 'function'
      ? evaluateCompaction({ cli, sessionId, transcriptPath, thresholds: compactThresholds })
      : { action: 'none' }
    if (decision.action === 'compact_prefix') {
      effectivePrompt = applyCompactPrefixFn(prompt, decision.action)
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
      const effectiveSession = effectiveResume ? (sessionId || hermesSessionOverride || null) : null
      const shouldResume = Boolean(effectiveResume || (!resume && !sessionId && hermesSessionOverride))
      const resumeId = effectiveSession || (shouldResume ? hermesSessionOverride : null)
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
  return { ok: true, bin: resolveBinary(cli, env), argv, prompt: effectivePrompt, ...(compaction ? { compaction } : {}) }
}

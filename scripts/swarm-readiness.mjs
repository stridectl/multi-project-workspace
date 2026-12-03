#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statePaths } from './swarm-state-paths.mjs'
import { isCliBinaryAvailable } from '../apps/api/src/toolchain/dispatch/cli-commands.js'
import { loadAuthorityState, evaluateAuthorization } from '../apps/api/src/toolchain/dispatch/auth-authority.js'

export const READINESS_SCHEMA = 'swarm.readiness/v1'
export const DEFAULT_MAX_OBSERVATION_AGE_MS = 6 * 60 * 60 * 1000
const parseJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const time = v => { const n = Date.parse(v || ''); return Number.isFinite(n) ? n : null }
const commandExists = name => spawnSync('which', [name], { encoding: 'utf8' }).status === 0

export function evaluateSwarmReadiness(input = {}) {
  const checks = []
  const add = (id, pass, detail) => checks.push({ id, state: pass ? 'PASS' : 'BLOCKED', critical: true, detail })
  add('cli_runtime', input.cliAvailable === true, input.cliAvailable ? 'CLI executable found' : 'CLI executable missing')
  const canSelectOrCreate = input.sessionMode === 'select_or_create'
  add('session_registration', canSelectOrCreate || input.sessionFound === true, canSelectOrCreate ? 'No session ID is pinned; dispatcher may reuse an exact match or create a new CLI session' : input.sessionFound ? 'Pinned session found' : 'Pinned session missing')
  add('session_binding', canSelectOrCreate || input.sessionBinding?.valid === true, canSelectOrCreate ? 'No existing session is being asserted; dispatcher must enforce the exact CLI/provider/model/pool during selection or creation' : input.sessionBinding?.detail || 'Pinned CLI/provider/model/pool do not match the registered session')
  add('model_fallback_policy', input.modelFallbackPolicy?.state === 'strict', input.modelFallbackPolicy?.detail || 'Model fallback policy is unverified')
  add('authentication', input.auth?.state === 'authenticated', input.auth?.detail || 'Authentication unverified')
  add('provider_model_health', input.provider?.state === 'healthy', input.provider?.detail || 'Provider/model health unverified')
  add('quota_freshness', input.quota?.state === 'healthy', input.quota?.detail || 'Quota observation missing or stale')
  add('operator_authority', input.authority?.state === 'valid', input.authority?.detail || 'Operator authority unverified')
  add('workspace_identity', input.workspace?.state === 'valid', input.workspace?.detail || 'Workspace identity unverified')
  add('kill_switch', input.killSwitchArmed !== true, input.killSwitchArmed ? 'STOP_SWARM is present' : 'STOP_SWARM is clear')
  const blockedCount = checks.filter(c => c.state === 'BLOCKED').length
  return { schema: READINESS_SCHEMA, evaluatedAt: new Date(input.nowMs ?? Date.now()).toISOString(), verdict: blockedCount ? 'BLOCKED' : 'PASS', dispatchEligible: blockedCount === 0, blockedCount, checks }
}

function readOpenCodeFallbackPolicy() {
  // The dispatcher always supplies one explicit --model with --standalone and never
  // rotates an OpenCode task to a different model. Keep this policy independent of
  // provider health/quota evidence; those remain separate mandatory readiness gates.
  return {
    state: 'strict',
    detail: 'OpenCode headless dispatch pins one explicit --model and does not perform cross-model fallback',
    models: []
  }
}

function readHermesFallbackPolicy() {
  const r = spawnSync('hermes', ['fallback', 'list'], { encoding: 'utf8', timeout: 10000 })
  const output = (r.stdout || '') + (r.stderr || '')
  if (r.status !== 0) return { state: 'unknown', detail: 'Hermes fallback configuration could not be read locally', models: [] }
  const match = output.match(/Fallback chain \((\d+) entr(?:y|ies)\):([\s\S]*?)(?:\n\s*Tried in order|\n\s*Docs:|$)/i)
  if (!match) return { state: 'unknown', detail: 'Hermes fallback configuration output was not recognized', models: [] }
  const models = [...match[2].matchAll(/^\s*\d+\.\s+(.+?)\s+\(via\s+[^)]+\)\s*$/gm)].map(m => m[1].trim())
  const declaredCount = Number(match[1])
  if (models.length !== declaredCount) return { state: 'unknown', detail: 'Hermes fallback chain could not be parsed completely', models }
  return models.length
    ? { state: 'unrestricted', detail: 'Hermes has configured fallback models; invocation may leave the task-pinned model: ' + models.join(', '), models }
    : { state: 'strict', detail: 'Hermes fallback chain is empty; invocation remains on the task-pinned model', models }
}

function nativeAuth(cli, home, provider = null) {
  if (cli === 'codex') {
    const r = spawnSync('codex', ['login', 'status'], { encoding: 'utf8', timeout: 10000 })
    const s = (r.stdout || '') + (r.stderr || '')
    return r.status === 0 && /logged in|authenticated/i.test(s) ? { state: 'authenticated', detail: 'Codex native login status confirmed' } : { state: 'unknown', detail: 'Codex native login status not confirmed' }
  }
  if (cli === 'opencode') {
    const doc = parseJson(home + '/.local/share/opencode/auth.json')
    return doc && Object.keys(doc).length ? { state: 'authenticated', detail: 'OpenCode auth store has provider entries; credential values not read' } : { state: 'unknown', detail: 'OpenCode auth store not confirmed' }
  }
  if (cli === 'hermes') {
    const authProvider = String(provider || '').toLowerCase().includes('nous') ? 'nous' : provider
    if (!authProvider) return { state: 'unknown', detail: 'Hermes auth provider is not pinned' }
    const r = spawnSync('hermes', ['auth', 'status', authProvider], { encoding: 'utf8', timeout: 10000 })
    const s = (r.stdout || '') + (r.stderr || '')
    return r.status === 0 && /logged in|authenticated/i.test(s)
      ? { state: 'authenticated', detail: 'Hermes native auth status confirms login for ' + authProvider }
      : { state: 'unknown', detail: 'Hermes native auth status did not confirm login for ' + authProvider }
  }
  return { state: 'unknown', detail: 'No CLI-native auth adapter for ' + cli }
}

export function collectSwarmReadiness({ task, rootDir = process.cwd(), env = process.env, registryPath = null, nowMs = Date.now(), maxAgeMs = DEFAULT_MAX_OBSERVATION_AGE_MS } = {}) {
  const paths = statePaths(env)
  const registrySourcePath = registryPath || paths.sessionsRegistryPath
  const registry = parseJson(registrySourcePath)
  const sessionId = task?.pinned?.sessionId || task?.sessionId || null
  const registrySessions = Array.isArray(registry?.sessions) ? registry.sessions : []
  const session = sessionId ? registrySessions.find(s => s?.sessionId === sessionId) || null : null
  const cli = task?.pinned?.cli || task?.cli || session?.cli || null
  const targetProvider = task?.pinned?.provider || session?.provider || null
  const targetModel = task?.pinned?.model || session?.model || null
  const pool = task?.pinned?.quotaPool || task?.quotaPool || session?.quotaPool || null
  const exactCandidateSessions = registrySessions.filter(candidate => {
    const expected = [['cli', cli], ['provider', targetProvider], ['model', targetModel], ['quotaPool', pool]]
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
    return expected.length === 4 && expected.every(([field, value]) => candidate?.[field] === value)
  })
  const newestCandidate = [...exactCandidateSessions].sort((a, b) => {
    const atA = time(a?.health?.observedAt || a?.lastProbeAt || a?.providerObservedAt) || 0
    const atB = time(b?.health?.observedAt || b?.lastProbeAt || b?.providerObservedAt) || 0
    return atB - atA
  })[0] || null
  const providerEvidenceSession = session || newestCandidate
  const bindingFields = [
    ['cli', task?.pinned?.cli || task?.cli, session?.cli],
    ['provider', task?.pinned?.provider, session?.provider],
    ['model', task?.pinned?.model, session?.model],
    ['quotaPool', task?.pinned?.quotaPool || task?.quotaPool, session?.quotaPool]
  ].filter(([, expected]) => expected !== undefined && expected !== null && expected !== '')
  const bindingMismatch = bindingFields.filter(([, expected, actual]) => expected !== actual)
  const sessionBinding = {
    valid: Boolean(session && bindingMismatch.length === 0),
    detail: !session ? 'No registered session to bind' : bindingMismatch.length
      ? 'Session pin mismatch: ' + bindingMismatch.map(([field]) => field).join(', ')
      : 'Pinned CLI/provider/model/quota pool match the registered session'
  }
  const cliAvailable = Boolean(cli && (cli === 'opencode' ? isCliBinaryAvailable(cli, env) : commandExists(cli)))
  const auth = cliAvailable ? nativeAuth(cli, env.HOME || process.env.HOME || '', task?.pinned?.provider || session?.provider || null) : { state: 'unknown', detail: 'CLI unavailable or unspecified' }
  const sessionMode = sessionId ? 'pinned' : 'select_or_create'
  const modelFallbackPolicy = cli === 'hermes' ? readHermesFallbackPolicy() : cli === 'opencode' ? readOpenCodeFallbackPolicy() : { state: 'unknown', detail: 'No local model-fallback policy adapter exists for ' + (cli || 'unspecified'), models: [] }
  const providerAt = time(providerEvidenceSession?.health?.observedAt || providerEvidenceSession?.lastProbeAt || providerEvidenceSession?.providerObservedAt)
  const providerAgeMs = providerAt === null ? null : nowMs - providerAt
  const providerOk = Boolean(providerEvidenceSession && !providerEvidenceSession.lastProbeError && providerEvidenceSession.health?.state === 'healthy' && providerAgeMs !== null && providerAgeMs >= 0 && providerAgeMs <= maxAgeMs)
  const providerDetail = providerOk
    ? 'Fresh healthy provider/model observation for exact target'
    : providerAt !== null && providerAgeMs !== null && providerAgeMs >= 0
      ? 'Provider/model observation stale: observedAt=' + new Date(providerAt).toISOString() + '; ageMs=' + providerAgeMs + '; maxAgeMs=' + maxAgeMs
      : 'No fresh explicit healthy provider/model observation (exact registry matches=' + exactCandidateSessions.length + ')'
  const provider = { state: providerOk ? 'healthy' : 'unknown', detail: providerDetail }
  const observations = Array.isArray(registry?.quotaObservations) ? registry.quotaObservations : []
  const quotaObs = observations.filter(o => o?.quotaPool === pool).sort((a, b) => (time(b.observedAt) || 0) - (time(a.observedAt) || 0))[0]
  const quotaAt = time(quotaObs?.observedAt)
  const quotaAgeMs = quotaAt === null ? null : nowMs - quotaAt
  const quotaPolicyRestrictive = quotaObs?.policy === 'conserve' || quotaObs?.exhausted === true
  const quotaOk = Boolean(quotaObs && quotaAgeMs !== null && quotaAgeMs >= 0 && quotaAgeMs <= maxAgeMs && !quotaPolicyRestrictive)
  const quotaDetail = quotaOk
    ? 'Fresh quota observation for ' + pool
    : !quotaObs
      ? 'Quota observation missing for ' + (pool || 'unassigned pool')
      : quotaAgeMs === null
        ? 'Quota observation has no valid observedAt timestamp for ' + (pool || 'unassigned pool')
        : quotaAgeMs < 0
          ? 'Quota observation timestamp is in the future for ' + (pool || 'unassigned pool')
          : quotaPolicyRestrictive
            ? 'Quota observation is restrictive for ' + pool + ': policy=' + (quotaObs.policy || 'unknown') + '; exhausted=' + String(quotaObs.exhausted === true)
            : 'Quota observation stale: pool=' + pool + '; observedAt=' + new Date(quotaAt).toISOString() + '; ageMs=' + quotaAgeMs + '; maxAgeMs=' + maxAgeMs
  const quota = { state: quotaOk ? 'healthy' : 'unknown', detail: quotaDetail }
  const registryAt = time(registry?.updatedAt)
  const registryAgeMs = registryAt === null ? null : nowMs - registryAt
  const evidenceFreshness = {
    maxAgeMs,
    registry: {
      source: 'session-registry',
      path: registrySourcePath,
      updatedAt: registry?.updatedAt || null,
      ageMs: registryAgeMs,
      state: registryAt === null ? 'unknown' : registryAgeMs < 0 ? 'future_timestamp' : registryAgeMs <= maxAgeMs ? 'fresh' : 'stale'
    },
    providerModel: {
      source: providerEvidenceSession ? 'session-registry-session' : null,
      candidateCount: exactCandidateSessions.length,
      sessionId: providerEvidenceSession?.sessionId || null,
      observedAt: providerAt === null ? null : new Date(providerAt).toISOString(),
      ageMs: providerAgeMs,
      state: providerOk ? 'fresh_healthy' : providerAt === null ? 'missing' : providerAgeMs < 0 ? 'future_timestamp' : providerAgeMs > maxAgeMs ? 'stale' : providerEvidenceSession?.lastProbeError ? 'last_probe_error' : 'not_explicitly_healthy'
    },
    quota: {
      source: 'session-registry-quota-observations',
      quotaPool: pool,
      observedAt: quotaAt === null ? null : new Date(quotaAt).toISOString(),
      ageMs: quotaAgeMs,
      policy: quotaObs?.policy || null,
      exhausted: quotaObs?.exhausted === true,
      state: quotaOk ? 'fresh_healthy' : !quotaObs ? 'missing' : quotaAgeMs < 0 ? 'future_timestamp' : quotaAgeMs > maxAgeMs ? 'stale' : quotaPolicyRestrictive ? 'restrictive' : 'unknown'
    }
  }
  const loaded = loadAuthorityState({ env })
  const actorId = env.SWARM_ACTOR_ID || loaded.authority?.operator?.id || null
  const verdict = loaded.ok && actorId ? evaluateAuthorization({ subjectId: actorId, actionClass: 'mutate', resource: '/orchestrator', env }) : { authorized: false, reason: loaded.reason || 'actor_missing' }
  const authority = { state: verdict.authorized ? 'valid' : 'invalid', detail: verdict.authorized ? 'Operator authority verified' : 'Operator authority denied: ' + verdict.reason }
  const git = spawnSync('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  const actualRoot = git.status === 0 ? resolve(git.stdout.trim()) : null
  const expectedRoot = resolve(rootDir)
  const workspace = { state: actualRoot === expectedRoot ? 'valid' : 'invalid', detail: actualRoot === expectedRoot ? 'Git workspace root verified' : 'Git workspace root mismatch or unavailable' }
  const report = evaluateSwarmReadiness({ nowMs, cliAvailable, sessionMode, sessionFound: Boolean(session), auth, provider, quota, authority, workspace, sessionBinding, modelFallbackPolicy, killSwitchArmed: existsSync(paths.stopSwitchPath) })
  return {
    ...report,
    taskId: task?.taskId || null,
    target: { cli, provider: targetProvider, model: targetModel, quotaPool: pool },
    sessionMode,
    modelFallbacks: modelFallbackPolicy.models || [],
    evidenceFreshness
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const rootDir = process.argv.includes('--root') ? process.argv[process.argv.indexOf('--root') + 1] : process.cwd()
  const taskId = process.argv.includes('--task') ? process.argv[process.argv.indexOf('--task') + 1] : null
  let task = null
  if (taskId) {
    const { readQueue } = await import('../apps/api/src/toolchain/dispatch/job-queue.js')
    task = readQueue(statePaths().queueActiveDir).find(t => t.taskId === taskId) || null
  }
  const report = collectSwarmReadiness({ task, rootDir })
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  if (report.verdict !== 'PASS') process.exitCode = 2
}

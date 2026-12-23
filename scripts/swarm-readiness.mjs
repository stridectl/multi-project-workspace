#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import {
  DEFAULT_MAX_OBSERVATION_AGE_MS,
  DEFAULT_POOL_USAGE_MAX_AGE_MS,
  POOL_USAGE_POLICY_VERSION,
  evaluateProviderObservation,
  time,
} from './swarm-readiness-core.mjs'

export {
  DEFAULT_MAX_OBSERVATION_AGE_MS,
  DEFAULT_POOL_USAGE_MAX_AGE_MS,
  POOL_USAGE_POLICY_VERSION,
} from './swarm-readiness-core.mjs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statePaths } from './swarm-state-paths.mjs'
import { createLeaseStore, resolveDispatchStateDir } from '../apps/api/src/toolchain/dispatch/lease-store.js'
import { isCliBinaryAvailable } from '../apps/api/src/toolchain/dispatch/cli-commands.js'
import { loadAuthorityState, evaluateAuthorization } from '../apps/api/src/toolchain/dispatch/auth-authority.js'

import {
  READINESS_SCHEMA,
  canBootstrapProviderHealth,
  classifyReadinessDeferral,
  evaluateSwarmReadiness as coreEvaluateSwarmReadiness,
  normalizeModelIdentity,
  parseAgyUsage as coreParseAgyUsage
} from '../apps/api/src/toolchain/dispatch/readiness-core.js'

export { READINESS_SCHEMA, canBootstrapProviderHealth, classifyReadinessDeferral, normalizeModelIdentity }

export function parseAgyUsage(text, pool, observedAt = new Date().toISOString()) {
  return coreParseAgyUsage(text, pool, observedAt)
}

export function evaluateSwarmReadiness(input = {}) {
  return coreEvaluateSwarmReadiness(input, input.nowMs ?? Date.now())
}

const parseJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const commandExists = name => spawnSync('which', [name], { encoding: 'utf8' }).status === 0

/**
 * Normalize session-registry model display labels (e.g. "Gemini 4 Neon (Low)")
 * to canonical lowercase hyphenated slugs (e.g. "gemini-4-neon-low").
 * Preserves provider prefixes separated by `/`.
 */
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

function readAgyFallbackPolicy() {
  return { state: 'strict', detail: 'AGY dispatch pins the selected model and does not switch model pools', models: [] }
}

function nativeAuth(cli, home, provider = null, pool = null) {
  if (cli === 'codex') {
    const r = spawnSync('codex', ['login', 'status'], { encoding: 'utf8', timeout: 10000 })
    const s = (r.stdout || '') + (r.stderr || '')
    return r.status === 0 && /logged in|authenticated/i.test(s) ? { state: 'authenticated', detail: 'Codex native login status confirmed' } : { state: 'unknown', detail: 'Codex native login status not confirmed' }
  }
  if (cli === 'opencode') {
    const doc = parseJson(home + '/.local/share/opencode/auth.json')
    if (doc && Object.keys(doc).length) return { state: 'authenticated', detail: 'OpenCode auth store has provider entries; credential values not read' }
    const r = spawnSync('opencode', ['auth', 'list'], { encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: home } })
    const s = (r.stdout || '') + (r.stderr || '')
    return r.status === 0 && /\b(stored|environment)\b/i.test(s)
      ? { state: 'authenticated', detail: 'OpenCode native auth list confirmed stored/environment credentials' }
      : { state: 'unknown', detail: 'OpenCode auth store not confirmed' }
  }
  if (cli === 'hermes') {
    const loweredProvider = String(provider || '').toLowerCase()
    const authProvider = (loweredProvider === 'nous' || loweredProvider === 'nous-hermes') ? 'nous' : provider
    if (!authProvider) return { state: 'unknown', detail: 'Hermes auth provider is not pinned' }
    const r = spawnSync('hermes', ['auth', 'status', authProvider], { encoding: 'utf8', timeout: 10000 })
    const s = (r.stdout || '') + (r.stderr || '')
    return r.status === 0 && /logged in|authenticated/i.test(s)
      ? { state: 'authenticated', detail: 'Hermes native auth status confirms login for ' + authProvider }
      : { state: 'unknown', detail: 'Hermes native auth status did not confirm login for ' + authProvider }
  }
  if (cli === 'agy') {
    const r = spawnSync('agy', ['usage'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: home } })
    const output = (r.stdout || '') + '\n' + (r.stderr || '')
    const liveQuota = r.status === 0 ? parseAgyUsage(output, pool) : null
    return liveQuota
      ? { state: 'authenticated', detail: 'AGY usage confirms account access and live quota windows for ' + pool, liveQuota }
      : { state: 'unknown', detail: 'AGY usage did not confirm authentication and both quota windows for ' + (pool || 'the selected pool') }
  }
  return { state: 'unknown', detail: 'No CLI-native auth adapter for ' + cli }
}

export function collectSwarmReadiness({ task, rootDir = process.cwd(), env = process.env, registryPath = null, stateDir = null, leaseStoreObservations = null, allowProviderBootstrap = false, nowMs = Date.now(), maxAgeMs = DEFAULT_MAX_OBSERVATION_AGE_MS, poolUsageMaxAgeMs = DEFAULT_POOL_USAGE_MAX_AGE_MS, maxFutureSkewMs = 0 } = {}) {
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
    return expected.length === 4 && expected.every(([field, value]) => field === 'model'
      ? normalizeModelIdentity(candidate?.[field]) === normalizeModelIdentity(value)
      : candidate?.[field] === value)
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
  const bindingMismatch = bindingFields.filter(([field, expected, actual]) => field === 'model'
    ? normalizeModelIdentity(expected) !== normalizeModelIdentity(actual)
    : expected !== actual)
  const sessionBinding = {
    valid: Boolean(session && bindingMismatch.length === 0),
    detail: !session ? 'No registered session to bind' : bindingMismatch.length
      ? 'Session pin mismatch: ' + bindingMismatch.map(([field]) => field).join(', ')
      : 'Pinned CLI/provider/model/quota pool match the registered session'
  }
  const cliAvailable = Boolean(cli && (cli === 'opencode' ? isCliBinaryAvailable(cli, env) : commandExists(cli)))
  const auth = cliAvailable ? nativeAuth(cli, env.HOME || process.env.HOME || '', task?.pinned?.provider || session?.provider || null, pool) : { state: 'unknown', detail: 'CLI unavailable or unspecified' }
  const sessionMode = sessionId ? 'pinned' : 'select_or_create'
  const modelFallbackPolicy = cli === 'hermes' ? readHermesFallbackPolicy() : cli === 'opencode' ? readOpenCodeFallbackPolicy() : cli === 'agy' ? readAgyFallbackPolicy() : { state: 'unknown', detail: 'No local model-fallback policy adapter exists for ' + (cli || 'unspecified'), models: [] }
  const observationStateDir = stateDir || env.DISPATCH_STATE_DIR || null
  const canonicalLeaseObservations = Array.isArray(leaseStoreObservations)
    ? leaseStoreObservations
    : observationStateDir
      ? createLeaseStore({ stateDir: observationStateDir, now: () => nowMs }).readObservations()
      : []
  const sessionHealthObservations = exactCandidateSessions.map(candidate => {
    const health = candidate?.health || {}
    const probe = health.probe && typeof health.probe === 'object' ? health.probe : {}
    return {
      sessionId: candidate?.sessionId || null,
      scope: health.scope || probe.scope || null,
      target: health.target || probe.target || null,
      probeScope: health.probeScope || probe.scope || null,
      pool: health.pool || probe.pool || null,
      observedAt: health.observedAt || candidate?.lastProbeAt || candidate?.providerObservedAt || null,
      kind: candidate?.lastProbeError ? 'unhealthy' : (health.kind || (health.state === 'healthy' ? 'ok' : health.state || 'unhealthy'))
    }
  }).filter(observation => time(observation.observedAt) !== null)
  const modelHealth = evaluateProviderObservation({
    scope: 'model', target: targetModel, leaseStoreObservations: canonicalLeaseObservations,
    sessionObservations: sessionHealthObservations, registrySessions, targetProvider, targetModel, cli, pool, sessionId,
    nowMs, maxAgeMs, maxFutureSkewMs
  })
  const providerHealth = evaluateProviderObservation({
    scope: 'provider', target: targetProvider, leaseStoreObservations: canonicalLeaseObservations,
    sessionObservations: sessionHealthObservations, registrySessions, targetProvider, targetModel, cli, pool, sessionId,
    nowMs, maxAgeMs, maxFutureSkewMs
  })
  const providerOk = modelHealth.state === 'fresh_healthy' && providerHealth.state === 'fresh_healthy'
  const providerDetail = providerOk
    ? 'Fresh healthy lease-store/session-registry observations for exact model and provider targets'
    : `Model: ${modelHealth.detail}; provider: ${providerHealth.detail}`
  let provider = { state: providerOk ? 'healthy' : 'unknown', detail: providerDetail }
  const latestProviderEvidence = [modelHealth, providerHealth]
    .filter(evidence => evidence.observedAt)
    .sort((a, b) => (time(b.observedAt) || 0) - (time(a.observedAt) || 0))[0] || null
  const providerModelState = [modelHealth, providerHealth].find(evidence => evidence.state !== 'fresh_healthy')?.state || 'fresh_healthy'
  const observations = Array.isArray(registry?.quotaObservations) ? registry.quotaObservations : []
  const quotaObs = observations.filter(o => o?.quotaPool === pool).sort((a, b) => (time(b.observedAt) || 0) - (time(a.observedAt) || 0))[0]
  const quotaAt = time(quotaObs?.observedAt)
  const quotaAgeMs = quotaAt === null ? null : nowMs - quotaAt
  const quotaPolicyRestrictive = quotaObs?.policy === 'conserve' || quotaObs?.exhausted === true
  const quotaOk = Boolean(quotaObs && quotaAgeMs !== null && quotaAgeMs >= 0 && quotaAgeMs <= poolUsageMaxAgeMs && !quotaPolicyRestrictive)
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
            : 'Quota observation stale: pool=' + pool + '; observedAt=' + new Date(quotaAt).toISOString() + '; ageMs=' + quotaAgeMs + '; maxAgeMs=' + poolUsageMaxAgeMs + '; poolUsagePolicy=' + POOL_USAGE_POLICY_VERSION
  const liveAgyQuota = cli === 'agy' ? auth.liveQuota : null
  const quota = liveAgyQuota
    ? {
        state: liveAgyQuota.healthy ? 'healthy' : 'exhausted',
        detail: `Live AGY quota: weekly=${liveAgyQuota.weeklyRemainingPct}% five_hour=${liveAgyQuota.fiveHourRemainingPct}%`,
        observedAt: liveAgyQuota.observedAt,
        source: 'agy-usage'
      }
    : { state: quotaOk ? 'healthy' : 'unknown', detail: quotaDetail }
  if (canBootstrapProviderHealth({
    allowed: allowProviderBootstrap,
    cli,
    sessionMode,
    auth,
    quota,
    modelState: modelHealth.state,
    providerState: providerHealth.state
  })) {
    provider = { state: 'bootstrap', detail: 'No prior exact health samples; this bounded AGY plan establishes the selected model and provider health' }
  }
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
      source: [...new Set([modelHealth.source, providerHealth.source].filter(Boolean))].join('+') || null,
      candidateCount: sessionHealthObservations.length + canonicalLeaseObservations.filter(observation =>
        (observation?.scope === 'model' && String(observation?.target ?? '') === String(targetModel ?? '')) ||
        (observation?.scope === 'provider' && String(observation?.target ?? '') === String(targetProvider ?? ''))
      ).length,
      sessionId: providerEvidenceSession?.sessionId || null,
      observedAt: latestProviderEvidence?.observedAt || null,
      ageMs: latestProviderEvidence?.ageMs ?? null,
      state: providerModelState,
      model: modelHealth,
      provider: providerHealth,
      maxFutureSkewMs
    },
    quota: {
      source: 'session-registry-quota-observations',
      quotaPool: pool,
      observedAt: quotaAt === null ? null : new Date(quotaAt).toISOString(),
      ageMs: quotaAgeMs,
      policy: quotaObs?.policy || null,
      exhausted: quotaObs?.exhausted === true,
      maxAgeMs: poolUsageMaxAgeMs,
      poolUsagePolicy: POOL_USAGE_POLICY_VERSION,
      state: quotaOk ? 'fresh_healthy' : !quotaObs ? 'missing' : quotaAgeMs < 0 ? 'future_timestamp' : quotaAgeMs > poolUsageMaxAgeMs ? 'stale' : quotaPolicyRestrictive ? 'restrictive' : 'unknown'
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
  const report = evaluateSwarmReadiness({ nowMs, cliAvailable, sessionMode, sessionFound: Boolean(session), auth, provider, quota, allowProviderBootstrap, authority, workspace, sessionBinding, modelFallbackPolicy, killSwitchArmed: existsSync(paths.stopSwitchPath) })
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
  const report = collectSwarmReadiness({ task, rootDir, stateDir: resolveDispatchStateDir({ env: process.env }) })
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  if (report.verdict !== 'PASS') process.exitCode = 2
}

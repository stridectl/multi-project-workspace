/**
 * SWARM-OPENCODE-OBS-REFRESHER-001: Bounded OpenCode Observation Refresher.
 *
 * Prevents unattended overnight dispatches from failing closed after >6h idle
 * (`maxAgeMs = 21600000`) by running a bounded read-only probe
 * (`opencode run --standalone --agent plan --model <pinned> "Reply OK"`) only
 * when an opencode pool's observation age approaches or exceeds `maxAgeMs`
 * (default threshold: 5h idle), STOP_SWARM is clear, and 5h pool quota allows.
 *
 * On probe success, atomically updates all three readiness surfaces:
 * 1. lease-store `obs/` (`scope: 'model'` and `scope: 'provider'`, `kind: 'ok'`)
 * 2. session-registry matching sessions (`lastProbeAt`, `lastProbeError: null`, `health.observedAt`)
 * 3. session-registry `quotaObservations[].observedAt`
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createLeaseStore, resolveDispatchStateDir } from './lease-store.js'
import { protectedWriteFile } from './mutation-guard.js'
import { checkPoolFiveHourAdmission } from './overnight-supervisor.js'

export const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000 // 21600000 ms (6h)
export const DEFAULT_REFRESH_THRESHOLD_MS = 5 * 60 * 60 * 1000 // 18000000 ms (5h)
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000
export const DEFAULT_PROBE_PROMPT = 'Reply OK'
export const REFRESHER_SOURCE = 'opencode-obs-refresher'

const parseTimeMs = (value) => {
  const n = Date.parse(value || '')
  return Number.isFinite(n) ? n : null
}

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

function isKillSwitchArmed({ stateDir, stateRoot } = {}) {
  const dirs = [stateDir, stateRoot].filter(isNonEmptyString)
  return dirs.some((dir) => existsSync(join(dir, 'STOP_SWARM')))
}

function newestObservationAgeMs(observations, predicate, nowMs) {
  let latestMs = null
  for (const obs of observations) {
    if (!predicate(obs)) continue
    const at = parseTimeMs(obs?.observedAt)
    if (at !== null && (latestMs === null || at > latestMs)) latestMs = at
  }
  return latestMs === null ? null : Math.max(0, nowMs - latestMs)
}

/**
 * Inspects the session registry and lease-store observations to find OpenCode
 * pool/provider/model targets whose observation age has reached or exceeded
 * `refreshThresholdMs` (default 5h, approaching `maxAgeMs = 6h`).
 */
export function findStaleOpenCodePools({
  registry,
  leaseObservations = [],
  nowMs = Date.now(),
  refreshThresholdMs = DEFAULT_REFRESH_THRESHOLD_MS
} = {}) {
  const sessions = Array.isArray(registry?.sessions) ? registry.sessions : []
  const quotaObservations = Array.isArray(registry?.quotaObservations) ? registry.quotaObservations : []
  const targetsByKey = new Map()

  for (const session of sessions) {
    if (session?.cli !== 'opencode') continue
    if (!isNonEmptyString(session?.provider) || !isNonEmptyString(session?.model) || !isNonEmptyString(session?.quotaPool)) {
      continue
    }
    const key = `${session.quotaPool}|${session.provider}|${session.model}`
    if (!targetsByKey.has(key)) {
      targetsByKey.set(key, {
        cli: 'opencode',
        provider: session.provider.trim(),
        model: session.model.trim(),
        quotaPool: session.quotaPool.trim(),
        sessions: []
      })
    }
    targetsByKey.get(key).sessions.push(session)
  }

  const staleTargets = []
  for (const target of targetsByKey.values()) {
    const quotaObs = quotaObservations
      .filter((o) => o?.quotaPool === target.quotaPool)
      .sort((a, b) => (parseTimeMs(b?.observedAt) || 0) - (parseTimeMs(a?.observedAt) || 0))[0] || null

    // Respect restrictive or exhausted quota policies — never probe them.
    if (quotaObs && (quotaObs.exhausted === true || quotaObs.policy === 'conserve')) {
      continue
    }

    const modelAgeMs = newestObservationAgeMs(
      leaseObservations,
      (o) => o?.scope === 'model' && String(o?.target ?? '') === target.model && o?.kind === 'ok',
      nowMs
    )
    const providerAgeMs = newestObservationAgeMs(
      leaseObservations,
      (o) => o?.scope === 'provider' && String(o?.target ?? '') === target.provider && o?.kind === 'ok',
      nowMs
    )
    const sessionAgeMs = newestObservationAgeMs(
      target.sessions.map((s) => ({ observedAt: s?.health?.observedAt || s?.lastProbeAt || s?.providerObservedAt || null })),
      () => true,
      nowMs
    )
    const quotaAt = parseTimeMs(quotaObs?.observedAt)
    const quotaAgeMs = quotaAt === null ? null : Math.max(0, nowMs - quotaAt)

    const staleSurfaces = []
    if (modelAgeMs === null || modelAgeMs >= refreshThresholdMs) staleSurfaces.push('lease_model_obs')
    if (providerAgeMs === null || providerAgeMs >= refreshThresholdMs) staleSurfaces.push('lease_provider_obs')
    if (sessionAgeMs === null || sessionAgeMs >= refreshThresholdMs) staleSurfaces.push('session_health')
    if (quotaAgeMs === null || quotaAgeMs >= refreshThresholdMs) staleSurfaces.push('quota_obs')

    if (staleSurfaces.length > 0) {
      staleTargets.push({
        cli: target.cli,
        provider: target.provider,
        model: target.model,
        quotaPool: target.quotaPool,
        sessionCount: target.sessions.length,
        agesMs: {
          model: modelAgeMs,
          provider: providerAgeMs,
          session: sessionAgeMs,
          quota: quotaAgeMs
        },
        staleSurfaces
      })
    }
  }

  return staleTargets
}

/**
 * Executes a single bounded read-only OpenCode probe.
 */
export function runOpenCodeProbe({
  model,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  prompt = DEFAULT_PROBE_PROMPT,
  spawnFn = spawnSync,
  env = process.env
} = {}) {
  const args = ['run', '--standalone', '--agent', 'plan', '--model', String(model), prompt]
  const res = spawnFn('opencode', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    env
  })
  const ok = res?.status === 0 && !res?.error
  return {
    ok,
    status: res?.status ?? null,
    stdout: typeof res?.stdout === 'string' ? res.stdout : '',
    stderr: typeof res?.stderr === 'string' ? res.stderr : '',
    error: res?.error ? String(res.error.message || res.error) : null
  }
}

/**
 * Checks all OpenCode pools in `registryPath` and refreshes any pool whose
 * observations are approaching or past `maxAgeMs` (default threshold: 5h).
 */
export function refreshOpenCodeObservations({
  stateDir,
  stateRoot = null,
  registryPath,
  quotaLedgerDir,
  dispatchStateDir = null,
  execute = false,
  now = () => Date.now(),
  refreshThresholdMs = DEFAULT_REFRESH_THRESHOLD_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  spawnFn = spawnSync,
  checkQuotaAdmission = checkPoolFiveHourAdmission,
  env = process.env
} = {}) {
  if (isKillSwitchArmed({ stateDir, stateRoot })) {
    return {
      ok: true,
      skipped: true,
      reason: 'kill_switch_armed',
      refreshThresholdMs,
      maxAgeMs,
      refreshed: [],
      skippedPools: []
    }
  }

  if (!isNonEmptyString(registryPath) || !existsSync(registryPath)) {
    return {
      ok: true,
      skipped: true,
      reason: 'registry_missing',
      refreshThresholdMs,
      maxAgeMs,
      refreshed: [],
      skippedPools: []
    }
  }

  let registry
  try {
    registry = JSON.parse(readFileSync(registryPath, 'utf8'))
  } catch {
    return {
      ok: false,
      skipped: true,
      reason: 'registry_unparseable',
      refreshThresholdMs,
      maxAgeMs,
      refreshed: [],
      skippedPools: []
    }
  }

  const effectiveDispatchDir = dispatchStateDir || resolveDispatchStateDir({ env })
  const leaseStore = createLeaseStore({ stateDir: effectiveDispatchDir, now })
  const leaseObservations = leaseStore.readObservations()
  const nowMs = now()
  const staleTargets = findStaleOpenCodePools({
    registry,
    leaseObservations,
    nowMs,
    refreshThresholdMs
  })

  if (staleTargets.length === 0) {
    return {
      ok: true,
      skipped: false,
      reason: 'all_fresh',
      refreshThresholdMs,
      maxAgeMs,
      refreshed: [],
      skippedPools: []
    }
  }

  const refreshed = []
  const skippedPools = []
  let registryDirty = false

  for (const target of staleTargets) {
    const admission = quotaLedgerDir
      ? checkQuotaAdmission(quotaLedgerDir, target.quotaPool)
      : { admitted: true }
    if (!admission?.admitted) {
      skippedPools.push({
        quotaPool: target.quotaPool,
        provider: target.provider,
        model: target.model,
        status: 'deferred_5h_cap',
        reason: admission?.reason || 'five_hour_cap_reached'
      })
      continue
    }

    if (!execute) {
      refreshed.push({
        quotaPool: target.quotaPool,
        provider: target.provider,
        model: target.model,
        staleSurfaces: target.staleSurfaces,
        status: 'dry_run_would_refresh'
      })
      continue
    }

    const probe = runOpenCodeProbe({
      model: target.model,
      timeoutMs: probeTimeoutMs,
      spawnFn,
      env
    })

    if (!probe.ok) {
      skippedPools.push({
        quotaPool: target.quotaPool,
        provider: target.provider,
        model: target.model,
        status: 'probe_failed',
        exitCode: probe.status,
        reason: probe.error || `exit_${probe.status}`
      })
      continue
    }

    const observedAt = new Date(now()).toISOString()

    // 1. Update lease-store obs/ for both model and provider scopes.
    leaseStore.recordObservation({
      scope: 'model',
      target: target.model,
      kind: 'ok',
      probe: { scope: 'model', target: target.model, pool: target.quotaPool }
    })
    leaseStore.recordObservation({
      scope: 'provider',
      target: target.provider,
      kind: 'ok',
      probe: { scope: 'provider', target: target.provider, pool: target.quotaPool }
    })

    // 2. Update matching session-registry session health & lastProbeAt.
    if (Array.isArray(registry.sessions)) {
      for (const session of registry.sessions) {
        if (
          session?.cli === 'opencode' &&
          session?.provider === target.provider &&
          session?.model === target.model &&
          session?.quotaPool === target.quotaPool
        ) {
          session.lastProbeAt = observedAt
          session.lastProbeError = null
          session.health = {
            ...(session.health && typeof session.health === 'object' ? session.health : {}),
            state: 'healthy',
            kind: 'ok',
            observedAt,
            scope: 'model',
            target: target.model,
            probeScope: 'model',
            pool: target.quotaPool
          }
        }
      }
    }

    // 3. Update session-registry quotaObservations[].observedAt.
    if (!Array.isArray(registry.quotaObservations)) {
      registry.quotaObservations = []
    }
    const existingQuota = registry.quotaObservations.find((o) => o?.quotaPool === target.quotaPool)
    if (existingQuota) {
      existingQuota.observedAt = observedAt
      existingQuota.stale = false
      existingQuota.health = 'healthy'
      existingQuota.source = REFRESHER_SOURCE
    } else {
      registry.quotaObservations.push({
        quotaPool: target.quotaPool,
        observedAt,
        source: REFRESHER_SOURCE,
        weeklyRemainingPct: null,
        fiveHourRemainingPct: null,
        policy: 'independent-free',
        health: 'healthy',
        stale: false
      })
    }

    registry.updatedAt = observedAt
    registryDirty = true

    refreshed.push({
      quotaPool: target.quotaPool,
      provider: target.provider,
      model: target.model,
      staleSurfaces: target.staleSurfaces,
      status: 'refreshed',
      observedAt
    })
  }

  if (registryDirty) {
    protectedWriteFile(registryPath, JSON.stringify(registry, null, 1) + '\n')
  }

  return {
    ok: true,
    skipped: false,
    reason: refreshed.length > 0 ? 'refreshed' : 'no_pools_refreshed',
    refreshThresholdMs,
    maxAgeMs,
    refreshed,
    skippedPools
  }
}

/**
 * SP-010 Overnight Watchdog & Supervisor for safe unattended swarm runs.
 *
 * Provides:
 * - Persistent 5-hour rolling pool-call ledger (JSONL) for usage diagnostics only.
 *   survives restarts for diagnostics only; provider reset/cooldown observations control availability.
 * - Graceful kill-switch sentinel (`STOP_SWARM` file in stateDir).
 * - Wall-clock budget (`maxDurationMs`), `maxTicks`, and consecutive-failure
 *   circuit breaker (`maxConsecutiveFailures`).
 * - Atomic overnight summary report writer.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { evaluateFiveHourCap } from './burn-rate-pacer.js'
import { projectTranslationForRole } from './cir-registry.js'
import { statePaths, resolveStateRootForPath } from '../../../../../scripts/swarm-state-paths.mjs'
import {
  appendCanonicalOnlyDurable,
  resolveVerifiedCanonicalContext
} from '../../../../../scripts/swarm-state-dual-resolver.mjs'
import { appendLifecycleTransition } from './lifecycle-audit.js'
import { protectedWriteFile } from './mutation-guard.js'
import { pinnedQuotaPoolOf } from './task-prioritizer.js'

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000

export const TICK_FAILURE_STATUSES = new Set([
  'failed', 'parked', 'deferred_5h_cap', 'deferred_resource_gate', 'discovery_failed'
])

/** Narrower set that fails the overnight run report: deferred_* ticks are
 *  lesson-worthy but do not fail the run (dry-run exits stay clean). */
export const RUN_FAILED_TICK_STATUSES = new Set(['failed', 'parked', 'discovery_failed'])

/** Return true when a child queue-run exit represents a structured pool-level deferral
 *  (missing/stale pool evidence) that should rotate to another pool instead of counting
 *  toward the consecutive-failure circuit breaker. */
export function isPoolDeferredTick(childJson, exitCode) {
  return exitCode === 6
    || childJson?.tick === 'pool_deferred'
    || childJson?.status === 'pool_deferred'
    || childJson?.reason === 'pool_deferred'
}

/** Readiness check ids that are scoped to a single quota pool/CLI and can be
 *  excluded for this tick without failing the whole run. Task/session/workspace
 *  and global kill-switch/authority checks deliberately stay hard failures. */
export const READINESS_POOL_BLOCK_IDS = new Set([
  'cli_runtime',
  'model_fallback_policy',
  'authentication',
  'provider_model_health',
  'quota_freshness'
])

/** Classify a `readiness_blocked` child result as a pool-level exclusion. */
export function classifyReadinessPoolBlock(childJson) {
  if (!childJson || childJson.tick !== 'readiness_blocked' || childJson.reason !== 'readiness_gate_blocked') {
    return { poolBlocked: false, causes: [], hardChecks: [], pool: null }
  }
  const checks = Array.isArray(childJson.readiness?.checks) ? childJson.readiness.checks : []
  const blocked = checks.filter((check) => check && check.state === 'BLOCKED')
  if (blocked.length === 0) {
    return { poolBlocked: false, causes: [], hardChecks: [], pool: childJson.pool || childJson.readiness?.target?.quotaPool || null }
  }
  const causes = blocked.map((check) => check.id).filter((id) => READINESS_POOL_BLOCK_IDS.has(id))
  const hardChecks = blocked.filter((check) => !READINESS_POOL_BLOCK_IDS.has(check.id)).map((check) => check.id)
  return {
    poolBlocked: causes.length > 0 && hardChecks.length === 0,
    causes,
    hardChecks,
    pool: childJson.pool || childJson.readiness?.target?.quotaPool || null
  }
}
const SELF_IMPROVEMENT_FAILURE_STATUSES = TICK_FAILURE_STATUSES

/** Append idempotent, evidence-bearing lessons for unattended run failures. */
export function captureSelfImprovementLessons({ ticks = [], registryPath, apply = false, now = new Date() } = {}) {
  if (!apply) return { lessonsRecorded: [], errors: [] }
  if (!registryPath) return { lessonsRecorded: [], errors: ['lesson_registry_path_required'] }
  const failures = ticks.filter((tick) => tick && SELF_IMPROVEMENT_FAILURE_STATUSES.has(tick.status))
  if (!failures.length) return { lessonsRecorded: [], errors: [] }
  try {
    const registry = existsSync(registryPath)
      ? JSON.parse(readFileSync(registryPath, 'utf8'))
      : { lessons: {} }
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
      throw new Error('lesson_registry_root_invalid')
    }
    if (!registry.lessons || typeof registry.lessons !== 'object' || Array.isArray(registry.lessons)) {
      registry.lessons = {}
    }
    const lessonsRecorded = []
    for (const tick of failures) {
      const reason = String(tick.reason || tick.error || '').trim().slice(0, 1000)
      const evidence = {
        tick: tick.tick ?? null,
        taskId: tick.taskId || null,
        status: tick.status,
        pool: tick.pool || null,
        exitCode: tick.exitCode ?? null,
        reason: reason || null
      }
      const dedupeEvidence = { ...evidence }
      delete dedupeEvidence.tick
      const digest = createHash('sha256').update(JSON.stringify(dedupeEvidence)).digest('hex').slice(0, 16)
      const id = `LES-SELF-IMPROVE-${digest}`
      if (Object.prototype.hasOwnProperty.call(registry.lessons, id)) continue
      registry.lessons[id] = {
        id,
        category: 'overnight-failure',
        rule: `Investigate unattended ${evidence.status} before retry; preserve this failure evidence and correct the failing gate or child command.`,
        evidence,
        updatedAt: now.toISOString()
      }
      lessonsRecorded.push(id)
    }
    if (lessonsRecorded.length) protectedWriteFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`)
    return { lessonsRecorded, errors: [] }
  } catch (error) {
    return { lessonsRecorded: [], errors: [String(error?.message || error).slice(0, 1000)] }
  }
}

function statePathContext(stateDir) {
  const configured = statePaths(process.env)
  const root = resolveStateRootForPath(stateDir, process.env)
  const provided = resolve(String(stateDir || configured.root))
  const paths = statePaths({ ...process.env, SWARM_STATE_DIR: root })
  const configuredPaths = [
    configured.root, configured.overnightDir, configured.quotaLedgerDir,
    configured.relayDir, configured.orchestratorLockDir,
    paths.overnightDir, paths.quotaLedgerDir
  ]
  return { root, provided, paths, configured: configuredPaths.includes(provided) }
}

export function ledgerPath(stateDir) {
  const context = statePathContext(stateDir)
  // Fail closed: never write to the legacy overnight/pool-calls-5h.jsonl path,
  // which is a frozen baseline protected by verifyCanonicalLegacyState.
  // If stateDir resolves to the overnight directory, redirect to the canonical
  // poolCallsPath (ledger/overnight in canonical layout, overnight in legacy).
  if (context.provided !== context.paths.root && context.provided.endsWith('overnight')) {
    return context.paths.poolCallsPath
  }
  if (context.configured && context.provided === context.paths.root) return context.paths.poolCallsPath
  return join(String(stateDir), 'pool-calls-5h.jsonl')
}

export function killSwitchPath(stateDir) {
  const context = statePathContext(stateDir)
  if (context.configured) return context.paths.stopSwitchPath
  return join(String(stateDir), 'STOP_SWARM')
}

export function ledgerLockPath(stateDir) {
  const context = statePathContext(stateDir)
  const dir = context.configured && context.provided === context.paths.root
    ? context.paths.quotaLedgerDir
    : String(stateDir)
  return join(dir, 'quota-ledger.lock.json')
}

/** Audit a rejected pool-call write so the health rollup can count it (no invented zeros). */
function auditRejectedPoolCall(stateDir, reason, lock, lease) {
  const context = statePathContext(stateDir)
  appendLifecycleTransition(context.root, {
    event: 'pool_call_rejected',
    reason,
    holder: lock?.runId ?? null,
    generation: lock?.generation ?? null,
    expectedGeneration: lease?.generation ?? null
  })
}

/**
 * Append one pool call to the rolling 5h ledger.
 *
 * Generation fence (#216): when a quota-ledger lease exists on disk, the caller must hold
 * the CURRENT generation. A stale writer is refused with stale_lease_generation.
 */
export function recordPoolCall(stateDir, {
  quotaPool,
  taskId = null,
  status = 'ok',
  nowMs = Date.now(),
  lease = null,
  unleasedOperator = false,
  ...telemetry
}) {
  const context = statePathContext(stateDir)
  const logPath = ledgerPath(stateDir)
  const lockPath = ledgerLockPath(stateDir)
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  let lock = null
  if (existsSync(lockPath)) {
    try {
      lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    } catch {
      auditRejectedPoolCall(stateDir, 'corrupt_quota_ledger_lock', null, lease)
      throw new Error('corrupt_quota_ledger_lock:quota-ledger')
    }
    if (!lock || typeof lock !== 'object' || String(lock.schema || '') !== 'orchestrator-lock/v1') {
      auditRejectedPoolCall(stateDir, 'corrupt_quota_ledger_lock', null, lease)
      throw new Error('corrupt_quota_ledger_lock:quota-ledger')
    }
  }

  if (lock) {
    if (!lease) {
      const err = new Error(`orchestrator_lock_held:${lock.runId}`)
      auditRejectedPoolCall(stateDir, 'orchestrator_lock_held', lock, null)
      throw err
    }
    if (String(lease.runId) !== String(lock.runId)) {
      auditRejectedPoolCall(stateDir, 'orchestrator_lock_held', lock, lease)
      throw new Error(`orchestrator_lock_held:${lock.runId}`)
    }
    if (Number(lease.generation) !== Number(lock.generation)) {
      auditRejectedPoolCall(stateDir, 'stale_lease_generation', lock, lease)
      throw new Error(`stale_lease_generation:${lock.generation}:${Number(lease.generation)}`)
    }
  } else if (lease) {
    auditRejectedPoolCall(stateDir, 'lease_lost', null, lease)
    throw new Error('lease_lost:quota-ledger')
  }

  const entry = {
    quotaPool: String(quotaPool || 'unknown'),
    taskId,
    status,
    atMs: nowMs,
    at: new Date(nowMs).toISOString(),
    leaseRunId: lease?.runId ?? null,
    leaseGeneration: lease?.generation ?? null,
    unleasedOperator: Boolean(unleasedOperator),
    ...telemetry
  }
  if (context.paths.layout === 'canonical' && context.configured) {
    const verified = resolveVerifiedCanonicalContext({ stateRoot: context.root })
    appendCanonicalOnlyDurable({
      stateRoot: context.root,
      witnessRoot: verified.witnessRoot,
      verifiedManifest: verified.verifiedManifest,
      canonicalRel: 'ledger/overnight/pool-calls-5h.jsonl',
      record: entry
    })
  } else {
    appendFileSync(logPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
  }
  return entry
}

export function countPoolCallsInWindow(stateDir, quotaPool, { nowMs = Date.now(), windowMs = FIVE_HOURS_MS } = {}) {
  const file = ledgerPath(stateDir)
  if (!existsSync(file)) return 0
  const cutoff = nowMs - windowMs
  let count = 0
  for (const line of readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean)) {
    try {
      const rec = JSON.parse(line)
      if (rec.quotaPool === quotaPool && Number(rec.atMs) >= cutoff && Number(rec.atMs) <= nowMs) {
        count++
      }
    } catch {}
  }
  return count
}

export function checkPoolFiveHourAdmission(stateDir, quotaPool, { nowMs = Date.now(), caps } = {}) {
  const callsInWindow = countPoolCallsInWindow(stateDir, quotaPool, { nowMs })
  return evaluateFiveHourCap({ quotaPool, callsInWindow, ...(caps ? { caps } : {}) })
}

export function evaluateOvernightGuard({
  stateDir,
  startedAtMs,
  nowMs = Date.now(),
  ticksCompleted = 0,
  maxTicks = 50,
  maxDurationMs = 8 * 60 * 60 * 1000,
  consecutiveFailures = 0,
  maxConsecutiveFailures = 3
}) {
  if (stateDir && existsSync(killSwitchPath(stateDir))) {
    return { continue: false, reason: 'kill_switch_present' }
  }
  if (ticksCompleted >= maxTicks) {
    return { continue: false, reason: `max_ticks_reached:${ticksCompleted}/${maxTicks}` }
  }
  if (nowMs - startedAtMs >= maxDurationMs) {
    return { continue: false, reason: `max_duration_reached:${Math.round((nowMs - startedAtMs) / 1000)}s` }
  }
  if (consecutiveFailures >= maxConsecutiveFailures) {
    return { continue: false, reason: `circuit_breaker_open:${consecutiveFailures}/${maxConsecutiveFailures}` }
  }
  return { continue: true, reason: 'ok' }
}

const UNAVAILABLE_SESSION_STATUSES = new Set(['disabled', 'exhausted', 'unavailable', 'cooldown', 'blocked'])

function isPoolRegistered(pool, registry) {
  if (!registry || typeof registry !== 'object') return false
  if (Array.isArray(registry.sessions) && registry.sessions.some((s) => s?.quotaPool === pool)) return true
  if (Array.isArray(registry.quotaObservations) && registry.quotaObservations.some((o) => o?.quotaPool === pool)) return true
  const cadence = registry.routingPolicy?.quotaCadenceTiers
  if (cadence && typeof cadence === 'object') {
    for (const list of Object.values(cadence)) {
      if (Array.isArray(list) && list.includes(pool)) return true
    }
  }
  return false
}

function isPoolAvailable(pool, registry, nowMs) {
  const observations = Array.isArray(registry?.quotaObservations)
    ? registry.quotaObservations.filter((o) => o?.quotaPool === pool)
    : []
  for (const obs of observations) {
    if (obs.available === false || obs.disabled === true) return false
    if (typeof obs.health === 'string' && UNAVAILABLE_SESSION_STATUSES.has(obs.health.toLowerCase())) return false
    if (obs.cooldownUntil && Date.parse(obs.cooldownUntil) > nowMs) return false
    if (obs.fiveHourRemainingPct === 0 || obs.weeklyRemainingPct === 0) return false
  }
  const sessions = Array.isArray(registry?.sessions)
    ? registry.sessions.filter((s) => s?.quotaPool === pool)
    : []
  if (sessions.length > 0) {
    const anyAvailable = sessions.some((s) => {
      const status = String(s?.status || 'idle').toLowerCase()
      if (UNAVAILABLE_SESSION_STATUSES.has(status)) return false
      if (s?.cooldownUntil && Date.parse(s.cooldownUntil) > nowMs) return false
      return true
    })
    if (!anyAvailable) return false
  }
  return true
}

/**
 * Resolve the quota pool for a queued task.
 * - Honors explicit `task.pinned.quotaPool` / `task.quotaPool` only; compositeKey
 *   is an entity/lease identity, never a pool (see pinnedQuotaPoolOf).
 * - Validates registration, tier policy, and availability; never silently falls back on a pin.
 * - For unpinned tasks, round-robins across all healthy, non-excluded, non-billingGuard
 *   registered pools permitted by `task.costTier` (excluding `local-llama-cpp` by default).
 */
export function resolveTaskQuotaPool(task, {
  registry = null,
  nowMs = Date.now(),
  excludePools = ['local-llama-cpp'],
  allowBillablePools = false,
  rotationIndex = 0,
  lastPool = null
} = {}) {
  const requestedPool = pinnedQuotaPoolOf(task)

  if (!requestedPool) {
    const excluded = new Set(Array.isArray(excludePools) ? excludePools : [])
    if (registry && Array.isArray(registry.sessions) && registry.sessions.length > 0) {
      const seen = new Set()
      const candidates = []
      for (const s of registry.sessions) {
        const pool = typeof s?.quotaPool === 'string' ? s.quotaPool.trim() : ''
        if (!pool || seen.has(pool) || excluded.has(pool)) continue
        seen.add(pool)
        if (s?.billingGuard === true && !allowBillablePools) continue
        if (!isPoolAvailable(pool, registry, nowMs)) continue
        candidates.push(pool)
      }
      if (candidates.length > 0) {
        const lastIndex = lastPool ? candidates.indexOf(lastPool) : -1
        const ordered = lastIndex >= 0 ? candidates.slice(lastIndex + 1).concat(candidates.slice(0, lastIndex + 1)) : candidates
        const idx = lastIndex >= 0 ? 0 : Math.abs(Number(rotationIndex) || 0) % ordered.length
        return {
          ok: true,
          requestedPool: null,
          selectedPool: ordered[idx],
          decision: 'auto_round_robin',
          reason: null,
          eligiblePoolsCount: candidates.length
        }
      }
    }
    // No registry means no availability data to rotate through. Use one neutral compatibility default.
    const selectedPool = 'opencode-opencode'
    return {
      ok: true,
      requestedPool: null,
      selectedPool,
      decision: 'auto_routed',
      reason: null
    }
  }

  if (!isPoolRegistered(requestedPool, registry)) {
    return {
      ok: false,
      requestedPool,
      selectedPool: null,
      decision: 'blocked_unknown_pinned_pool',
      reason: `unknown_pinned_pool:${requestedPool}`
    }
  }

  const pinnedSessions = Array.isArray(registry?.sessions)
    ? registry.sessions.filter((session) => session?.quotaPool === requestedPool)
    : []
  if (!allowBillablePools && pinnedSessions.some((session) => session?.billingGuard === true)) {
    return {
      ok: false,
      requestedPool,
      selectedPool: null,
      decision: 'blocked_billing_guard',
      reason: 'billing_guard_excluded:' + requestedPool
    }
  }

  if (!isPoolAvailable(requestedPool, registry, nowMs)) {
    return {
      ok: false,
      requestedPool,
      selectedPool: null,
      decision: 'deferred_unavailable_pinned_pool',
      reason: `unavailable_pinned_pool:${requestedPool}`
    }
  }

  return {
    ok: true,
    requestedPool,
    selectedPool: requestedPool,
    decision: 'pinned_pool_selected',
    reason: null
  }
}

/**
 * Shared swarm dispatch context-minimization policy (`context_policy: mode: task_scoped`).
 * Workers receive a task capsule + authoritative artifact references rather than full
 * conversation history, while always preserving authorization, provenance, and safety invariants.
 */
export const DEFAULT_CONTEXT_POLICY = Object.freeze({
  mode: 'task_scoped',
  include: Object.freeze([
    'task_identity',
    'objective',
    'acceptance_criteria',
    'relevant_constraints',
    'dependencies',
    'current_blockers',
    'authoritative_artifact_references',
    'recent_relevant_events'
  ]),
  exclude: Object.freeze([
    'unrelated_message_history',
    'duplicate_tool_outputs',
    'completed_unrelated_tasks',
    'obsolete_context'
  ]),
  preserve: Object.freeze([
    'authorization_boundaries',
    'provenance',
    'unresolved_decisions',
    'safety_constraints'
  ]),
  session: Object.freeze({
    prefer_fresh: true,
    restore_from_task_capsule: true
  })
})

/**
 * Build a concise, task-scoped dispatch capsule for any swarm worker.
 * Preserves authorization boundaries, safety constraints, provenance, and artifact references
 * while excluding unrelated conversation history.
 */
export function buildTaskCapsule(taskId, {
  jobType = 'plan',
  scope = '',
  task = null,
  planArtifactPath = null,
  extraConstraints = []
} = {}) {
  const objective = String(scope || task?.title || task?.objective || `${jobType} ${taskId}`).trim()
  const lines = [
    `[CONTEXT_POLICY: mode=${DEFAULT_CONTEXT_POLICY.mode} | prefer_fresh=true | restore_from_task_capsule=true]`,
    `Task Identity: ${taskId} (job=${jobType}${task?.state ? `, state=${task.state}` : ''})`,
    `Objective: ${objective}`
  ]
  if (task?.summary) lines.push('Task Summary: ' + String(task.summary).trim())
  if (task?.intent?.objective) lines.push('Task Intent: ' + String(task.intent.objective).trim())

  if (task?.cirProjection != null) {
    const projection = projectTranslationForRole(task.cirProjection.role, task.cirProjection)
    if (!projection.ok) {
      throw new Error(`CIR-001 task projection failed: ${projection.error}`)
    }
    lines.push(`CIR-001 PromptRenderArtifact: ${JSON.stringify(projection.artifact)}`)
  }

  const acceptance = Array.isArray(task?.acceptanceCriteria) ? task.acceptanceCriteria : []
  if (acceptance.length > 0) {
    lines.push(`Acceptance Criteria: ${acceptance.join('; ')}`)
  }

  const refs = []
  if (planArtifactPath) refs.push(`plan_artifact=${planArtifactPath}`)
  if (task?.repository) refs.push(`repository=${task.repository}`)
  if (Array.isArray(task?.references)) refs.push(...task.references)
  if (refs.length > 0) {
    lines.push(`Authoritative Artifact References (read on demand; do not assume omitted files): ${refs.join(', ')}`)
  }

  const deps = Array.isArray(task?.dependencies) ? task.dependencies : []
  if (deps.length > 0) lines.push(`Dependencies: ${deps.join(', ')}`)

  const blockers = Array.isArray(task?.blockers) ? task.blockers : []
  if (blockers.length > 0) lines.push(`Current Blockers: ${blockers.join('; ')}`)

  const constraints = [
    'Preserve authorization boundaries and safety constraints (no unapproved destructive/irreversible mutations, no paid/unverified pool escalation, no unapproved publish).',
    'Preserve task provenance; rely on authoritative artifacts rather than unrelated chat history.',
    ...extraConstraints
  ]
  lines.push(`Preserved Invariants: ${constraints.join(' ')}`)
  return lines.join('\n')
}

/**
 * Format a read-only planning prompt for `plan` jobs so planners never attempt
 * file edits, shell commands, git mutations, queue changes, or publication.
 */
export function formatPlanPrompt(taskId, taskScope, capsuleOpts = {}) {
  const scope = String(taskScope || `plan ${taskId}`).trim()
  const capsule = buildTaskCapsule(taskId, { ...capsuleOpts, jobType: 'plan', scope })
  return [
    `READ-ONLY PLANNING MODE for ${taskId}.`,
    'You are in a strictly read-only planning stage. Do NOT edit or create files, do NOT run shell commands, do NOT mutate git or queue state, and do NOT publish anything.',
    '',
    capsule,
    '',
    'Produce a concise written plan covering:',
    '1. Architecture & source inspection summary',
    '2. Proposed implementation plan',
    '3. Affected files & interfaces',
    '4. Safety invariants & failure modes',
    '5. Test strategy & acceptance criteria',
    '',
    `Task scope: ${scope}`
  ].join('\n')
}

/**
 * Format a task-scoped build prompt for `build` jobs with preserved authorization/safety
 * invariants and authoritative artifact references.
 */
export function formatBuildPrompt(taskId, taskScope, capsuleOpts = {}) {
  const scope = String(taskScope || `build ${taskId}`).trim()
  const capsule = buildTaskCapsule(taskId, { ...capsuleOpts, jobType: 'build', scope })
  return [
    `TASK-SCOPED BUILD MODE for ${taskId}.`,
    '',
    capsule,
    '',
    'WORKTREE-ONLY MUTATION BOUNDARY: all file edits and tests must remain inside the assigned task worktree and its task branch.',
    'Do not modify the primary checkout, home-directory state, live registries, SQLite boards, queue state, credentials, provider configuration, or any path outside the assigned worktree.',
    'Do not run live migrations, production operations, deployment, gate changes, package publication, remote pushes, or merges. Those are integration/side-effect operations and remain separately gated.',
    'Local commits are permitted only on the assigned task branch. Never merge or push.',
    ...(taskId === 'board-477' ? ['For board-477, implement and test migration code only. Do NOT apply the migration to any live registry or state file; live application is a separate governed operation.'] : []),
    `Task scope: ${scope}`
  ].join('\n')
}

/**
 * Spawn a child in its own process group and terminate the entire process group
 * (SIGTERM -> grace -> SIGKILL) on timeout, preserving bounded stdout/stderr.
 */
export function spawnWithGroupTimeout(command, args, {
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 315_000,
  killGraceMs = 2_000,
  maxOutputChars = 4_000
} = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const appendBounded = (buf, chunk) => {
      const next = buf + chunk.toString('utf8')
      return next.length > maxOutputChars ? next.slice(-maxOutputChars) : next
    }
    child.stdout?.on('data', (d) => { stdout = appendBounded(stdout, d) })
    child.stderr?.on('data', (d) => { stderr = appendBounded(stderr, d) })

    const killGroup = (signal) => {
      if (!child.pid) return
      try { process.kill(-child.pid, signal) } catch {}
      try { child.kill(signal) } catch {}
    }

    let graceTimer = null
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      graceTimer = setTimeout(() => {
        killGroup('SIGKILL')
      }, killGraceMs)
      graceTimer.unref?.()
    }, timeoutMs)
    timer.unref?.()

    const finish = (status, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      resolvePromise({
        status: timedOut ? 130 : (status ?? 1),
        signal: signal || null,
        timedOut,
        errorClass: timedOut ? 'timeout' : (status === 0 ? null : 'execution_failed'),
        stdout,
        stderr
      })
    }

    child.on('error', (err) => {
      stderr = appendBounded(stderr, `\n${err.message}`)
      finish(1, null)
    })
    child.on('close', (code, signal) => finish(code, signal))
  })
}

/**
 * A zero exit status from the queue runner does not always mean the tick
 * succeeded: the child may exit 0 while reporting ok:false or a
 * deferred/failed status in its --json stdout. Treat those as failures so
 * consecutiveFailures still increments toward the circuit breaker.
 */
export function evaluateChildExit(res) {
  let childJson = null
  try { childJson = JSON.parse(res.stdout) } catch { childJson = null }
  let ok = res.status === 0
  if (ok && childJson && (childJson.ok === false || childJson.status === 'deferred' || childJson.status === 'failed')) {
    ok = false
  }
  return { ok, childJson }
}

/** Return bounded, useful failure evidence from a queue-runner subprocess. */
export function resolveChildFailureReason(res = {}, childJson = null) {
  const candidate = childJson?.reason
    || childJson?.error
    || childJson?.message
    || res.error?.message
    || res.stderr
    || res.stdout
  if (candidate === undefined || candidate === null) return null
  const reason = String(candidate).trim()
  return reason ? reason.slice(-1000) : null
}

/** Fail closed when the bounded discovery subprocess exits badly or emits no valid success report. */
export function evaluateDiscoveryChild(res = {}) {
  let report = null
  try { report = JSON.parse(String(res.stdout || '').trim()) } catch { /* reported below */ }
  const detail = String(res.stderr || '').trim().slice(-500)
  if (res.error || res.status !== 0 || report?.ok !== true) {
    return {
      ok: false,
      report,
      reason: res.error?.message || detail || (res.status === null
        ? 'discovery_child_terminated'
        : res.status !== 0
          ? `discovery_exit_${res.status}`
          : report === null ? 'discovery_report_invalid' : 'discovery_report_not_ok')
    }
  }
  return { ok: true, report, reason: null }
}

/**
 * Inspect structured JSON stdout from `swarm-run` for gate-level execution failures
 * (e.g., `errorClass: "execution_failed"`, `verdict: "REJECT"`, or non-zero exit status)
 * so partial preamble output is never persisted as a valid plan artifact.
 */
export function detectPlanExecutionFailure(rawStdout) {
  const raw = String(rawStdout || '').trim()
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const gate = Array.isArray(parsed?.gates) ? parsed.gates[0] : null
    const errorClass = gate?.errorClass || parsed?.errorClass || null
    if (errorClass) return `error_class:${errorClass}`
    const verdict = String(gate?.verdict || parsed?.verdict || '').toUpperCase()
    if (verdict === 'REJECT') {
      const vr = gate?.verdictReason || parsed?.verdictReason || 'rejected'
      return `verdict_reject:${vr}`
    }
    if (typeof gate?.execution?.status === 'number' && gate.execution.status !== 0) {
      return `gate_exit_${gate.execution.status}`
    }
    if (parsed?.ok === false) return 'run_not_ok'
    return null
  } catch {
    return null
  }
}

/**
 * Extract the planner's actual written plan text from raw `swarm-run` stdout.
 * Returns empty string if the structured JSON payload indicates execution failure.
 * Falls back to raw stdout if it is plain text rather than JSON.
 */
export function extractPlanText(rawStdout) {
  const raw = String(rawStdout || '').trim()
  if (!raw) return ''
  if (detectPlanExecutionFailure(raw)) return ''
  try {
    const parsed = JSON.parse(raw)
    const gate = Array.isArray(parsed?.gates) ? parsed.gates[0] : null
    const candidates = [
      gate?.execution?.stdout,
      gate?.result?.stdout,
      gate?.stdout,
      parsed?.planOutput,
      parsed?.stdout
    ]
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) return c.trim()
    }
    return ''
  } catch {
    return raw
  }
}

/**
 * Atomically persist a non-empty plan artifact under `<queueDir>/plans/<taskId>-plan.md`
 * with 0700 dir / 0600 file permissions, verifying existence, non-empty size, and SHA-256.
 * Fails closed without overwriting an existing valid artifact if the run failed or output is empty.
 */
export function persistPlanArtifact({ queueDir, taskId, rawStdout }) {
  const safeTaskId = String(taskId || '').trim()
  if (!safeTaskId || !/^[a-zA-Z0-9._-]+$/.test(safeTaskId)) {
    return { ok: false, reason: `invalid_task_id:${safeTaskId}` }
  }
  const execFailure = detectPlanExecutionFailure(rawStdout)
  if (execFailure) {
    return { ok: false, reason: `plan_execution_failed:${execFailure}` }
  }
  const planText = extractPlanText(rawStdout)
  if (!planText) {
    return { ok: false, reason: 'empty_plan_output' }
  }
  const plansDir = join(queueDir, 'plans')
  const targetPath = join(plansDir, `${safeTaskId}-plan.md`)
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const payload = `${planText}\n`
  try {
    mkdirSync(plansDir, { recursive: true, mode: 0o700 })
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, targetPath)
    const st = statSync(targetPath)
    if (!st.isFile() || st.size === 0) {
      return { ok: false, reason: 'persisted_plan_artifact_empty' }
    }
    const persisted = readFileSync(targetPath)
    const sha256 = createHash('sha256').update(persisted).digest('hex')
    return {
      ok: true,
      path: targetPath,
      byteCount: persisted.byteLength,
      sha256
    }
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
    return { ok: false, reason: `plan_artifact_write_failed:${err?.message || String(err)}` }
  }
}

export function writeOvernightReport(stateDir, report) {
  const context = statePathContext(stateDir)
  const payload = JSON.stringify({ ...report, writtenAt: new Date().toISOString() }, null, 2) + '\n'
  if (context.configured && context.paths.layout === 'canonical' && context.provided === resolve(context.paths.overnightDir)) {
    // The overnight report is per-tick telemetry (C1 action: telemetry_sync),
    // not immutable migrated state. Routing it through updateBaselineAtomic
    // trips the frozen-legacy guard on every tick after the first
    // (unexpected_legacy_mutation), so write it as plain atomic telemetry and
    // mirror to the retained legacy path for legacy readers (best-effort).
    const target = join(context.paths.overnightDir, 'overnight-report.json')
    const tmp = target + '.tmp-' + randomUUID()
    writeFileSync(tmp, payload, { mode: 0o600 })
    renameSync(tmp, target)
    try {
      const legacyTarget = join(context.root, 'overnight', 'overnight-report.json')
      const legacyTmp = legacyTarget + '.tmp-' + randomUUID()
      writeFileSync(legacyTmp, payload, { mode: 0o600 })
      renameSync(legacyTmp, legacyTarget)
    } catch { /* legacy mirror is best-effort */ }
    return target
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const target = join(stateDir, 'overnight-report.json')
  const tmp = target + '.tmp-' + randomUUID()
  writeFileSync(tmp, payload, { mode: 0o600 })
  renameSync(tmp, target)
  return target
}

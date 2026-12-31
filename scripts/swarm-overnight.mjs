#!/usr/bin/env node
/**
 * SP-010 Unattended / Overnight Swarm Runner.
 *
 * Runs bounded ticks with:
 * - Kill-switch check (`<stateDir>/STOP_SWARM`)
 * - Wall-clock budget (`--max-minutes`), `--max-ticks`, and consecutive-failure circuit breaker
 * - Host resource gate (SP-004) before each tick
 * - Persistent 5-hour pool-call usage diagnostics; no synthetic per-pool call caps
 * - Periodic zero-LLM lesson sync + atomic `overnight-report.json`
 *
 * Defaults to --dry-run (safe simulation, zero LLM spawns). Pass --execute for live ticks.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { statePaths } from './swarm-state-paths.mjs'
import { gatherTelemetry } from '../apps/api/src/toolchain/dispatch/host-telemetry.js'
import { evaluateResourceGate, resolveGateConfig } from '../apps/api/src/toolchain/dispatch/resource-gate.js'
import { readQueue, selectNextTask, queueStats } from '../apps/api/src/toolchain/dispatch/job-queue.js'
import {
  evaluateOvernightGuard,
  evaluateChildExit,
  resolveChildFailureReason,
  evaluateDiscoveryChild,
  captureSelfImprovementLessons,
  checkPoolFiveHourAdmission,
  recordPoolCall,
  resolveTaskQuotaPool,
  spawnWithGroupTimeout,
  writeOvernightReport,
  RUN_FAILED_TICK_STATUSES,
  isPoolDeferredTick,
  classifyReadinessPoolBlock
} from '../apps/api/src/toolchain/dispatch/overnight-supervisor.js'
import { scanAndCompactLocalSessions } from '../apps/api/src/toolchain/dispatch/session-compactor.js'
import { createLeaseStore, resolveDispatchStateDir } from '../apps/api/src/toolchain/dispatch/lease-store.js'
import { protectedWriteFile } from '../apps/api/src/toolchain/dispatch/mutation-guard.js'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'
import {
  acquireOrchestratorLock,
  releaseOrchestratorLock,
  renewOrchestratorLock,
  DEFAULT_ORCHESTRATOR_LOCK_TTL_MS
} from './swarm-orchestrator-lock.mjs'
import { discoverCandidates, reconcileStaleDiscoveredTasks } from './swarm-discover.mjs'
import { refreshOpenCodeObservations } from '../apps/api/src/toolchain/dispatch/opencode-obs-refresher.js'
import { collectMergeReadiness, recordMergeReadinessCheck } from '../packages/swarm-sdk/src/merge-readiness.mjs'
import { filterWorkspaceDispatchTasks, loadWorkspaceDispatchPolicy } from '../apps/api/src/toolchain/dispatch/workspace-dispatch-policy.js'
import { readActiveBoardTasks, syncBoardTasksToQueue } from './swarm-board-queue-sync.mjs'

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`Usage: node scripts/swarm-overnight.mjs [options]
      --state-root <dir>       Canonical durable state root (leases, sessions, locks)
      --state-dir <dir>        Overnight ledger/report directory (default: <state-root>/overnight)
      --queue-dir <dir>        Active task queue directory
      --max-ticks <n>          Max bounded ticks (default: 10)
      --max-minutes <n>        Max wall-clock minutes (default: 480)
      --max-failures <n>       Consecutive failure circuit breaker (default: 3)
      --circuit-breaker-cooldown-minutes <n>  Auto-reset after N minutes (default: 60)
      --tick-interval-sec <n>  Delay between pool turns (default: 60)
      --case-dir <dir>         Case registry directory for --auto-discover
      --auto-discover          Run swarm-discover --mode rediscover on idle/start
      --no-auto-discover       Skip discovery during the run
      --lesson-sync            Run swarm-lesson-sync --apply at end of run
      --auto-compact           Auto-compact oversized local JSONL sessions at end of run
      --sessions-dir <dir>     Sessions dir for --auto-compact
      --dry-run                Simulate ticks only (default)
      --execute                Run live bounded queue ticks
      --obs-refresh            Opt in to bounded OpenCode CLI observation probes (default: off)
      --no-obs-refresh         Disable OpenCode observation probes
      --json                   Output JSON summary
  -h, --help                   Show this help
`)
  process.exit(0)
}
// #233: path defaults resolve from statePaths() at every read, so an explicit
// --state-dir override or a changed SWARM_STATE_DIR is never frozen at load time.
const pathOverrides = {}
let stateRootOverride = null
const effectiveStatePaths = () => statePaths({ ...process.env, ...(stateRootOverride ? { SWARM_STATE_DIR: stateRootOverride } : {}) })
const opts = {
  get stateDir() { return pathOverrides.stateDir ?? effectiveStatePaths().overnightDir },
  set stateDir(value) { pathOverrides.stateDir = value },
  get quotaLedgerDir() { return pathOverrides.quotaLedgerDir ?? (pathOverrides.stateDir && !stateRootOverride ? pathOverrides.stateDir : effectiveStatePaths().quotaLedgerDir) },
  set quotaLedgerDir(value) { pathOverrides.quotaLedgerDir = value },
  get queueDir() { return pathOverrides.queueDir ?? effectiveStatePaths().queueActiveDir },
  set queueDir(value) { pathOverrides.queueDir = value },
  get caseDir() { return pathOverrides.caseDir ?? effectiveStatePaths().casesDir },
  set caseDir(value) { pathOverrides.caseDir = value },
  get registry() { return pathOverrides.registry ?? join(effectiveStatePaths().sessionsDir, 'swarm-sessions.json') },
  set registry(value) { pathOverrides.registry = value },
  get sessionsDir() { return pathOverrides.sessionsDir ?? effectiveStatePaths().sessionsDir },
  set sessionsDir(value) { pathOverrides.sessionsDir = value },
  maxTicks: 10,
  maxMinutes: 480,
  maxFailures: 3,
  circuitBreakerCooldownMinutes: 60,
  tickIntervalSec: 60,
  autoDiscover: false,
  fullCycle: false,
  lessonSync: true,
  autoCompact: true,
  selfImprove: true,
  obsRefresh: false,
  repository: null,
  workspaceRoot: null,
  dispatchPolicyFile: null,
  execute: false,
  json: false
}

/**
 * #474 W6-lite: fail-loud unknown flags. Derived from the parser branches below
 * plus every flag known callers pass (`swarm overnight` in scripts/swarm-cli.sh
 * passes argv through; the installed unit runs swarm-tick-notify with no script
 * flags; tests pass the same set). Bools are set true; value flags consume the
 * next token. Unknown flags exit 2 with "Unknown option: --x"; --help/-h is
 * handled before rejection above. --allow-billable-pools is read by the tick
 * config but not yet parsed — accepted (and still a no-op) rather than breaking
 * a possible caller.
 */
const OVERNIGHT_BOOL_FLAGS = new Set([
  'json', 'execute', 'dry-run', 'auto-discover', 'full-cycle', 'no-auto-discover',
  'lesson-sync', 'no-lesson-sync', 'auto-compact', 'no-auto-compact',
  'self-improve', 'no-self-improve', 'obs-refresh', 'no-obs-refresh',
  'allow-billable-pools'
])
const OVERNIGHT_VALUE_FLAGS = new Set([
  'state-root', 'state-dir', 'quota-ledger-dir', 'queue-dir', 'case-dir',
  'registry', 'sessions-dir', 'repository', 'workspace-root', 'dispatch-policy-file', 'max-ticks', 'max-minutes',
  'max-failures', 'tick-interval-sec'
])

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--')) {
    const name = a.slice(2)
    if (!OVERNIGHT_BOOL_FLAGS.has(name) && !OVERNIGHT_VALUE_FLAGS.has(name)) {
      process.stderr.write(`Unknown option: ${a}\n`)
      process.exit(2)
    }
  }
  if (a === '--json') opts.json = true
  else if (a === '--state-root') stateRootOverride = resolve(argv[++i])
  else if (a === '--execute') opts.execute = true
  else if (a === '--dry-run') opts.execute = false
  else if (a === '--auto-discover') opts.autoDiscover = true
  else if (a === '--full-cycle') { opts.fullCycle = true; opts.autoDiscover = true }
  else if (a === '--no-auto-discover') opts.autoDiscover = false
  else if (a === '--lesson-sync') opts.lessonSync = true
  else if (a === '--no-lesson-sync') opts.lessonSync = false
  else if (a === '--repository') opts.repository = argv[++i]
  else if (a === '--workspace-root') opts.workspaceRoot = resolve(argv[++i])
  else if (a === '--dispatch-policy-file') opts.dispatchPolicyFile = resolve(argv[++i])
  else if (a === '--auto-compact') opts.autoCompact = true
  else if (a === '--no-auto-compact') opts.autoCompact = false
  else if (a === '--self-improve') opts.selfImprove = true
  else if (a === '--no-self-improve') opts.selfImprove = false
  else if (a === '--obs-refresh') opts.obsRefresh = true
  else if (a === '--no-obs-refresh') opts.obsRefresh = false
  else if (a === '--state-dir') opts.stateDir = resolve(argv[++i])
  else if (a === '--quota-ledger-dir') opts.quotaLedgerDir = resolve(argv[++i])
  else if (a === '--queue-dir') opts.queueDir = resolve(argv[++i])
  else if (a === '--case-dir') opts.caseDir = resolve(argv[++i])
  else if (a === '--registry') opts.registry = resolve(argv[++i])
  else if (a === '--sessions-dir') opts.sessionsDir = resolve(argv[++i])
  else if (a === '--max-ticks') opts.maxTicks = Number(argv[++i]) || 10
  else if (a === '--max-minutes') opts.maxMinutes = Number(argv[++i]) || 480
  else if (a === '--max-failures') opts.maxFailures = Number(argv[++i]) || 3
  else if (a === '--circuit-breaker-cooldown-minutes') opts.circuitBreakerCooldownMinutes = Number(argv[++i]) || 60
  else if (a === '--tick-interval-sec') opts.tickIntervalSec = Number(argv[++i]) || 0
}

const stateRoot = resolve(stateRootOverride || statePaths().root)
const repoDir = resolve(new URL('..', import.meta.url).pathname)
const workspaceRoot = opts.workspaceRoot || repoDir
const dispatchPolicy = opts.workspaceRoot
  ? loadWorkspaceDispatchPolicy({ policyPath: opts.dispatchPolicyFile || undefined, workspaceRoot })
  : null
if (dispatchPolicy && !dispatchPolicy.ok) {
  const failure = { ok: false, status: 'dispatch_policy_unavailable', reason: dispatchPolicy.reason, policyPath: dispatchPolicy.path, workspaceRoot }
  process.stderr.write(`${JSON.stringify(failure)}\n`)
  process.exit(4)
}
const startedAtMs = Date.now()
const handoffDelayMs = Number(process.env.SWARM_POOL_HANDOFF_MS ?? (opts.tickIntervalSec * 1000))
const maxDurationMs = opts.maxMinutes * 60 * 1000
const ticks = []
const deferredPools = new Set()
const blockedPools = new Set()
let runBlocked = false
let consecutiveFailures = 0
let lastFailureMs = 0
let discoveryRuns = 0
let discoveryCompletedThisRun = false
let stopReason = 'completed'
const reapedEntries = []
let lastPolicyBlocked = []
let lastBoardSync = null

function selectWorkspaceTask(tasks) {
  if (!dispatchPolicy) return selectNextTask(tasks)
  const filtered = filterWorkspaceDispatchTasks(tasks, { policy: dispatchPolicy.policy, workspaceRoot: dispatchPolicy.workspaceRoot })
  lastPolicyBlocked = filtered.blocked
  return selectNextTask(filtered.eligible)
}

try {
  createLeaseStore({ stateDir: resolveDispatchStateDir({ env: process.env }) }).reap()
} catch {}

// MC-206-LOCK-SCOPE: --execute holds the shared orchestrator lease for the whole
// run (heartbeated), so overnight cannot mutate alongside relay/run/queue-run/
// case-solve. Dry-runs stay lease-free. The queue-run child inherits the lease
// via SWARM_ORCHESTRATOR_LEASE_PARENT instead of re-acquiring (no self-deadlock).
let overnightLease = null
const overnightLeaseRunId = `overnight-${startedAtMs}`
if (opts.execute) {
  // AUTH-001 #307: mechanical authorization pre-flight — an unauthorized actor
  // never reaches the lease. Fail-closed exit 4.
  const authGate = entrypointAuthorizationGate({ actorId: process.env.SWARM_ACTOR_ID || null, actionClass: 'mutate', resource: '/orchestrator', env: { ...process.env, SWARM_STATE_DIR: stateRoot } })
  if (!authGate.authorized) {
    process.stderr.write(`auth denied: ${authGate.reason} actor=${authGate.actorId}\n`)
    process.exit(4)
  }
  const orchRes = acquireOrchestratorLock({
    stateDir: stateRoot,
    runId: overnightLeaseRunId,
    resource: 'orchestrator',
    holder: 'swarm-overnight',
    auditDir: stateRoot
  })
  if (!orchRes.ok) {
    process.stderr.write(`swarm-overnight: ${orchRes.reason}: orchestrator held by ${orchRes.holder} runId=${orchRes.runId}\n`)
    process.exit(3)
  }
  overnightLease = orchRes
  const renewOrchestratorHeartbeat = setInterval(() => {
    renewOrchestratorLock({
      stateDir: stateRoot, runId: overnightLeaseRunId, generation: overnightLease.lock.generation,
      pid: overnightLease.lock.pid, resource: 'orchestrator'
    })
  }, Math.max(60_000, Math.floor(DEFAULT_ORCHESTRATOR_LOCK_TTL_MS / 3)))
  renewOrchestratorHeartbeat.unref?.()
  const releaseOrchestratorLease = () => {
    if (!overnightLease) return
    try {
      releaseOrchestratorLock({
        stateDir: stateRoot, runId: overnightLeaseRunId, generation: overnightLease.lock.generation, resource: 'orchestrator'
      })
    } catch { /* already released */ }
    overnightLease = null
  }
  process.on('exit', releaseOrchestratorLease)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { releaseOrchestratorLease(); process.exit(130) })
}

function reconcileStaleTasks() {
  try {
    const liveCandidates = discoverCandidates({ repoDir: workspaceRoot })
    const res = reconcileStaleDiscoveredTasks(opts.queueDir, liveCandidates, { apply: opts.execute })
    for (const id of res.expired) {
      if (!reapedEntries.includes(id)) reapedEntries.push(id)
    }
  } catch {}
}

// SWARM-OPENCODE-OBS-REFRESHER-001: bounded periodic observation refresh before dispatch ticks.
const obsRefreshResult = opts.obsRefresh
  ? refreshOpenCodeObservations({
      stateDir: opts.stateDir,
      stateRoot,
      registryPath: opts.registry,
      quotaLedgerDir: opts.quotaLedgerDir,
      dispatchStateDir: resolveDispatchStateDir({ env: process.env }),
      execute: opts.execute,
      env: process.env
    })
  : { ok: true, skipped: true, reason: 'disabled', refreshed: [], skippedPools: [] }

while (true) {
  // Auto-reset circuit breaker after cooldown
  if (consecutiveFailures >= opts.maxFailures && opts.circuitBreakerCooldownMinutes > 0 && lastFailureMs > 0) {
    const cooldownMs = opts.circuitBreakerCooldownMinutes * 60 * 1000
    if (Date.now() - lastFailureMs >= cooldownMs) { consecutiveFailures = 0; lastFailureMs = 0 }
  }
  const preHandoffGuard = evaluateOvernightGuard({
    stateDir: opts.stateDir,
    startedAtMs,
    nowMs: Date.now(),
    ticksCompleted: ticks.length,
    maxTicks: opts.maxTicks,
    maxDurationMs,
    consecutiveFailures,
    maxConsecutiveFailures: opts.maxFailures
  })
  if (!preHandoffGuard.continue) { stopReason = preHandoffGuard.reason; break }
  if (opts.execute && ticks.length > 0 && Number.isFinite(handoffDelayMs) && handoffDelayMs > 0) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, handoffDelayMs))
  }
  const guard = evaluateOvernightGuard({
    stateDir: opts.stateDir,
    startedAtMs,
    nowMs: Date.now(),
    ticksCompleted: ticks.length,
    maxTicks: opts.maxTicks,
    maxDurationMs,
    consecutiveFailures,
    maxConsecutiveFailures: opts.maxFailures
  })
  if (!guard.continue) {
    stopReason = guard.reason
    break
  }

  const telemetry = gatherTelemetry()
  const gate = evaluateResourceGate({ telemetry, activeCount: 0, now: new Date(), config: resolveGateConfig({ env: process.env }) })
  if (gate.verdict !== 'admitted') {
    ticks.push({ tick: ticks.length + 1, status: 'deferred_resource_gate', reason: gate.primaryReason })
    consecutiveFailures++
    lastFailureMs = Date.now()
    lastFailureMs = Date.now()
    continue
  }

  reconcileStaleTasks()
  if (dispatchPolicy) {
    try {
      const boardTasks = readActiveBoardTasks()
      lastBoardSync = syncBoardTasksToQueue({
        tasks: boardTasks,
        queueDir: opts.queueDir,
        workspaceRoot: dispatchPolicy.workspaceRoot,
        apply: Boolean(opts.execute)
      })
    } catch (error) {
      lastBoardSync = { ok: false, reason: `board_sync_failed:${error?.message || 'unknown'}`, createdCount: 0, wouldCreateCount: 0, blocked: [] }
    }
  }
  let tasks = readQueue(opts.queueDir)
  if (dispatchPolicy && !opts.execute && Array.isArray(lastBoardSync?.wouldCreate)) {
    tasks = [...tasks, ...lastBoardSync.wouldCreate]
  }
  let nextTask = selectWorkspaceTask(tasks)
  if (opts.autoDiscover && (!discoveryCompletedThisRun || !nextTask)) {
    const discoverCli = resolve(new URL('./swarm-discover.mjs', import.meta.url).pathname)
    const discoveryRoot = workspaceRoot
    const discoveryRun = spawnSync(
      process.execPath,
      [discoverCli, '--mode', 'rediscover', '--repo', discoveryRoot, '--queue-dir', opts.queueDir, '--case-dir', opts.caseDir, ...(opts.execute ? ['--apply'] : ['--dry-run']), '--json'],
      {
        cwd: discoveryRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: opts.execute
          ? { ...process.env, SWARM_ORCHESTRATOR_LEASE_PARENT: overnightLeaseRunId }
          : process.env
      }
    )
    discoveryCompletedThisRun = true
    discoveryRuns++
    const checkedDiscovery = evaluateDiscoveryChild(discoveryRun)
    if (!checkedDiscovery.ok) {
      ticks.push({ tick: ticks.length + 1, status: 'discovery_failed', reason: checkedDiscovery.reason })
      consecutiveFailures++
    lastFailureMs = Date.now()
      lastFailureMs = Date.now()
      stopReason = 'discovery_failed'
      break
    }
    tasks = readQueue(opts.queueDir)
    nextTask = selectWorkspaceTask(tasks)
  }
  if (!nextTask) {
    ticks.push({ tick: ticks.length + 1, status: 'idle', reason: dispatchPolicy ? 'no_dispatch_eligible_tasks' : 'no_actionable_tasks', ...(dispatchPolicy ? { policyBlocked: lastPolicyBlocked } : {}) })
    stopReason = dispatchPolicy ? 'no_dispatch_eligible_tasks' : 'queue_idle'
    break
  }

  let registryObj = null
  try {
    if (opts.registry && existsSync(opts.registry)) {
      registryObj = JSON.parse(readFileSync(opts.registry, 'utf8'))
    }
  } catch {}
  const poolResolution = resolveTaskQuotaPool(nextTask, {
    registry: registryObj,
    excludePools: ['local-llama-cpp', ...deferredPools, ...blockedPools],
    allowBillablePools: Boolean(opts['allow-billable-pools']),
    rotationIndex: ticks.length,
    lastPool: [...ticks].reverse().find((tick) => typeof tick.pool === 'string')?.pool || null
  })
  if (!poolResolution.ok) {
    ticks.push({
      tick: ticks.length + 1,
      taskId: nextTask.taskId,
      pool: null,
      requestedPool: poolResolution.requestedPool,
      selectedPool: null,
      routingDecision: poolResolution.decision,
      status: poolResolution.decision,
      reason: poolResolution.reason
    })
    stopReason = (blockedPools.size > 0 || deferredPools.size > 0) ? 'all_pools_blocked' : poolResolution.decision
    if (blockedPools.size > 0 || deferredPools.size > 0) {
      runBlocked = true
    } else {
      consecutiveFailures++
    }
    lastFailureMs = Date.now()
    break
  }
  const pool = poolResolution.selectedPool
  const routingEvidence = {
    requestedPool: poolResolution.requestedPool,
    selectedPool: poolResolution.selectedPool,
    routingDecision: poolResolution.decision
  }
  const capCheck = checkPoolFiveHourAdmission(opts.quotaLedgerDir, pool)
  if (!capCheck.admitted) {
    ticks.push({ tick: ticks.length + 1, taskId: nextTask.taskId, pool, ...routingEvidence, status: 'deferred_5h_cap', reason: capCheck.reason })
    stopReason = 'five_hour_cap_reached'
    break
  }

  if (!opts.execute) {
    ticks.push({ tick: ticks.length + 1, taskId: nextTask.taskId, pool, ...routingEvidence, status: 'dry_run_ok' })
    consecutiveFailures = 0
    continue
  }

  // #209: fence the shared quota ledger for this tick's writes. Read-only probes
  // (the admission check above) stay lease-free; only the write boundary takes it.
  const ledgerRunId = `overnight-${startedAtMs}`
  const ledgerLease = acquireOrchestratorLock({
    stateDir: opts.quotaLedgerDir,
    runId: ledgerRunId,
    resource: 'quota-ledger',
    holder: 'swarm-overnight',
    auditDir: stateRoot
  })
  if (!ledgerLease.ok) {
    ticks.push({
      tick: ticks.length + 1, taskId: nextTask.taskId, pool,
      status: 'deferred_orchestrator_lease', reason: ledgerLease.reason, holder: ledgerLease.holder
    })
    stopReason = 'orchestrator_lease_held'
    break
  }
  const renewHeartbeat = setInterval(() => {
    renewOrchestratorLock({
      stateDir: opts.quotaLedgerDir, runId: ledgerRunId, generation: ledgerLease.lock.generation,
      pid: ledgerLease.lock.pid, resource: 'quota-ledger'
    })
  }, Math.max(60_000, Math.floor(DEFAULT_ORCHESTRATOR_LOCK_TTL_MS / 3)))
  renewHeartbeat.unref?.()

  const queueRunner = resolve(new URL('./swarm-queue-run.mjs', import.meta.url).pathname)
  const res = await spawnWithGroupTimeout(
    process.execPath,
    [
      queueRunner,
      '--state-dir', stateRoot,
      '--quota-ledger-dir', opts.quotaLedgerDir,
      '--queue-dir', opts.queueDir,
      '--registry', opts.registry,
      ...(dispatchPolicy ? [] : (opts.repository ? ['--repository', opts.repository] : [])),
      ...(dispatchPolicy ? ['--task-id', nextTask.taskId, '--workspace-root', dispatchPolicy.workspaceRoot, '--dispatch-policy-file', dispatchPolicy.path] : []),
      '--quota-pool', pool,
      '--calls-in-window', String(capCheck.callsInWindow),
      '--json'
    ],
    {
      cwd: resolve(new URL('..', import.meta.url).pathname),
      timeoutMs: 15 * 60_000,
      maxOutputChars: 64_000,
      env: { ...process.env, SWARM_STATE_DIR: stateRoot, ...(dispatchPolicy ? { SWARM_GLOBAL_DISPATCH: '1', SWARM_WORKSPACE_ROOT: dispatchPolicy.workspaceRoot, SWARM_DISPATCH_POLICY_FILE: dispatchPolicy.path } : {}), SWARM_ORCHESTRATOR_LEASE_PARENT: overnightLeaseRunId, SWARM_QUOTA_LEDGER_LEASE_PARENT: ledgerRunId, SWARM_QUOTA_LEDGER_LEASE_GENERATION: String(ledgerLease.lock.generation), SWARM_QUOTA_LEDGER_LEASE_PID: String(ledgerLease.lock.pid) }
    }
  )
  const { ok, childJson } = evaluateChildExit(res)
  // Heartbeat at the write boundary, then record and release.
  renewOrchestratorLock({
    stateDir: opts.quotaLedgerDir, runId: ledgerRunId, generation: ledgerLease.lock.generation,
    pid: ledgerLease.lock.pid, resource: 'quota-ledger'
  })
  clearInterval(renewHeartbeat)
  recordPoolCall(opts.quotaLedgerDir, { quotaPool: pool, taskId: nextTask.taskId, status: ok ? 'ok' : `exit_${res.status}`, lease: { runId: ledgerRunId, generation: Number(ledgerLease.lock.generation), pid: Number(ledgerLease.lock.pid) } })
  releaseOrchestratorLock({
    stateDir: opts.quotaLedgerDir, runId: ledgerRunId, generation: ledgerLease.lock.generation,
    pid: ledgerLease.lock.pid, resource: 'quota-ledger'
  })
  const poolDeferred = !ok && isPoolDeferredTick(childJson, res.status)
  const poolBlock = classifyReadinessPoolBlock(childJson)
  if (poolBlock.poolBlocked) {
    blockedPools.add(pool)
    ticks.push({
      tick: ticks.length + 1,
      taskId: nextTask.taskId,
      pool,
      ...routingEvidence,
      status: 'excluded_pool',
      exitCode: res.status,
      reason: 'readiness_gate_blocked',
      causes: poolBlock.causes
    })
    continue
  }
  if (poolDeferred && pool) deferredPools.add(pool)
  const childStatus = ok
    ? 'ok'
    : poolDeferred
      ? 'pool_deferred'
      : (typeof childJson?.status === 'string' ? childJson.status : 'failed')
  const failureReason = ok ? null : poolDeferred ? 'pool_deferred' : resolveChildFailureReason(res, childJson)
  ticks.push({
    tick: ticks.length + 1,
    taskId: nextTask.taskId,
    pool,
    ...routingEvidence,
    status: childStatus,
    exitCode: res.status,
    ...(poolDeferred && Array.isArray(childJson?.causes) ? { causes: childJson.causes } : {}),
    ...(failureReason ? { reason: failureReason } : {}),
    ...(res.error?.code ? { errorCode: String(res.error.code) } : {})
  })
  if (poolDeferred) {
    // Pool-level deferral rotates cleanly to the next candidate pool without
    // counting toward the global consecutive-failure circuit breaker.
    continue
  }
  consecutiveFailures = ok ? 0 : consecutiveFailures + 1
}

let lessonSyncRan = false
if (opts.lessonSync) {
  const lessonCli = resolve(new URL('./swarm-lesson-sync.mjs', import.meta.url).pathname)
  const lres = spawnSync(
    process.execPath,
    [lessonCli, ...(opts.execute ? ['--apply'] : ['--dry-run']), '--json'],
    { cwd: resolve(new URL('..', import.meta.url).pathname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }
  )
  lessonSyncRan = lres.status === 0
}
// Registry sync (dry-run by default, --execute to apply): read-only drift check
// for todos (rollup only; no auto-decomposition). Cases/discoveries stay
// trio-scoped; board/external registries are excluded (HOLD boundaries).
let todoDrift = null
try {
  const trioCli = resolve(new URL('./swarm-trio.mjs', import.meta.url).pathname)
  const tres = spawnSync(
    process.execPath,
    [trioCli, 'list', '--kind', 'todo', '--json',
      '--queue-dir', opts.queueDir ?? effectiveStatePaths().queueActiveDir,
      '--todos-dir', effectiveStatePaths().todosDir],
    { cwd: resolve(new URL('..', import.meta.url).pathname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }
  )
  if (tres.status === 0) {
    const parsed = JSON.parse(String(tres.stdout || '{}'))
    const todos = Array.isArray(parsed.todos) ? parsed.todos : []
    const isDoneTodo = (t) => t.state === 'done' || t.state === 'completed' || t.state === 'verified'
    todoDrift = {
      total: todos.length,
      done: todos.filter(isDoneTodo).length,
      open: todos.filter((t) => !isDoneTodo(t)).length,
      wouldRollup: todos.filter((t) => isDoneTodo(t) && (t.parentTaskId || t.taskId)).length
    }
  } else {
    todoDrift = { error: String(tres.stderr || '').trim().slice(0, 200) || `exit_${tres.status}` }
  }
} catch (e) {
  todoDrift = { error: String(e?.message || e) }
}

const autoCompactResults = opts.autoCompact
  ? scanAndCompactLocalSessions(opts.sessionsDir, { apply: opts.execute })
  : []

const selfImproveLessons = []
let selfImproveErrors = []
if (opts.selfImprove) {
  const lessonPath = join(opts.stateDir, '..', 'lessons', 'lesson-register.json')
  const improvement = captureSelfImprovementLessons({ ticks, registryPath: lessonPath, apply: opts.execute })
  selfImproveLessons.push(...improvement.lessonsRecorded)
  selfImproveErrors = improvement.errors
  if (selfImproveErrors.length) {
    process.stderr.write(`swarm-overnight: self-improvement capture failed: ${selfImproveErrors.join('; ')}\n`)
  }
}

// SOLVE-004 full cycle: after the tick loop, run the Decide (case-solve --sandbox)
// and Measure phases so unattended runs close the Discover -> Decide -> Measure loop.
const fullCyclePhases = {}
if (opts.fullCycle && opts.execute) {
  const caseSolveCli = resolve(new URL('./swarm-case-solve.mjs', import.meta.url).pathname)
  const csRes = spawnSync(
    process.execPath,
    [caseSolveCli, '--sandbox', '--apply', '--json'],
    { cwd: resolve(new URL('..', import.meta.url).pathname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, env: { ...process.env, SWARM_ORCHESTRATOR_LEASE_PARENT: overnightLeaseRunId } }
  )
  try { fullCyclePhases.caseSolve = JSON.parse(String(csRes.stdout || '{}')) } catch { fullCyclePhases.caseSolve = { ok: false, error: 'unparseable_output' } }
  if (csRes.status !== 0) fullCyclePhases.caseSolve = { ...(fullCyclePhases.caseSolve || {}), exitCode: csRes.status }

  const measureCli = resolve(new URL('./swarm-measure.mjs', import.meta.url).pathname)
  const mRes = spawnSync(
    process.execPath,
    [measureCli, '--apply', '--json'],
    { cwd: resolve(new URL('..', import.meta.url).pathname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, env: { ...process.env, SWARM_ORCHESTRATOR_LEASE_PARENT: overnightLeaseRunId } }
  )
  try { fullCyclePhases.measure = JSON.parse(String(mRes.stdout || '{}')) } catch { fullCyclePhases.measure = { ok: false, error: 'unparseable_output' } }
  if (mRes.status !== 0) fullCyclePhases.measure = { ...(fullCyclePhases.measure || {}), exitCode: mRes.status }
}

const mergeCheckEnabled = !argv.includes('--no-merge-check')
let mergeReadinessSummary = null
if (mergeCheckEnabled) {
  try {
    const mr = collectMergeReadiness({ stateRoot: opts.stateRoot, bypassCache: true })
    const checked = []
    for (const b of mr.branches) {
      if (b.readiness === 'needs_review' && opts.execute && !b.dirty) {
        const checkCmd = b.repo === 'multi-project-workspace'
          ? spawnSync('bash', ['-lc', 'CI=true ./workspace self-check'], { cwd: b.repoPath, encoding: 'utf8', timeout: 120_000 })
          : spawnSync('git', ['-C', b.repoPath, 'diff', '--check'], { encoding: 'utf8', timeout: 15_000 })
        const selfCheck = checkCmd.status === 0 ? 'passed' : 'failed'
        const reviewVerdict = selfCheck === 'passed' ? 'approved' : 'blocked'
        recordMergeReadinessCheck(opts.stateRoot, {
          repo: b.repo,
          branch: b.branch,
          head: b.head,
          selfCheck,
          reviewVerdict
        })
        checked.push({ repo: b.repo, branch: b.branch, head: b.head, selfCheck, reviewVerdict })
      }
    }
    mergeReadinessSummary = { enabled: true, counts: mr.counts, checked }
  } catch (err) {
    mergeReadinessSummary = { enabled: true, error: String(err?.message || err) }
  }
}

const discoveryFailed = stopReason === 'discovery_failed'
const runHadSuccess = ticks.some((tick) => tick.status === 'ok')
if (!runHadSuccess && (blockedPools.size > 0 || deferredPools.size > 0)) runBlocked = true
const runFailed = discoveryFailed
  || runBlocked
  || ticks.some((tick) => RUN_FAILED_TICK_STATUSES.has(tick.status))
  || selfImproveErrors.length > 0
  || Boolean(todoDrift?.error)
const report = {
  ok: !runFailed,
  mode: opts.execute ? 'execute' : 'dry-run',
  mergeReadiness: mergeReadinessSummary,
  stopReason,
  runBlocked,
  ticksExecuted: ticks.length,
  consecutiveFailures,
  autoDiscover: opts.autoDiscover,
  discoveryRuns,
  fullCycle: Boolean(opts.fullCycle),
  fullCyclePhases: Object.keys(fullCyclePhases).length ? fullCyclePhases : undefined,
  lessonSyncRan,
  registrySync: { enabled: true, mode: opts.execute ? 'execute' : 'dry-run', lessons: opts.lessonSync, todoDrift },
  autoCompact: { enabled: opts.autoCompact, results: autoCompactResults },
  selfImprove: { enabled: opts.selfImprove, staleArchived: reapedEntries, lessonsRecorded: selfImproveLessons, errors: selfImproveErrors },
  obsRefresh: obsRefreshResult,
  elapsedMs: Date.now() - startedAtMs,
  paths: { stateRoot, overnightDir: opts.stateDir, quotaLedgerDir: opts.quotaLedgerDir, queueDir: opts.queueDir, ...(dispatchPolicy ? { workspaceRoot: dispatchPolicy.workspaceRoot, dispatchPolicyFile: dispatchPolicy.path } : {}) },
  workspaceDispatch: dispatchPolicy ? { enabled: true, workspaceRoot: dispatchPolicy.workspaceRoot, policyPath: dispatchPolicy.path, lastBlocked: lastPolicyBlocked, boardSync: lastBoardSync } : { enabled: false },
  queueStats: queueStats(opts.queueDir),
  ticks
}
const reportPath = writeOvernightReport(opts.stateDir, report)
const ticksLogPath = join(opts.stateDir, 'ticks.jsonl')
try {
  mkdirSync(opts.stateDir, { recursive: true })
  const ts = new Date().toISOString()
  const lines = (ticks.length > 0 ? ticks : [{ tick: 0, status: stopReason }])
    .map((t) => JSON.stringify({ ts, mode: report.mode, stopReason, ...t }))
    .join('\n') + '\n'
  appendFileSync(ticksLogPath, lines, 'utf8')
} catch { /* non-fatal tick log append */ }
const output = { ...report, reportPath, ticksLogPath }
process.stdout.write(opts.json ? `${JSON.stringify(output, null, 2)}\n` : `overnight (${report.mode}): ${stopReason} after ${ticks.length} tick(s) -> ${reportPath}\n`)
if (runFailed) process.exitCode = 1

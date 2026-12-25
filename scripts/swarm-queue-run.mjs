#!/usr/bin/env node
/**
 * SP-007 bounded-job round-robin queue runner.
 *
 * One bounded job per tick: read the queue, pick a task, execute exactly one job with a
 * timeout, atomically write the result, exit. The runner never holds a CLI open across
 * jobs, so a crash loses at most one bounded job.
 *
 * Publish is gated by default: unattended swarm-overnight never passes --allow-publish.
 * Explicit operator/parent runs may pass --allow-publish once checkpointed + reviewed + green CI.
 */
import { readFileSync, existsSync, statSync, appendFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { parseQueueRunArgs } from './swarm-queue-core.mjs'

export { parseQueueRunArgs } from './swarm-queue-core.mjs'
import { fileURLToPath } from 'node:url'
import { ensureTaskWorktree } from '../apps/api/src/toolchain/dispatch/task-worktree.js'
import { statePaths } from './swarm-state-paths.mjs'
import { spawn, spawnSync } from 'node:child_process'
import {
  readQueue,
  readTask,
  writeTask,
  nextPendingJob,
  completeJob,
  selectNextTask,
  applyVerdict,
  queueStats,
  isGovernanceOnlyTask,
  DEFAULT_JOB_TIMEOUT_MS,
  shouldHarvestTimeoutArtifact
} from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { formatPlanPrompt, formatBuildPrompt, persistPlanArtifact } from '../apps/api/src/toolchain/dispatch/overnight-supervisor.js'
import { scoreTask, pinnedQuotaPoolOf } from '../apps/api/src/toolchain/dispatch/task-prioritizer.js'
import { createLeaseStore } from '../apps/api/src/toolchain/dispatch/lease-store.js'
import { acquireOrchestratorLock, releaseOrchestratorLock, orchestratorLockPath, readOrchestratorLock } from './swarm-orchestrator-lock.mjs'
import { classifyFailure, classifyFailureTail } from './swarm-relay.mjs'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'
import { collectSwarmReadiness, classifyReadinessDeferral, normalizeModelIdentity } from './swarm-readiness.mjs'
import { resolveRepositoryRoot, checkExecutionCwdGate } from '../apps/api/src/toolchain/dispatch/repository-root.js'
import { drainVerdictInbox } from '../apps/api/src/toolchain/dispatch/verdict-inbox.js'
import { DEFAULT_WORKSPACE_ROOT, evaluateWorkspaceDispatchPolicy, filterWorkspaceDispatchTasks, loadWorkspaceDispatchPolicy } from '../apps/api/src/toolchain/dispatch/workspace-dispatch-policy.js'

const argv = process.argv.slice(2)
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

/**
 * #474 W6-lite: fail-loud unknown flags. Derived from the parser below plus every
 * flag known callers pass: swarm-overnight.mjs spawns this runner with
 * --state-dir/--quota-ledger-dir/--queue-dir/--registry/--repository/--quota-pool/
 * --calls-in-window/--json; workflows/cadence-review-cycle.json passes
 * --repository/--json; tests pass --dry-run/--allow-publish/--once/--execute.
 * Bools are set true; value flags consume the next token (so a value is never
 * mistaken for a flag). Unknown flags exit 2 with "Unknown option: --x" when run
 * as a CLI; when imported (tests) the old lenient ignore-and-store behavior is
 * kept so importing the module never exits.
 */
const QUEUE_RUN_USAGE = `Usage: node scripts/swarm-queue-run.mjs [options]

One bounded job per tick; defaults to --dry-run (no job execution).
  --state-dir <dir>          Durable state root (default: statePaths().root)
  --queue-dir <dir>          Active queue directory
  --quota-ledger-dir <dir>   Quota ledger directory
  --registry <file>          Sessions registry
  --wrapper <file>           swarm-run wrapper (default: scripts/swarm-run.mjs)
  --verdict-file <file>      Verdict artifact for the current tick
  --verdict-inbox <dir>      Verdict inbox directory
  --repository <dir>         Legacy repository override for build jobs
  --workspace-root <dir>     Enforce workspace-wide repository pin and dispatch policy
  --dispatch-policy-file <file>  Workspace policy file
  --quota-pool <pool>        Quota pool override
  --calls-in-window <n>      Calls already used in the window (overnight spawn)
  --task-id <id>             Task id override
  --session <id>             Session override
  --cli <name>               CLI override
  --provider <name>          Provider override
  --model <model>            Model override
  --prompt <text>            Prompt override
  --json                     JSON output
  --dry-run                  Preview only (default)
  --allow-publish            Allow publish jobs (normally gated)
  --once                     Run a single tick
  --execute                  Execute the tick
  -h, --help                 Show this help
`


if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(QUEUE_RUN_USAGE)
  process.exit(0)
}
const opts = parseQueueRunArgs(argv, {
  strict: isMain,
  onUnknown: (a) => { process.stderr.write(`Unknown option: ${a}\n`); process.exit(2) }
})
const dispatchPolicy = opts['workspace-root']
  ? loadWorkspaceDispatchPolicy({ policyPath: opts['dispatch-policy-file'] || undefined, workspaceRoot: resolve(opts['workspace-root']) })
  : null

const fail = (msg) => { process.stderr.write(`swarm-queue-run: ${msg}\n`); process.exit(1) }

export function resolveQueueRunnerPaths({ stateDir: stateDirArg = null, queueDir: queueDirArg = null, quotaLedgerDir: quotaLedgerDirArg = null, env = process.env } = {}) {
  let stateDir = resolve(String(stateDirArg || statePaths(env).root))
  const requestedQueueDir = queueDirArg ? resolve(String(queueDirArg)) : null
  let stateDirCorrection = null
  const isQueueActivePath = basename(stateDir) === 'active' && basename(dirname(stateDir)) === 'queue'
  const isQueueRootPath = basename(stateDir) === 'queue'
  const queueArgConfirmsActivePath = requestedQueueDir === stateDir
  const queueArgConfirmsQueueRoot = requestedQueueDir === stateDir || requestedQueueDir === resolve(stateDir + '/active')
  if (isQueueActivePath && (!requestedQueueDir || queueArgConfirmsActivePath)) {
    const incorrect = stateDir
    stateDir = resolve(dirname(dirname(stateDir)))
    stateDirCorrection = { from: incorrect, to: stateDir, reason: 'state_dir_pointed_to_queue_active' }
  } else if (isQueueRootPath && (!requestedQueueDir || queueArgConfirmsQueueRoot)) {
    const incorrect = stateDir
    stateDir = resolve(dirname(stateDir))
    stateDirCorrection = { from: incorrect, to: stateDir, reason: 'state_dir_pointed_to_queue_directory' }
  }
  const paths = statePaths({ ...env, SWARM_STATE_DIR: stateDir })
  const queueDir = requestedQueueDir || paths.queueActiveDir
  const quotaLedgerDir = quotaLedgerDirArg ? resolve(String(quotaLedgerDirArg)) : paths.quotaLedgerDir
  return { stateDir, queueDir, quotaLedgerDir, registryPath: paths.sessionsRegistryPath, stateDirCorrection }
}

const resolvedRunnerPaths = resolveQueueRunnerPaths({ stateDir: opts['state-dir'] || null, queueDir: opts['queue-dir'] || null, quotaLedgerDir: opts['quota-ledger-dir'] || null })
const stateDir = resolvedRunnerPaths.stateDir
const stateEnv = { ...process.env, SWARM_STATE_DIR: stateDir }
const queueDir = resolvedRunnerPaths.queueDir
const quotaLedgerDir = resolvedRunnerPaths.quotaLedgerDir
const registryPath = opts.registry ? resolve(opts.registry) : resolvedRunnerPaths.registryPath

/** Verify an inherited quota-ledger lease before allowing a child runner to use it. */
export function resolveInheritedQuotaLedgerLease({ quotaLedgerDir, env = process.env } = {}) {
  const runId = String(env.SWARM_QUOTA_LEDGER_LEASE_PARENT || '').trim()
  if (!runId) return { ok: true, inherited: false, lock: null }
  const generation = Number(env.SWARM_QUOTA_LEDGER_LEASE_GENERATION)
  const pid = Number(env.SWARM_QUOTA_LEDGER_LEASE_PID)
  const lockPath = orchestratorLockPath(quotaLedgerDir, { resource: 'quota-ledger' })
  const lock = readOrchestratorLock(lockPath)
  const matches = Boolean(lock)
    && String(lock.runId) === runId
    && Number(lock.generation) === generation
    && Number(lock.pid) === pid
    && String(lock.resource) === 'quota-ledger'
  if (!matches) return { ok: false, inherited: true, reason: 'quota_ledger_parent_lease_mismatch', lockPath }
  return { ok: true, inherited: true, lock, lockPath }
}
// Resolve the wrapper relative to this script's own directory, not process.cwd():
// under `npm --workspace apps/api test` the cwd is apps/api, and a cwd-relative path
// would spawn a missing module (exit 1 "Cannot find module") that failure telemetry
// would honestly but wrongly classify as a provider real_failure.
const wrapper = opts.wrapper ? resolve(opts.wrapper) : resolve(dirname(fileURLToPath(import.meta.url)), 'swarm-run.mjs')

function readVerdictFile(path) {
  if (!path || !existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Run one bounded job. Returns { status, result, reason }. */
// SOLVE-005: a failed job must carry its provider's actual error, not a bare exit
// code — same CLI_OUTCOME_FAILED masking that #278 fixed in the relay.
export function buildFailureTelemetry(outcome) {
  // job_blocked means the wrapper refused before the CLI ever ran. Otherwise provider
  // errors may be carried in structured stdout JSON with empty stderr (notably Hermes).
  const stderr = String(outcome?.result?.stderr || '')
  const stdout = String(outcome?.result?.stdout || '')
  if (outcome?.status !== 'failed' || outcome?.reason === 'job_blocked' || (!stderr.trim() && !stdout.trim())) return {}
  const failureClass = classifyFailure({ exitCode: 1, stderr, stdout })
  const stderrTail = classifyFailureTail({ exitCode: 1, stderr, stdout })
  if (!failureClass) return {}
  return { failureClass, ...(stderrTail ? { stderrTail } : {}) }
}

/**
 * Resolve execution `--cwd` when `--repository` names an existing directory path
 * (including absolute paths and paths with spaces). Plain repository slugs such as
 * "multi-project-workspace" return null so existing behavior is preserved.
 */
export function resolveExecutionCwd(repository) {
  if (typeof repository !== 'string' || !repository.trim()) return null
  const looksLikePath = repository.startsWith('/') || repository.startsWith('./') || repository.startsWith('../') || repository.includes('/')
  if (!looksLikePath) return null
  const resolved = resolve(repository)
  try {
    return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

/**
 * Resolve the canonical execution cwd for a task repository pin, including bare
 * slugs (`stridectl` -> `$SWARM_REPOS_ROOT/stridectl` or the matching checkout).
 * Returns null when the pin cannot be proven to be a directory.
 */
export function resolveRepositoryExecutionCwd(repository) {
  return resolveRepositoryRoot({ repository }) || resolveExecutionCwd(repository)
}

/** Install SIGINT/SIGTERM cleanup only for a lease owned by this process. */
export function installOwnedLeaseSignalCleanup({ processRef = process, release, inherited = false, exitCode = 130 } = {}) {
  if (inherited || typeof release !== 'function') return () => {}
  let handled = false
  const cleanup = () => {
    if (handled) return
    handled = true
    try { release() } finally { processRef.exit(exitCode) }
  }
  processRef.on('SIGINT', cleanup)
  processRef.on('SIGTERM', cleanup)
  return () => {
    processRef.removeListener('SIGINT', cleanup)
    processRef.removeListener('SIGTERM', cleanup)
  }
}

const SIBLING_POOL_TO_CLI = Object.freeze({
  'openai-codex': 'codex',
  'codex-exec': 'codex',
  'github-copilot': 'copilot',
  'mistral-vibe': 'vibe'
})

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function resolveSiblingCli({ explicitCli, task = {}, registrySession = null } = {}) {
  const sibling = nonEmptyString(task.sibling)
  const explicit = nonEmptyString(explicitCli)
  if (explicit) return explicit

  const taskCli = nonEmptyString(task.cli) || nonEmptyString(task.pinned?.cli)
  if (taskCli) return taskCli
  if (sibling && !SIBLING_POOL_TO_CLI[sibling]) return sibling

  for (const candidate of [registrySession?.cli, registrySession?.agent, registrySession?.provider]) {
    const value = nonEmptyString(candidate)
    if (value) return SIBLING_POOL_TO_CLI[value] || value
  }

  const poolCandidates = [
    sibling,
    task.quotaPool,
    task.pool,
    task.pinned?.quotaPool,
    registrySession?.quotaPool,
    registrySession?.pool
  ]
  for (const candidate of poolCandidates) {
    const pool = nonEmptyString(candidate)
    if (pool && SIBLING_POOL_TO_CLI[pool]) return SIBLING_POOL_TO_CLI[pool]
  }
  return 'opencode'
}

// SOLVE-005: runId of the orchestrator lease this runner holds (set in main, null
// when inherited or dry-run); spawned wrappers inherit it instead of re-acquiring.
let activeOrchestratorLeaseRunId = null

function runJob({ job, task, ctx }) {
  return new Promise((resolvePromise) => {
    if (job.type === 'review') {
      // Review/merge approval is performed at the integration boundary.
      return resolvePromise({ status: 'skipped', reason: 'review_reserved_for_integration_gate', result: { mergeAllowed: false } })
    }

    // Per-task repository wins over the tick-wide --repository: queue tasks target
    // different repos (e.g. multi-project-workspace vs agents), and the repository
    // feeds both the wrapper's idempotency key and the build execution cwd.
    const repoArg = task.repository || task.provenance?.repository || task.evidence?.repository || (process.env.SWARM_GLOBAL_DISPATCH === '1' ? null : (opts.repository || 'multi-project-workspace'))
    if (!repoArg) return resolvePromise({ status: 'blocked', reason: 'repository_pin_required_for_workspace_dispatch' })
    const execCwd = job.type === 'build' && dispatchPolicy ? (task.worktree || (opts['dry-run'] ? resolveRepositoryExecutionCwd(repoArg) : null)) : resolveRepositoryExecutionCwd(repoArg)
    if (job.type === 'build' && !execCwd) return resolvePromise({ status: 'blocked', reason: 'task_worktree_required_for_build' })
    const args = [
      wrapper,
      '--session-policy', 'pinned',
      '--work-item', task.taskId,
      '--repository', repoArg,
      ...(execCwd ? ['--cwd', execCwd] : []),
      ...(job.type === 'build' && dispatchPolicy && task.worktree ? ['--worktree', task.worktree] : []),
      '--state-dir', stateDir,
      '--json'
    ]
    if (registryPath) args.push('--registry', registryPath)
    // Preserve the task's explicit quota-pool attribution through the queue wrapper.
    // Without this, swarm-run re-derives by role and can route a pinned session via
    // another role's pool (e.g. planner -> Mistral Vibe), defeating the task pin.
    const quotaPool = opts['quota-pool'] || task.pinned?.quotaPool || null
    if (quotaPool) args.push('--quota-pool', quotaPool)
    if (job.type === 'plan') {
      args.push('--plan-only', '--plan-cli', ctx.cli, '--plan-prompt', formatPlanPrompt(task.taskId, ctx.prompt, { task }))
      if (ctx.model) args.push('--plan-model', ctx.model)
      if (ctx.sessionId) args.push('--plan-session', ctx.sessionId)
      if (ctx.provider) args.push('--plan-provider', ctx.provider)
    } else if (job.type === 'replan') {
      // Replan recovery: re-run the plan gate with the rejection feedback folded into
      // the scope so the revised plan addresses why the prior plan was rejected.
      const replanScope = [
        ctx.prompt,
        `PRIOR PLAN REJECTED by review${job.reason ? ` — reason: ${job.reason}` : ''}.`,
        'Produce a REVISED plan that addresses this feedback and stays grounded in the task scope above.'
      ].filter(Boolean).join(' ')
      args.push('--plan-only', '--plan-cli', ctx.cli, '--plan-prompt', formatPlanPrompt(task.taskId, replanScope, { task }))
      if (ctx.model) args.push('--plan-model', ctx.model)
      if (ctx.sessionId) args.push('--plan-session', ctx.sessionId)
      if (ctx.provider) args.push('--plan-provider', ctx.provider)
    } else if (job.type === 'build') {
      const planJob = Array.isArray(task.jobs) ? task.jobs.find((j) => j.type === 'plan' && (j.result?.planArtifact?.path || j.result?.planArtifactPath)) : null
      // Single-gate dispatch: without --gate build the wrapper also evaluates the plan
      // gate (missing --plan-* inputs -> blocked) and runs the build CLI as a side
      // effect while the overall wrapper still exits 2 (job_blocked).
      args.push('--gate', 'build', '--build-cli', ctx.cli, '--build-prompt', formatBuildPrompt(task.taskId, ctx.prompt, { task, planArtifactPath: planJob?.result?.planArtifact?.path || planJob?.result?.planArtifactPath || null }))
      if (ctx.model) args.push('--build-model', ctx.model)
      if (ctx.sessionId) args.push('--build-session', ctx.sessionId)
      if (ctx.provider) args.push('--build-provider', ctx.provider)
    } else if (job.type === 'publish') {
      if (!opts['allow-publish']) {
        return resolvePromise({ status: 'skipped', reason: 'publish_requires_operator_authorization' })
      }
    }
    if (opts['allow-publish']) args.push('--allow-publish')
    if (opts['dry-run']) args.push('--dry-run')
    else args.push('--execute')

    const child = spawn(process.execPath, args, {
      cwd: execCwd || process.cwd(),
      detached: true, // own process group, so a timeout can reap the whole CLI tree
      stdio: ['ignore', 'pipe', 'pipe'],
      // SOLVE-005: the wrapper must inherit the parent's orchestrator lease instead
      // of re-acquiring it (self-deadlock), mirroring the overnight->queue-run chain.
      env: { ...stateEnv, SWARM_ORCHESTRATOR_LEASE_PARENT: activeOrchestratorLeaseRunId || process.env.SWARM_ORCHESTRATOR_LEASE_PARENT || '' }
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const jobTimeoutMs = job.timeoutMs || DEFAULT_JOB_TIMEOUT_MS[job.type] || 180000
    const killTree = (signal) => {
      if (!child.pid) return
      try { process.kill(-child.pid, signal); return } catch {}
      try { child.kill(signal) } catch {}
    }
    const finish = (status, reason) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const resultObj = { stdout: stdout.slice(-4000), stderr: stderr.slice(-2000) }
      let finalStatus = status
      let finalReason = reason
      if ((job.type === 'plan' || job.type === 'replan') && status === 'done' && !opts['dry-run']) {
        const persisted = persistPlanArtifact({ queueDir, taskId: task.taskId, rawStdout: stdout })
        if (!persisted.ok) {
          finalStatus = 'failed'
          finalReason = `plan_artifact_persistence_failed:${persisted.reason}`
        } else {
          resultObj.planArtifact = {
            path: persisted.path,
            byteCount: persisted.byteCount,
            sha256: persisted.sha256
          }
        }
      }
      resolvePromise({ status: finalStatus, result: resultObj, reason: finalReason })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      const hardKill = setTimeout(() => killTree('SIGKILL'), 5000)
      const giveUp = setTimeout(() => {
        clearTimeout(hardKill)
        finish('failed', `job_timeout:${jobTimeoutMs}`)
      }, 6000)
      child.once('close', () => {
        clearTimeout(hardKill)
        clearTimeout(giveUp)
      })
    }, jobTimeoutMs)
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', (err) => finish('failed', `spawn_error:${err.message}`))
    child.on('close', (code) => {
      if (timedOut) return finish('failed', `job_timeout:${jobTimeoutMs}`)
      if (code === 0) return finish('done', null)
      if (code === 3) return finish('failed', 'job_deferred')
      if (code === 2) return finish('failed', 'job_blocked')
      finish('failed', `exit_${code}`)
    })
  })
}

export function selectGovernedTask(tasks, { taskId = null, lastUsedByPool = {}, includeReview = false, dispatchPolicyContext = null } = {}) {
  const explicitId = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : null
  const sourceTasks = Array.isArray(tasks) ? tasks : []
  if (!explicitId) {
    const filtered = dispatchPolicyContext
      ? filterWorkspaceDispatchTasks(sourceTasks, { ...dispatchPolicyContext, includeReview })
      : { eligible: sourceTasks, blocked: [] }
    const task = selectNextTask(filtered.eligible, { lastUsedByPool, includeReview })
    return { ok: true, task, explicit: false, policyBlocked: filtered.blocked }
  }
  const found = sourceTasks.find((t) => t && t.taskId === explicitId)
  if (!found) {
    return { ok: false, task: null, explicit: true, reason: 'task_not_found', taskId: explicitId }
  }
  const terminalOrBlocked = new Set(['done', 'closed', 'archived', 'parked', 'failed', 'ready_to_publish', 'waiting_remote', 'cancelled'])
  if (terminalOrBlocked.has(found.state) || !nextPendingJob(found)) {
    return { ok: false, task: null, explicit: true, reason: 'task_not_eligible', taskId: explicitId, state: found.state || null }
  }
  if (dispatchPolicyContext) {
    const decision = evaluateWorkspaceDispatchPolicy(found, dispatchPolicyContext)
    if (!decision.eligible) {
      return { ok: false, task: null, explicit: true, reason: 'workspace_dispatch_policy_blocked', policyDecision: decision, taskId: explicitId }
    }
    return { ok: true, task: decision.task, explicit: true, policyDecision: decision }
  }
  return { ok: true, task: found, explicit: true }
}

function isValidIsoTimestamp(value) {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value))
}

export function checkExecutionAuthorizationGate(task, { dryRun = false } = {}) {
  if (!isGovernanceOnlyTask(task)) return { ok: true, gated: false }
  if (task.executionAuthorized === true) return { ok: true, gated: false }
  if (dryRun) return { ok: true, gated: false, dryRun: true }
  return {
    ok: false,
    gated: true,
    reason: 'execution_not_authorized',
    taskId: task?.taskId || null,
    source: task?.source || null
  }
}

export function checkPlanReviewGate(task, job) {
  if (!job || job.type !== 'build') return { ok: true, gated: false }
  const planJob = (task?.jobs || []).find((j) => j && j.type === 'plan')
  if (!planJob) return { ok: true, gated: false, source: 'no_plan_stage' }
  if (planJob.status !== 'done') {
    return { ok: false, gated: true, reason: 'plan_job_not_done', taskId: task.taskId, planStatus: planJob.status || null }
  }
  return { ok: true, gated: false, source: 'completed_plan' }
}

async function main() {
  // AUTH-001 and the shared orchestrator lease must fence every mutating tick
  // before the verdict inbox can consume, reject, move, or apply operator files.
  // Dry-run remains a read-only preview and therefore takes neither gate nor lease.
  let orchLease = null
  const parentLeaseRunId = process.env.SWARM_ORCHESTRATOR_LEASE_PARENT || null
  const orchRunId = `queue-run-${process.pid}-${Date.now()}`
  const releaseOrchestrator = () => {
    if (!orchLease) return
    try {
      releaseOrchestratorLock({
        stateDir, runId: orchRunId, generation: orchLease.lock.generation, resource: 'orchestrator'
      })
    } catch { /* already released */ }
    orchLease = null
  }

  if (!opts['dry-run']) {
    const authGate = entrypointAuthorizationGate({ actorId: process.env.SWARM_ACTOR_ID || null, actionClass: 'mutate', resource: '/orchestrator', env: stateEnv })
    if (!authGate.authorized) {
      process.stderr.write(`auth denied: ${authGate.reason} actor=${authGate.actorId}\n`)
      process.exit(4)
    }

    if (parentLeaseRunId) {
      const lockPath = orchestratorLockPath(stateDir, { resource: 'orchestrator' })
      const inheritedLock = readOrchestratorLock(lockPath)
      const expiryMs = Number.isFinite(Number(inheritedLock?.expiresAtMs))
        ? Number(inheritedLock.expiresAtMs)
        : Date.parse(inheritedLock?.expiresAt || '')
      let parentAlive = false
      if (Number.isInteger(Number(inheritedLock?.pid)) && Number(inheritedLock.pid) > 0) {
        try {
          process.kill(Number(inheritedLock.pid), 0)
          parentAlive = true
        } catch (err) {
          parentAlive = String(err?.code) === 'EPERM'
        }
      }
      const inheritedLeaseValid = Boolean(inheritedLock)
        && String(inheritedLock.runId) === String(parentLeaseRunId)
        && String(inheritedLock.resource) === 'orchestrator'
        && Number.isFinite(expiryMs)
        && Date.now() <= expiryMs
        && parentAlive
      if (!inheritedLeaseValid) {
        const result = {
          tick: 'deferred_orchestrator_lease',
          resource: 'orchestrator',
          reason: 'orchestrator_parent_lease_mismatch',
          runId: parentLeaseRunId,
          lockPath
        }
        if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        else process.stderr.write('swarm-queue-run: orchestrator_parent_lease_mismatch\n')
        process.exit(3)
      }
    } else {
      const orchRes = acquireOrchestratorLock({
        stateDir,
        runId: orchRunId,
        resource: 'orchestrator',
        holder: 'swarm-queue-run',
        auditDir: stateDir
      })
      if (!orchRes.ok) {
        if (opts.json) {
          process.stdout.write(`${JSON.stringify({ tick: 'deferred_orchestrator_lease', resource: 'orchestrator', reason: orchRes.reason, holder: orchRes.holder, runId: orchRes.runId }, null, 2)}\n`)
        } else {
          process.stderr.write(`swarm-queue-run: ${orchRes.reason}: orchestrator held by ${orchRes.holder}\n`)
        }
        process.exit(3)
      }
      orchLease = orchRes
      activeOrchestratorLeaseRunId = orchRunId
    }

    if (orchLease) {
      process.on('exit', releaseOrchestrator)
      installOwnedLeaseSignalCleanup({ processRef: process, release: releaseOrchestrator })
    }
  }

  // SWARM-DISPATCH-RULES-HARDENING-001 rule 5: apply operator verdicts queued in
  // the inbox between ticks before selecting work. A verdict for a task with a live
  // job stays queued (deferred) instead of forcing the operator to retry manually.
  try {
    const drain = drainVerdictInbox({
      stateDir,
      queueDir,
      dir: opts['verdict-inbox'] ? resolve(opts['verdict-inbox']) : null,
      apply: !opts['dry-run']
    })
    if (drain.deferred > 0 || drain.rejected > 0) {
      process.stderr.write(`swarm-queue-run: verdict inbox applied=${drain.applied} deferred=${drain.deferred} rejected=${drain.rejected}\n`)
    }
  } catch (err) {
    process.stderr.write(`swarm-queue-run: verdict inbox warn: ${err?.message || err}\n`)
  }

  const tasks = readQueue(queueDir)
  const lastUsedByPool = {}
  for (const t of tasks) {
    const pool = pinnedQuotaPoolOf(t)
    if (pool) {
      lastUsedByPool[pool] = Math.max(lastUsedByPool[pool] || 0, t.queue?.revision || 0)
    }
  }
  const selection = selectGovernedTask(tasks, {
    taskId: opts['task-id'] || null,
    lastUsedByPool,
    includeReview: Boolean(opts['verdict-file']),
    ...(dispatchPolicy ? { dispatchPolicyContext: { policy: dispatchPolicy.policy, workspaceRoot: dispatchPolicy.workspaceRoot } } : {})
  })
  if (!selection.ok) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'selection_rejected', ...selection }, null, 2)}\n`)
    else process.stderr.write(`swarm-queue-run: ${selection.reason} (${selection.taskId})\n`)
    return process.exit(2)
  }
  let task = selection.task
  if (!task) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'idle', stats: queueStats(queueDir), paths: { stateRoot: stateDir, queueDir, quotaLedgerDir, correction: resolvedRunnerPaths.stateDirCorrection } }, null, 2)}\n`)
    else process.stdout.write('queue: idle\n')
    return process.exit(0)
  }

  const job = nextPendingJob(task)
  if (!job) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'awaiting_review', taskId: task.taskId }, null, 2)}\n`)
    return process.exit(0)
  }

  const execAuthGate = checkExecutionAuthorizationGate(task, { dryRun: Boolean(opts['dry-run']) })
  if (!execAuthGate.ok) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'execution_not_authorized', ...execAuthGate }, null, 2)}\n`)
    else process.stderr.write(`swarm-queue-run: ${execAuthGate.reason} (${task.taskId})\n`)
    return process.exit(2)
  }

  const planGate = checkPlanReviewGate(task, job)
  if (!planGate.ok) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'plan_review_blocked', ...planGate }, null, 2)}\n`)
    else process.stderr.write(`swarm-queue-run: ${planGate.reason} (${task.taskId})\n`)
    return process.exit(2)
  }
  if (planGate.recorded && !opts['dry-run']) {
    writeTask(queueDir, task)
  }

  // Reversible worker edits always run in a dedicated persistent task worktree.
  // The primary checkout is never the build cwd. Worktree identity is recorded
  // with queue CAS so retries resume the same branch rather than losing edits.
  if (!opts['dry-run'] && job.type === 'build' && dispatchPolicy) {
    const repoArg = task.repository || task.provenance?.repository || task.evidence?.repository
    if (!repoArg) {
      process.stderr.write('swarm-queue-run: repository_pin_required_for_workspace_dispatch (' + task.taskId + ')\n')
      process.exit(2)
    }
    try {
      const worktree = ensureTaskWorktree({
        repository: repoArg,
        taskId: task.taskId,
        workspaceRoot: dispatchPolicy?.workspaceRoot || DEFAULT_WORKSPACE_ROOT,
        existingWorktree: task.worktree || null,
        existingBranch: task.worktreeBranch || null
      })
      if (task.worktree && task.worktree !== worktree.path) throw new Error('task_worktree_path_mismatch')
      if (task.worktreeBranch && task.worktreeBranch !== worktree.branch) throw new Error('task_worktree_branch_mismatch')
      if (task.worktree !== worktree.path || task.worktreeBranch !== worktree.branch || !task.worktreeBaseCommit) {
        task = writeTask(queueDir, {
          ...task,
          worktree: worktree.path,
          worktreeBranch: worktree.branch,
          worktreeBaseCommit: task.worktreeBaseCommit || worktree.baseCommit,
          worktreePreparedAt: task.worktreePreparedAt || new Date().toISOString()
        }, { expectedRevision: task.queue?.revision ?? null })
      }
    } catch (error) {
      const result = { tick: 'task_worktree_blocked', taskId: task.taskId, job: job.id, reason: error?.message || String(error) }
      if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      else process.stderr.write('swarm-queue-run: task worktree blocked (' + result.reason + ')\\n')
      process.exit(2)
    }
  }

  // Legacy single-repository mode keeps its exact pinned-repository cwd check.
  // Workspace-wide mode uses the stricter linked-worktree gate above.
  if (!opts['dry-run'] && job.type === 'build' && !dispatchPolicy) {
    const repoArg = task.repository || task.provenance?.repository || task.evidence?.repository || opts.repository || 'multi-project-workspace'
    const execCwd = resolveRepositoryExecutionCwd(repoArg)
    const cwdGate = checkExecutionCwdGate({ repository: repoArg, cwd: execCwd || process.cwd() })
    if (!cwdGate.ok) {
      const result = { tick: 'pre_build_cwd_gate_blocked', taskId: task.taskId, job: job.id, reason: 'pre_build_cwd_gate:' + cwdGate.reason, expectedRoot: cwdGate.expectedRoot, actualCwd: cwdGate.actualCwd }
      if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      else process.stderr.write('swarm-queue-run: pre-build cwd gate blocked (' + cwdGate.reason + ') for ' + task.taskId + '\n')
      process.exit(2)
    }
  }

  // Reap runs/slots left behind by dead pids before taking the bounded job lease.
  // Reap the SAME lease store the spawned wrapper uses (--state-dir = stateDir);
  // reaping resolveDispatchStateDir(env) here would miss orphaned runs whenever
  // the wrapper's lease store is the swarm state root (the overnight path).
  const leaseStateDir = stateDir
  try {
    if (!opts['dry-run']) createLeaseStore({ stateDir: leaseStateDir }).reap()
  } catch (err) {
    process.stderr.write(`swarm-queue-run: reap warn: ${err?.message || err}\n`)
  }

  // #216: this runner mutates the job queue and drives pool spend, so it must hold the
  // quota-ledger lease for the duration of the bounded job. A live holder fails closed.
  const inheritedLedger = opts['dry-run']
    ? { ok: true, inherited: true, dryRun: true, lock: null }
    : resolveInheritedQuotaLedgerLease({ quotaLedgerDir })
  const ledgerRunId = inheritedLedger.inherited
    ? String(process.env.SWARM_QUOTA_LEDGER_LEASE_PARENT || '')
    : 'queue-run-' + process.pid + '-' + Date.now()
  const ledgerRes = opts['dry-run']
    ? inheritedLedger
    : inheritedLedger.inherited
      ? inheritedLedger
      : acquireOrchestratorLock({
        stateDir: quotaLedgerDir,
        runId: ledgerRunId,
        resource: 'quota-ledger',
        holder: 'swarm-queue-run',
        auditDir: stateDir
      })
  if (!ledgerRes.ok) {
    releaseOrchestrator()
    if (opts.json) {
      process.stdout.write(JSON.stringify({ tick: 'deferred_orchestrator_lease', resource: 'quota-ledger', reason: ledgerRes.reason, holder: ledgerRes.holder || null, runId: ledgerRes.runId || null, lockPath: ledgerRes.lockPath || null }, null, 2) + '\n')
    } else {
      process.stderr.write('swarm-queue-run: ' + ledgerRes.reason + ': quota-ledger\n')
    }
    process.exit(3)
  }
  const releaseLedger = () => {
    if (ledgerRes.inherited) return
    try {
      releaseOrchestratorLock({
        stateDir: quotaLedgerDir, runId: ledgerRunId, generation: ledgerRes.lock.generation, resource: 'quota-ledger'
      })
    } catch { /* already released */ }
  }
  if (!ledgerRes.inherited) {
    process.on('exit', releaseLedger)
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { releaseLedger(); process.exit(130) })
  }

  const sessionId = opts.session || task.pinned?.sessionId || null
  const requestedQuotaPool = opts['quota-pool'] || task.pinned?.quotaPool || null
  let regSession = null
  let poolSession = null
  if (registryPath && existsSync(registryPath) && (sessionId || (requestedQuotaPool && !task.pinned?.cli))) {
    try {
      const reg = JSON.parse(readFileSync(registryPath, 'utf8'))
      const sessions = Array.isArray(reg?.sessions) ? reg.sessions : []
      if (sessionId) regSession = sessions.find((s) => s && s.sessionId === sessionId) || null
      if (requestedQuotaPool && !task.pinned?.cli) {
        const poolMatches = sessions.filter((s) => s && s.quotaPool === requestedQuotaPool && s.cli && s.provider && s.model)
        poolSession = poolMatches.find((s) => s.status === 'active')
          || poolMatches.find((s) => s.status === 'standby' || s.status === 'idle')
          || poolMatches.find((s) => !['exhausted', 'retired', 'interrupted'].includes(s.status))
          || null
      }
    } catch {}
  }
  const effectivePinned = (task.pinned || poolSession || requestedQuotaPool)
    ? {
        ...(poolSession ? { cli: poolSession.cli, provider: poolSession.provider, model: poolSession.model, quotaPool: poolSession.quotaPool } : {}),
        ...(task.pinned || {}),
        ...(opts.cli ? { cli: opts.cli } : {}),
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(requestedQuotaPool ? { quotaPool: requestedQuotaPool } : {})
      }
    : null
  const effectiveTask = effectivePinned ? { ...task, pinned: effectivePinned } : task
  const ctx = {
    cli: resolveSiblingCli({ explicitCli: opts.cli, task: effectiveTask, registrySession: regSession }),
    model: opts.model || effectivePinned?.model || (sessionId ? null : 'opencode/deepseek-v4.1-flash-free'),
    sessionId,
    provider: opts.provider || effectivePinned?.provider || regSession?.provider || 'opencode',
    prompt: opts.prompt || task.summary || task.intent?.objective || task.objective || task.title || ''
  }

  // SCHED-C-321 increment 3: simulation-gated admission for declared mutation
  // plans. A task that carries mutationPlan {steps, testCmd} must pass the
  // increment-2 sandbox simulation before its live mutating build job runs;
  // a failed/timeout simulation is fail-closed (job skipped as deferred_sim_fail,
  // the real tree is never touched). Tasks without a declared plan admit as
  // before. SP-009 score order is already the selection path (selectNextTask).
  // Live-marker is the runner's own convention: absence of --dry-run means the
  // job will really run (overnight's queue-runner child passes neither flag).
  let simTelemetry = {}
  if (job.type === 'build' && task.mutationPlan && !opts['dry-run']) {
    const { simulateTaskPlan } = await import('./task-plan-sandbox.mjs')
    const repoDir = resolve(task.repository || task.provenance?.repository || opts.repository || process.cwd())
    const sim = simulateTaskPlan({
      steps: Array.isArray(task.mutationPlan.steps) ? task.mutationPlan.steps : [],
      testCmd: task.mutationPlan.testCmd,
      repoDir,
      timeoutMs: Number(task.mutationPlan.timeoutMs) || 120000
    })
    simTelemetry = { simOk: sim.ok, simScore: sim.score, simLatencyMs: sim.latencyMs, simNotes: sim.notes }
    if (!sim.ok) {
      const now = new Date().toISOString()
      const next = completeJob(task, job.id, {
        status: 'skipped',
        result: { ...simTelemetry, simulation: 'task-plan-archive' },
        reason: `deferred_sim_fail:${sim.notes}`,
        state: task.state
      })
      writeTask(queueDir, next, { expectedRevision: task.queue?.revision ?? null })
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ tick: 'job', taskId: task.taskId, job: job.id, type: job.type, status: 'skipped', reason: `deferred_sim_fail:${sim.notes}`, ...simTelemetry, state: next.state, revision: next.queue.revision }, null, 2)}\n`)
      } else {
        process.stdout.write(`${task.taskId} ${job.type} -> skipped (deferred_sim_fail:${sim.notes}) [${next.state}]\n`)
      }
      return process.exit(0)
    }
  }

  // Mandatory readiness gate: provider work is forbidden until the exact pinned
  // CLI/session/provider/model/pool and workspace have current, consistent evidence.
  // Orchestrator/quota leases fence this decision; no child process or queue result
  // write occurs when blocked. Local mutation-plan simulation runs first.
  if (!opts['dry-run'] && !['review', 'publish'].includes(job.type)) {
    const readiness = collectSwarmReadiness({
      task: effectiveTask,
      rootDir: job.type === 'build' && dispatchPolicy ? task.worktree : (resolveRepositoryExecutionCwd(task.repository || task.provenance?.repository || task.evidence?.repository || opts.repository || (process.env.SWARM_GLOBAL_DISPATCH === '1' ? '' : 'multi-project-workspace')) || process.cwd()),
      env: stateEnv,
      registryPath,
      allowProviderBootstrap: job.type === 'plan'
    })
    if (!readiness.dispatchEligible) {
      const deferral = classifyReadinessDeferral(readiness)
      if (deferral.deferrable) {
        const result = {
          tick: 'pool_deferred',
          status: 'pool_deferred',
          taskId: task.taskId,
          pool: deferral.pool || requestedQuotaPool || null,
          reason: 'pool_deferred',
          causes: deferral.causes,
          verdict: readiness.verdict,
          paths: { stateRoot: stateDir, queueDir, quotaLedgerDir, correction: resolvedRunnerPaths.stateDirCorrection },
          ...simTelemetry,
          readiness
        }
        if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        else process.stderr.write(`swarm-queue-run: pool deferred (${deferral.pool || 'unknown'}): ${deferral.causes.join(', ')}\n`)
        process.exit(6)
      }
      const result = { tick: 'readiness_blocked', taskId: task.taskId, reason: 'readiness_gate_blocked', verdict: readiness.verdict, paths: { stateRoot: stateDir, queueDir, quotaLedgerDir, correction: resolvedRunnerPaths.stateDirCorrection }, ...simTelemetry, readiness }
      if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      else process.stderr.write(`swarm-queue-run: dispatch blocked by readiness gate (${readiness.blockedCount} critical checks)\n`)
      process.exit(5)
    }
  }

  const jobStartedAtMs = Date.now()
  let outcome
  try {
    outcome = await runJob({ job, task, ctx })
  } finally {
    releaseLedger()
  }

  // Case resolution (harvest-verified-artifact): if a plan job timed out after writing a fresh,
  // valid checkpoint plan (>=200 bytes and mtime >= jobStartedAtMs), harvest it.
  if (outcome.status === 'failed' && String(outcome.reason || '').startsWith('job_timeout:') && job.type === 'plan') {
    const planDoc = resolve(process.cwd(), 'docs/checkpoints', `${task.taskId.toUpperCase()}-plan.md`)
    const check = shouldHarvestTimeoutArtifact({ planDocPath: planDoc, jobStartedAtMs, minBytes: 200 })
    if (check.harvest) {
      outcome = {
        status: 'done',
        reason: 'harvested_post_timeout_artifact',
        result: { ...outcome.result, harvestedArtifact: planDoc, harvestedBytes: check.bytes }
      }
    }
  }

  // SOLVE-005: a failed job must carry its provider's actual error, not a bare exit
  // code — same CLI_OUTCOME_FAILED masking that #278 fixed in the relay.
  const failureTelemetry = buildFailureTelemetry(outcome)

  let next = task
  if (outcome.status === 'done') {
    const state = (job.type === 'plan' || job.type === 'replan') ? 'review_plan' : job.type === 'build' ? 'ready_to_publish' : task.state
    next = completeJob(task, job.id, { status: 'done', result: outcome.result, state })
    if (job.type === 'build') {
      next = { ...next, jobs: next.jobs.map((entry) => entry.type === 'review' && entry.status === 'pending'
        ? { ...entry, status: 'skipped', reason: 'review_reserved_for_integration_gate', result: { mergeAllowed: false } }
        : entry) }
    }
  } else if (outcome.status === 'pending') {
    next = { ...task, state: task.state }
  } else if (outcome.status === 'skipped') {
    next = completeJob(task, job.id, { status: 'skipped', result: outcome.result, reason: outcome.reason, state: 'ready_to_publish' })
  } else {
    next = completeJob(task, job.id, { status: 'failed', result: outcome.result, reason: outcome.reason, state: 'parked' })
  }

  const written = opts['dry-run']
    ? { ...task, state: task.state, queue: task.queue }
    : writeTask(queueDir, next, { expectedRevision: task.queue?.revision ?? null })

  // Registry sync (Plan->Build->Review->Publish tracking): best-effort, fail-open.
  const registrySyncEnabled = opts['no-registry-sync'] !== true && opts['registry-sync'] !== false
  let registrySyncStatus = 'skipped'
  if (registrySyncEnabled && !opts['dry-run'] && task?.taskId) {
    try {
      const trioScript = resolve(new URL('./swarm-trio.mjs', import.meta.url).pathname)
      const verdict = outcome.status === 'failed' ? 'failed' : 'passed'
      const child = spawnSync(process.execPath, [trioScript, 'verify', task.taskId, '--verdict', verdict, '--apply', '--json'], { encoding: 'utf8', timeout: 30_000 })
      registrySyncStatus = child.status === 0 ? 'ok' : 'failed'
      if (child.status !== 0) process.stderr.write(`registry-sync: ${String(child.stderr || '').trim().slice(0,200)}\n`)
      try {
        const auditPath = (opts['state-dir'] || '.') + '/registry-events.jsonl'
        appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), taskId: task.taskId, verdict, status: registrySyncStatus }) + '\n')
      } catch {}
    } catch (e) { registrySyncStatus = 'error'; process.stderr.write(`registry-sync error: ${e.message}\n`) }
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ tick: 'job', taskId: task.taskId, job: job.id, type: job.type, status: outcome.status, reason: outcome.reason, priority: task.priority || null, sp009Score: Math.round(Number(scoreTask(task)) * 100) / 100, paths: { stateRoot: stateDir, queueDir, quotaLedgerDir, correction: resolvedRunnerPaths.stateDirCorrection }, ...failureTelemetry, ...simTelemetry, state: written.state, revision: written.queue.revision, registrySyncStatus }, null, 2)}\n`)
  } else {
    process.stdout.write(`${task.taskId} ${job.type} -> ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''} [${written.state}]\n`)
  }
  process.exit(outcome.status === 'failed' ? 1 : 0)
}

if (isMain) {
  if (dispatchPolicy && !dispatchPolicy.ok) {
    process.stderr.write(`workspace dispatch policy unavailable: ${dispatchPolicy.reason}\n`)
    process.exit(4)
  }
  main()
}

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
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statePaths } from './swarm-state-paths.mjs'
import { spawn } from 'node:child_process'
import {
  readQueue,
  readTask,
  writeTask,
  nextPendingJob,
  completeJob,
  selectNextTask,
  applyVerdict,
  queueStats,
  DEFAULT_JOB_TIMEOUT_MS,
  shouldHarvestTimeoutArtifact
} from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { evaluateFiveHourCap } from '../apps/api/src/toolchain/dispatch/burn-rate-pacer.js'
import { formatPlanPrompt, formatBuildPrompt, persistPlanArtifact } from '../apps/api/src/toolchain/dispatch/overnight-supervisor.js'
import { scoreTask } from '../apps/api/src/toolchain/dispatch/task-prioritizer.js'
import { createLeaseStore } from '../apps/api/src/toolchain/dispatch/lease-store.js'
import { acquireOrchestratorLock, releaseOrchestratorLock } from './swarm-orchestrator-lock.mjs'
import { classifyFailure, classifyFailureTail } from './swarm-relay.mjs'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'

const argv = process.argv.slice(2)
const opts = {}
const boolFlags = new Set(['json', 'dry-run', 'allow-publish', 'once', 'execute'])
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (!a.startsWith('--')) continue
  const name = a.slice(2)
  if (boolFlags.has(name)) opts[name] = true
  else opts[name] = argv[++i]
}
const fail = (msg) => { process.stderr.write(`swarm-queue-run: ${msg}\n`); process.exit(1) }

// Importing the module (tests use buildFailureTelemetry) must not exit on missing args.
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
const queueDir = opts['queue-dir'] ? resolve(opts['queue-dir']) : null
if (isMain && !queueDir) queueDir = statePaths(process.env).queueDir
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
  // job_blocked means the wrapper refused before the CLI ever ran — any stderr is
  // the gate's own message, not provider evidence, so no failureClass is fabricated.
  if (outcome?.status !== 'failed' || outcome?.reason === 'job_blocked' || !outcome?.result?.stderr) return {}
  const failureClass = classifyFailure({ exitCode: 1, stderr: outcome.result.stderr || '', stdout: outcome.result.stdout || '' })
  const stderrTail = classifyFailureTail({ exitCode: 1, stderr: outcome.result.stderr || '', stdout: outcome.result.stdout || '' })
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
      // Review is executed by the Parent between ticks, not by this runner.
      const verdict = readVerdictFile(opts['verdict-file'])
      if (!verdict || !['ACCEPT', 'REJECT'].includes(String(verdict.verdict || '').toUpperCase())) {
        return resolvePromise({ status: 'pending', reason: 'awaiting_review' })
      }
      return resolvePromise({ status: 'done', result: { verdict: String(verdict.verdict).toUpperCase(), reason: verdict.reason ?? null, reviewedAt: verdict.reviewedAt ?? null } })
    }

    const repoArg = opts.repository || 'multi-project-workspace'
    const execCwd = resolveExecutionCwd(opts.repository)
    const args = [
      wrapper,
      '--session-policy', 'pinned',
      '--work-item', task.taskId,
      '--repository', repoArg,
      ...(execCwd ? ['--cwd', execCwd] : []),
      '--state-dir', opts['state-dir'] || queueDir,
      '--json'
    ]
    if (opts.registry) args.push('--registry', resolve(opts.registry))
    if (job.type === 'plan') {
      args.push('--plan-only', '--plan-cli', ctx.cli, '--plan-prompt', formatPlanPrompt(task.taskId, ctx.prompt, { task }))
      if (ctx.model) args.push('--plan-model', ctx.model)
      if (ctx.sessionId) args.push('--plan-session', ctx.sessionId)
      if (ctx.provider) args.push('--plan-provider', ctx.provider)
    } else if (job.type === 'build') {
      const planJob = Array.isArray(task.jobs) ? task.jobs.find((j) => j.type === 'plan' && j.result?.planArtifactPath) : null
      args.push('--build-cli', ctx.cli, '--build-prompt', formatBuildPrompt(task.taskId, ctx.prompt, { task, planArtifactPath: planJob?.result?.planArtifactPath || null }))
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
      cwd: process.cwd(),
      detached: true, // own process group, so a timeout can reap the whole CLI tree
      stdio: ['ignore', 'pipe', 'pipe'],
      // SOLVE-005: the wrapper must inherit the parent's orchestrator lease instead
      // of re-acquiring it (self-deadlock), mirroring the overnight->queue-run chain.
      env: { ...process.env, SWARM_ORCHESTRATOR_LEASE_PARENT: activeOrchestratorLeaseRunId || process.env.SWARM_ORCHESTRATOR_LEASE_PARENT || '' }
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
      if (job.type === 'plan' && status === 'done' && !opts['dry-run']) {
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

async function main() {
  // Reap runs/slots left behind by dead pids before starting a new bounded job.
  const leaseStateDir = opts['state-dir'] ? resolve(opts['state-dir']) : queueDir
  try {
    createLeaseStore({ stateDir: leaseStateDir }).reap()
  } catch (err) {
    process.stderr.write(`swarm-queue-run: reap warn: ${err?.message || err}\n`)
  }
  const tasks = readQueue(queueDir)
  const lastUsedByPool = {}
  for (const t of tasks) {
    if (t.pinned?.compositeKey) {
      const pool = t.pinned.compositeKey.split(':')[0]
      lastUsedByPool[pool] = Math.max(lastUsedByPool[pool] || 0, t.queue?.revision || 0)
    }
  }
  const task = selectNextTask(tasks, { lastUsedByPool, includeReview: Boolean(opts['verdict-file']) })
  if (!task) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'idle', stats: queueStats(queueDir) }, null, 2)}\n`)
    else process.stdout.write('queue: idle\n')
    return process.exit(0)
  }

  const job = nextPendingJob(task)
  if (!job) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'awaiting_review', taskId: task.taskId }, null, 2)}\n`)
    return process.exit(0)
  }

  const quotaPool = opts['quota-pool'] || task.pinned?.compositeKey?.split(':')[0] || null
  if (quotaPool) {
    const callsInWindow = Number(opts['calls-in-window'] ?? 0)
    const capCheck = evaluateFiveHourCap({ quotaPool, callsInWindow })
    if (!capCheck.admitted) {
      if (opts.json) process.stdout.write(`${JSON.stringify({ tick: 'deferred_5h_cap', taskId: task.taskId, ...capCheck }, null, 2)}\n`)
      else process.stdout.write(`${task.taskId} deferred (${capCheck.reason}: ${quotaPool} ${callsInWindow}/${capCheck.cap})\n`)
      return process.exit(0)
    }
  }

  // MC-206-LOCK-SCOPE: the shared orchestrator lease fences every mutating
  // entrypoint. A queue-run spawned by overnight inherits the parent's lease via
  // SWARM_ORCHESTRATOR_LEASE_PARENT instead of re-acquiring (no self-deadlock).
  const parentLeaseRunId = process.env.SWARM_ORCHESTRATOR_LEASE_PARENT || null
  const orchRunId = `queue-run-${process.pid}-${Date.now()}`
  let orchLease = null

  // AUTH-001 #307: mechanical authorization pre-flight — an unauthorized actor
  // never reaches the lease. Fail-closed exit 4.
  const authGate = entrypointAuthorizationGate({ actorId: process.env.SWARM_ACTOR_ID || null, actionClass: 'mutate', resource: '/orchestrator', env: opts['state-dir'] ? { ...process.env, SWARM_STATE_DIR: opts['state-dir'] } : process.env })
  if (!authGate.authorized) {
    process.stderr.write(`auth denied: ${authGate.reason} actor=${authGate.actorId}\n`)
    process.exit(4)
  }
  if (!parentLeaseRunId) {
    const orchRes = acquireOrchestratorLock({
      stateDir: statePaths().root,
      runId: orchRunId,
      resource: 'orchestrator',
      holder: 'swarm-queue-run',
      auditDir: statePaths().root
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
  const releaseOrchestrator = () => {
    if (!orchLease) return
    try {
      releaseOrchestratorLock({
        stateDir: statePaths().root, runId: orchRunId, generation: orchLease.lock.generation, resource: 'orchestrator'
      })
    } catch { /* already released */ }
    orchLease = null
  }
  if (orchLease) {
    process.on('exit', releaseOrchestrator)
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { releaseOrchestrator(); process.exit(130) })
  }

  // #216: this runner mutates the job queue and drives pool spend, so it must hold the
  // quota-ledger lease for the duration of the bounded job. A live holder fails closed.
  const ledgerRunId = `queue-run-${process.pid}-${Date.now()}`
  const ledgerRes = acquireOrchestratorLock({
    stateDir: leaseStateDir,
    runId: ledgerRunId,
    resource: 'quota-ledger',
    holder: 'swarm-queue-run',
    auditDir: statePaths().root
  })
  if (!ledgerRes.ok) {
    releaseOrchestrator()
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ tick: 'deferred_orchestrator_lease', resource: 'quota-ledger', reason: ledgerRes.reason, holder: ledgerRes.holder, runId: ledgerRes.runId }, null, 2)}\n`)
    } else {
      process.stderr.write(`swarm-queue-run: ${ledgerRes.reason}: quota-ledger held by ${ledgerRes.holder}\n`)
    }
    process.exit(3)
  }
  const releaseLedger = () => {
    try {
      releaseOrchestratorLock({
        stateDir: leaseStateDir, runId: ledgerRunId, generation: ledgerRes.lock.generation, resource: 'quota-ledger'
      })
    } catch { /* already released */ }
  }
  process.on('exit', releaseLedger)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { releaseLedger(); process.exit(130) })

  const sessionId = opts.session || task.pinned?.sessionId || null
  let regSession = null
  if (sessionId && (!opts.cli && !task.pinned?.cli || !opts.provider && !task.pinned?.provider)) {
    const regPath = opts.registry ? resolve(opts.registry) : null
    if (regPath && existsSync(regPath)) {
      try {
        const reg = JSON.parse(readFileSync(regPath, 'utf8'))
        regSession = (Array.isArray(reg?.sessions) ? reg.sessions : []).find((s) => s && s.sessionId === sessionId) || null
      } catch {}
    }
  }
  const ctx = {
    cli: resolveSiblingCli({ explicitCli: opts.cli, task, registrySession: regSession }),
    model: opts.model || task.pinned?.model || (sessionId ? null : 'opencode/deepseek-v4.1-flash-free'),
    sessionId,
    provider: opts.provider || task.pinned?.provider || regSession?.provider || 'opencode',
    prompt: opts.prompt || task.title || ''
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
    const repoDir = resolve(opts.repository || process.cwd())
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
    const state = job.type === 'plan' ? 'review_plan' : job.type === 'build' ? 'review_build' : task.state
    next = completeJob(task, job.id, { status: 'done', result: outcome.result, state })
  } else if (outcome.status === 'pending') {
    next = { ...task, state: task.state }
  } else if (outcome.status === 'skipped') {
    next = completeJob(task, job.id, { status: 'skipped', result: outcome.result, reason: outcome.reason, state: 'ready_to_publish' })
  } else {
    next = completeJob(task, job.id, { status: 'failed', result: outcome.result, reason: outcome.reason, state: 'parked' })
  }

  const written = writeTask(queueDir, next, { expectedRevision: task.queue?.revision ?? null })

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ tick: 'job', taskId: task.taskId, job: job.id, type: job.type, status: outcome.status, reason: outcome.reason, priority: task.priority || null, sp009Score: Math.round(Number(scoreTask(task)) * 100) / 100, ...failureTelemetry, ...simTelemetry, state: written.state, revision: written.queue.revision }, null, 2)}\n`)
  } else {
    process.stdout.write(`${task.taskId} ${job.type} -> ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''} [${written.state}]\n`)
  }
  process.exit(outcome.status === 'failed' ? 1 : 0)
}

if (isMain) main()

#!/usr/bin/env node
/**
 * Governed queue lifecycle CLI (SWARM-QUEUE-LIFECYCLE-GOVERNANCE-001).
 *
 * Subcommands:
 *   audit   — Read-only classification and stats for active JSON queue records.
 *   verdict — Apply an operator verdict (ACCEPT | REJECT | PARK) to a `review_plan` task.
 *   park    — Transition a non-terminal (e.g. zombie/exhausted) task to `parked`.
 *
 * Dry-run by default for mutating subcommands: acquires no lease and performs zero writes
 * unless --apply is passed. When --apply is passed:
 *   1. Runs entrypointAuthorizationGate (fail-closed exit 4).
 *   2. Acquires the shared `orchestrator` lease (fail-closed exit 3 when held).
 *   3. Applies only the requested record atomically with CAS expected-revision protection.
 *   4. Releases only its own lease.
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { statePaths } from './swarm-state-paths.mjs'
import {
  readQueue,
  queueStats,
  classifyTaskLifecycle,
  nextPendingJob,
  applyPlanReviewVerdict,
  parkTask,
  auditQueueRecords,
  repairQueueRecord
} from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { acquireOrchestratorLock, releaseOrchestratorLock } from './swarm-orchestrator-lock.mjs'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'
import { drainVerdictInbox } from '../apps/api/src/toolchain/dispatch/verdict-inbox.js'

const argv = process.argv.slice(2)
const positional = []
const opts = {}
const boolFlags = new Set(['apply', 'json', 'help', 'accept-missing-revision'])

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-h' || a === '--help') {
    opts.help = true
    continue
  }
  if (!a.startsWith('--')) {
    positional.push(a)
    continue
  }
  const name = a.slice(2)
  if (boolFlags.has(name)) opts[name] = true
  else opts[name] = argv[++i]
}

const command = positional[0] || 'audit'

if (opts.help) {
  process.stdout.write(`Usage: swarm-queue-lifecycle.mjs <audit|verdict|park|inbox|repair> [options]

Options:
  --queue-dir <dir>         Active queue directory (default: statePaths().queueActiveDir)
  --state-dir <dir>         State root for orchestrator lease (default: statePaths().root)
  --verdict-inbox <dir>     Verdict inbox directory (default: <state-dir>/verdict-inbox)
  --task-id <id>            Exact task ID (required for verdict/park)
  --verdict <v>             ACCEPT | REJECT | PARK (required for verdict)
  --reason <text>           Reason for verdict or park (required for park and PARK verdict)
  --reviewed-at <iso>       Optional ISO-8601 timestamp
  --expected-revision <n>   Exact queue revision for CAS (required for --apply)
  --jobs <csv>              Job types for repair (default: plan,build,review)
  --accept-missing-revision Repair a record written before the queue revision contract
  --apply                   Persist the transition (default: dry-run, no lease, no writes)
  --json                    Emit JSON output
  --help                    Show this help

inbox: list queued verdicts (dry-run) or apply them between ticks with --apply.
repair: surface structural anomalies and restore a record that cannot advance
        (legacy id / no jobs / no revision) without rewriting its provenance.
`)
  process.exit(0)
}

function emit(payload, exitCode = 0) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else if (payload.ok) {
    if (command === 'audit') {
      process.stdout.write(`lifecycle(audit): total=${payload.stats.total} queued=${payload.stats.queued} review_plan=${payload.stats.review_plan} zombie=${payload.stats.zombie} parked=${payload.stats.parked} done=${payload.stats.done} anomalies=${payload.anomalies?.length ?? 0}\n`)
    } else {
      const mode = payload.applied ? 'applied' : payload.idempotent ? 'idempotent' : 'dry-run'
      process.stdout.write(`lifecycle(${command}:${mode}): ${payload.task?.taskId} state=${payload.task?.state} revision=${payload.task?.queue?.revision}\n`)
    }
  } else {
    process.stderr.write(`swarm-queue-lifecycle: ${payload.error || payload.reason}\n`)
  }
  process.exit(exitCode)
}

const paths = statePaths()
const queueDir = resolve(opts['queue-dir'] || paths.queueActiveDir)
const stateDir = resolve(opts['state-dir'] || paths.root)

if (!['audit', 'verdict', 'park', 'inbox', 'repair'].includes(command)) {
  emit({ ok: false, error: `lifecycle_unknown_command:${command}` }, 2)
}

if (command === 'audit') {
  const tasks = readQueue(queueDir)
  const stats = queueStats(queueDir)
  const records = tasks.map((t) => ({
    taskId: t.taskId,
    state: t.state,
    lifecycle: classifyTaskLifecycle(t),
    priority: t.priority ?? null,
    revision: t.queue?.revision ?? null,
    nextJob: nextPendingJob(t)?.id ?? null
  }))
  emit({ ok: true, command: 'audit', queueDir, stats, anomalies: auditQueueRecords(tasks), records }, 0)
}

if (command === 'inbox' && !opts.apply) {
  const preview = drainVerdictInbox({
    stateDir,
    queueDir,
    dir: opts['verdict-inbox'] ? resolve(opts['verdict-inbox']) : null,
    apply: false
  })
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, command: 'inbox', dryRun: true, ...preview }, null, 2)}\n`)
  } else {
    process.stdout.write(`lifecycle(inbox:dry-run): pending=${preview.pending} dir=${preview.dir}\n`)
  }
  process.exit(0)
}

const taskId = opts['task-id']
const verdict = opts.verdict
const reason = opts.reason ?? null
const reviewedAt = opts['reviewed-at'] ?? undefined
const expectedRevision = opts['expected-revision'] !== undefined ? Number(opts['expected-revision']) : null
const apply = Boolean(opts.apply)

function runMutation(doApply) {
  if (command === 'repair') {
    const requestedJobs = typeof opts.jobs === 'string' && opts.jobs.trim()
      ? opts.jobs.split(',').map((type) => ({ type: type.trim() })).filter((job) => job.type)
      : null
    return repairQueueRecord(queueDir, taskId, {
      apply: doApply,
      ...(requestedJobs ? { jobs: requestedJobs } : {}),
      ...(reason ? { reason } : {}),
      acceptMissingRevision: Boolean(opts['accept-missing-revision'])
    })
  }
  if (command === 'verdict') {
    return applyPlanReviewVerdict(queueDir, taskId, {
      verdict,
      reason,
      ...(reviewedAt !== undefined ? { reviewedAt } : {}),
      expectedRevision,
      apply: doApply
    })
  }
  return parkTask(queueDir, taskId, {
    reason,
    ...(reviewedAt !== undefined ? { parkedAt: reviewedAt } : {}),
    expectedRevision,
    apply: doApply
  })
}

if (!apply) {
  try {
    const res = runMutation(false)
    emit(res, 0)
  } catch (err) {
    emit({ ok: false, error: err.message }, 2)
  }
}

// Applied mutation: 1. Mutation authorization check (fail-closed exit 4).
const authGate = entrypointAuthorizationGate({
  actorId: process.env.SWARM_ACTOR_ID || null,
  actionClass: 'mutate',
  resource: '/orchestrator',
  env: process.env
})
if (!authGate.authorized) {
  emit({ ok: false, reason: authGate.reason, actorId: authGate.actorId, error: `auth_denied:${authGate.reason}` }, 4)
}

// 2. Acquire shared orchestrator lease (fail-closed exit 3 when held).
const runId = `lifecycle-${randomUUID()}`
const orchRes = acquireOrchestratorLock({
  stateDir,
  runId,
  resource: 'orchestrator',
  holder: 'swarm-queue-lifecycle',
  auditDir: stateDir
})
if (!orchRes.ok) {
  emit({
    ok: false,
    reason: orchRes.reason,
    resource: 'orchestrator',
    holder: orchRes.holder || null,
    runId: orchRes.runId || null,
    error: `orchestrator_lease_conflict:${orchRes.reason}`
  }, 3)
}

let lease = orchRes
const releaseLease = () => {
  if (!lease) return
  try {
    releaseOrchestratorLock({
      stateDir,
      runId,
      generation: lease.lock.generation,
      resource: 'orchestrator'
    })
  } catch { /* already released */ }
  lease = null
}
process.on('exit', releaseLease)
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    releaseLease()
    process.exit(130)
  })
}

try {
  if (command === 'inbox') {
    const res = drainVerdictInbox({
      stateDir,
      queueDir,
      dir: opts['verdict-inbox'] ? resolve(opts['verdict-inbox']) : null,
      apply: true
    })
    releaseLease()
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'inbox', dryRun: false, ...res }, null, 2)}\n`)
    } else {
      process.stdout.write(`lifecycle(inbox:applied): applied=${res.applied} deferred=${res.deferred} rejected=${res.rejected}\n`)
    }
    process.exit(0)
  }
  const res = runMutation(true)
  releaseLease()
  emit(res, 0)
} catch (err) {
  releaseLease()
  emit({ ok: false, error: err.message }, 2)
}

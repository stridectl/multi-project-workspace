#!/usr/bin/env node
/**
 * Governed external-completion closeout CLI (SP007-EXTERNAL-COMPLETION-CLOSEOUT-001).
 *
 * Dry-run by default: acquires no lease and performs zero writes unless --apply is passed.
 * When --apply is passed:
 *   1. Runs entrypointAuthorizationGate (fail-closed exit 4).
 *   2. Acquires the shared `orchestrator` lease (fail-closed exit 3 when held).
 *   3. Reads the latest task and closes it atomically with CAS revision protection.
 *   4. Releases only its own lease.
 */
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { statePaths } from './swarm-state-paths.mjs'
import { closeTaskExternally, ensureExternalCloseoutFollowUp } from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { acquireOrchestratorLock, releaseOrchestratorLock } from './swarm-orchestrator-lock.mjs'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'

const argv = process.argv.slice(2)
const opts = {}
const boolFlags = new Set(['apply', 'json', 'help'])
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-h' || a === '--help') {
    opts.help = true
    continue
  }
  if (!a.startsWith('--')) continue
  const name = a.slice(2)
  if (boolFlags.has(name)) opts[name] = true
  else opts[name] = argv[++i]
}

if (opts.help) {
  process.stdout.write(`Usage: swarm-queue-closeout.mjs --task-id <id> --evidence <text> [options]

Options:
  --queue-dir <dir>         Active queue directory (default: statePaths().queueActiveDir)
  --state-dir <dir>         State root for orchestrator lease (default: statePaths().root)
  --task-id <id>            Exact task ID to close externally (required)
  --evidence <text>         Verification/completion evidence (required)
  --next-step-suggestion <text>  Required suggested follow-up
  --commit <ref>            Optional commit hash or ref
  --reason <text>           Optional closeout reason
  --completed-at <iso>      Optional ISO-8601 completion timestamp
  --expected-revision <n>   Optional expected queue revision for CAS
  --apply                   Persist the closeout (default: dry-run, no lease, no writes)
  --json                    Emit JSON output
  --help                    Show this help
`)
  process.exit(0)
}

function emit(payload, exitCode = 0) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else if (payload.ok) {
    const mode = payload.applied ? 'applied' : payload.idempotent ? 'idempotent' : 'dry-run'
    process.stdout.write(`closeout(${mode}): ${payload.task?.taskId} state=${payload.task?.state} revision=${payload.task?.queue?.revision}\n`)
  } else {
    process.stderr.write(`swarm-queue-closeout: ${payload.error || payload.reason}\n`)
  }
  process.exit(exitCode)
}

const paths = statePaths()
const queueDir = resolve(opts['queue-dir'] || paths.queueActiveDir)
const stateDir = resolve(opts['state-dir'] || paths.root)
const taskId = opts['task-id']
const evidence = opts.evidence
const nextStepSuggestion = opts['next-step-suggestion']
const commitRef = opts.commit ?? null
const reason = opts.reason ?? null
const completedAt = opts['completed-at'] ?? undefined
const expectedRevision = opts['expected-revision'] !== undefined ? Number(opts['expected-revision']) : null
const apply = Boolean(opts.apply)

if (typeof nextStepSuggestion !== 'string' || !nextStepSuggestion.trim()) {
  emit({ ok: false, error: 'external_closeout_next_step_suggestion_required' }, 2)
}

if (!apply) {
  try {
    const res = closeTaskExternally(queueDir, taskId, {
      evidence,
      nextStepSuggestion,
      commitRef,
      reason,
      ...(completedAt !== undefined ? { completedAt } : {}),
      expectedRevision,
      apply: false
    })
    emit(res, 0)
  } catch (err) {
    emit({ ok: false, error: err.message }, 2)
  }
}

// Applied closeout: 1. Mutation authorization check (fail-closed exit 4).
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
const runId = `closeout-${randomUUID()}`
const orchRes = acquireOrchestratorLock({
  stateDir,
  runId,
  resource: 'orchestrator',
  holder: 'swarm-queue-closeout',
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
  const res = closeTaskExternally(queueDir, taskId, {
    evidence,
    nextStepSuggestion,
    commitRef,
    reason,
    ...(completedAt !== undefined ? { completedAt } : {}),
    expectedRevision,
    apply: true
  })
  const followUp = ensureExternalCloseoutFollowUp(queueDir, res.task)
  res.followUpTask = followUp.task
  res.followUpCreated = followUp.created
  releaseLease()
  emit(res, 0)
} catch (err) {
  releaseLease()
  emit({ ok: false, error: err.message }, 2)
}

import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { rankTasks } from './task-prioritizer.js'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'
import {
  classifyCanonicalPath,
  createCanonicalOnlyAtomic,
  resolveVerifiedCanonicalContext,
  updateBaselineAtomic,
  updateCanonicalOnlyAtomic
} from '../../../../../scripts/swarm-state-dual-resolver.mjs'

/**
 * SP-007 / SP-009 bounded-job queue store with priority ranking and bounded replan.
 *
 * Atomicity: every write goes to a sibling temp file and is renameSync'd over the
 * target, so a reader never observes a partial task record.
 * Concurrency: a monotonic `revision` lets a writer detect that another tick won the
 * race. Lost updates are rejected, never silently applied.
 */

export const JOB_TYPES = Object.freeze(['plan', 'replan', 'build', 'publish', 'review'])

export const DEFAULT_JOB_TIMEOUT_MS = Object.freeze({
  plan: 15 * 60_000,
  replan: 15 * 60_000,
  build: 15 * 60_000,
  review: 15 * 60_000,
  publish: 15 * 60_000
})

export function shouldHarvestTimeoutArtifact({ planDocPath, jobStartedAtMs, minBytes = 200 } = {}) {
  if (!planDocPath || !existsSync(planDocPath)) return { harvest: false, reason: 'artifact_missing' }
  const st = statSync(planDocPath)
  if (st.size < minBytes) return { harvest: false, reason: 'artifact_too_small', bytes: st.size }
  if (typeof jobStartedAtMs === 'number' && jobStartedAtMs > 0 && st.mtimeMs < jobStartedAtMs - 1000) {
    return { harvest: false, reason: 'artifact_stale', mtimeMs: st.mtimeMs, jobStartedAtMs }
  }
  return { harvest: true, reason: 'fresh_verified_artifact', bytes: st.size, mtimeMs: st.mtimeMs }
}

const TERMINAL_STATES = new Set(['done', 'parked', 'ready_to_publish', 'waiting_remote'])
const VALID_STATES = new Set([
  'queued', 'planning', 'replanning', 'building', 'review_plan', 'review_build',
  'waiting_remote', 'ready_to_publish', 'publishing', 'done', 'parked',
  'verified', 'awaiting_verification', 'failed'
])

function nowIso() {
  return new Date().toISOString()
}

export function queueTaskFileName(taskId) {
  const id = String(taskId)
  return id.startsWith('disc-') ? `${id}.json` : `task-${id}.json`
}

export function queueFileStemAccepts(stem, contentId) {
  const s = String(stem)
  const id = String(contentId)
  return s === id || (s === `task-${id}` && !id.startsWith('disc-'))
}

export function resolveQueueTaskPath(dir, taskId) {
  const id = String(taskId)
  return [join(dir, queueTaskFileName(id)), join(dir, `${id}.json`)]
}

function taskPath(dir, taskId) {
  return join(dir, queueTaskFileName(taskId))
}

function locatedTaskPath(dir, taskId) {
  return resolveQueueTaskPath(dir, taskId).find((p) => existsSync(p)) ?? null
}

function unlinkLocatedTaskFile(locatedPath, taskId) {
  try {
    rmSync(locatedPath)
  } catch { /* surfaced below if the legacy location still remains */ }
  if (existsSync(locatedPath)) {
    throw new Error(`queue_duplicate_location:${taskId}`)
  }
}

/**
 * Normalize the historical discovery-registry `id` field at the queue read boundary.
 * The source record is never rewritten by a read. The next normal queue write emits
 * only taskId and preserves the original registry identity in provenance.registryId.
 */
export function normalizeQueueRecord(record, expectedTaskId = null) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('queue_record_invalid')
  }
  const hasLegacyId = Object.prototype.hasOwnProperty.call(record, 'id')
  const legacyId = hasLegacyId ? record.id : null
  const taskId = record.taskId ?? legacyId
  if (hasLegacyId) {
    if (typeof legacyId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(legacyId) || legacyId === '.' || legacyId === '..') {
      throw new Error('queue_record_identity_invalid:legacy_id')
    }
    if (record.taskId !== undefined && record.taskId !== legacyId) {
      throw new Error(`queue_record_identity_conflict:${String(record.taskId)}:${legacyId}`)
    }
  }
  if (expectedTaskId && taskId !== expectedTaskId) {
    throw new Error(`queue_record_identity_mismatch:${String(taskId)}:${expectedTaskId}`)
  }
  if (!hasLegacyId) return record
  const priorProvenance = record.provenance && typeof record.provenance === 'object' && !Array.isArray(record.provenance)
    ? record.provenance
    : {}
  if (priorProvenance.registryId !== undefined && priorProvenance.registryId !== legacyId) {
    throw new Error(`queue_record_registry_id_conflict:${String(priorProvenance.registryId)}:${legacyId}`)
  }
  const normalized = {
    ...record,
    taskId: legacyId,
    provenance: { ...priorProvenance, registryId: legacyId }
  }
  delete normalized.id
  return normalized
}

/** Read every task in the queue, deterministically ordered by taskId. */
export function readQueue(dir) {
  if (!existsSync(dir)) return []
  const entries = []
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const stem = name.slice(0, -'.json'.length)
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    const contentId = String(
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed.taskId || parsed.id || stem)
        : stem
    )
    entries.push({ stem, parsed, contentId, accepted: queueFileStemAccepts(stem, contentId) })
  }
  const acceptedIds = new Set(entries.filter((e) => e.accepted).map((e) => e.contentId))
  const byId = new Map()
  for (const entry of entries) {
    if (!entry.accepted) {
      // A mismatched twin of an accepted record is skipped during migration;
      // a lone mismatch still fails closed via normalizeQueueRecord as today.
      if (acceptedIds.has(entry.contentId)) continue
      normalizeQueueRecord(entry.parsed, entry.stem)
      continue
    }
    const isTaskShape = entry.stem === `task-${entry.contentId}` && !entry.contentId.startsWith('disc-')
    const existing = byId.get(entry.contentId)
    if (!existing || (isTaskShape && !existing.isTaskShape)) {
      byId.set(entry.contentId, { ...entry, isTaskShape })
    }
  }
  const tasks = [...byId.values()].map((e) => normalizeQueueRecord(e.parsed, e.contentId))
  tasks.sort((a, b) => {
    const x = String(a.taskId ?? '')
    const y = String(b.taskId ?? '')
    return x < y ? -1 : x > y ? 1 : 0
  })
  return tasks
}

export function readTask(dir, taskId) {
  const p = resolveQueueTaskPath(dir, taskId).find((candidate) => existsSync(candidate))
  if (!p) return null
  return normalizeQueueRecord(JSON.parse(readFileSync(p, 'utf8')), taskId)
}

function assertQueueNativeTask(task) {
  if (Object.prototype.hasOwnProperty.call(task || {}, 'id')) {
    throw new Error(`queue_record_identity_invalid:id_present:${String(task.id)}`)
  }
  const taskId = String(task?.taskId ?? '')
  // The `disc-` prefix is the discovery namespace; new queue files must never
  // occupy it (enforced in writeTask at the creation boundary — existing
  // disc-* records remain readable and updatable in place).
  if (!/^[A-Za-z0-9._-]+$/.test(taskId) || taskId === '.' || taskId === '..') {
    throw new Error('queue_task_id_invalid')
  }
  if (!VALID_STATES.has(task?.state)) {
    throw new Error(`queue_state_invalid:${task?.state}`)
  }
  if (!Array.isArray(task?.jobs)) {
    throw new Error(`queue_task_jobs_required:${taskId}`)
  }
  // A non-terminal record with no jobs can never be dispatched: nextPendingJob()
  // returns null forever, so accepting it would queue work that is silently
  // invisible to every tick. Fail closed at the write boundary instead.
  if (!TERMINAL_STATES.has(task.state) && task.jobs.length === 0) {
    throw new Error(`queue_task_jobs_required:${taskId}`)
  }
  if (task.queue !== undefined && task.queue !== null) {
    const rev = task.queue?.revision
    if (!Number.isInteger(rev) || rev < 0) {
      throw new Error('queue_revision_invalid')
    }
  }
  return taskId
}

/** Atomically write a task. `expectedRevision` enforces compare-and-set: if the on-disk
 * revision differs, the write is rejected instead of clobbering a newer tick.
 */
export function writeTask(dir, task, { expectedRevision = null } = {}) {
  const taskId = assertQueueNativeTask(task)
  const locatedPath = locatedTaskPath(dir, taskId)
  // Kind-prefix guard at the creation boundary: a brand-new disc-* queue file
  // would collide with the discovery namespace; updates to existing disc-*
  // records (e.g. supersession parking) stay legal in either filename shape.
  if (taskId.startsWith('disc-') && !locatedPath) {
    throw new Error(`queue_task_id_kind_collision:${taskId}`)
  }
  const paths = statePaths(process.env)
  const canonicalMode = paths.layout === 'canonical'
  if (canonicalMode) {
    if (resolve(dir) !== resolve(paths.queueActiveDir)) {
      throw new Error('canonical_queue_dir_mismatch')
    }
    const context = resolveVerifiedCanonicalContext({ stateRoot: paths.root })
    const target = taskPath(dir, taskId)
    const canonicalRel = 'active/queue/active/' + queueTaskFileName(taskId)
    const oldCanonicalRel = 'active/queue/active/' + `${taskId}.json`
    const classification = classifyCanonicalPath({ verifiedManifest: context.verifiedManifest, canonicalRel })
    // Safety valve: if the new rel is baseline-backed but the live record is
    // still only at the old rel, update the OLD rel in place via the baseline
    // updater and defer the rename to the governed Phase 2 file/manifest move.
    const deferToOldRel = classification.classification === 'baseline_backed'
      && locatedPath !== null && locatedPath !== target
    const effectiveRel = deferToOldRel ? oldCanonicalRel : canonicalRel
    const effectiveClassification = deferToOldRel
      ? classifyCanonicalPath({ verifiedManifest: context.verifiedManifest, canonicalRel: oldCanonicalRel })
      : classification
    const effectivePath = deferToOldRel ? locatedPath : target
    const next = {
      ...task,
      queue: { path: effectivePath, updatedAt: nowIso(), revision: (task.queue?.revision ?? 0) + 1 }
    }
    const payload = JSON.stringify(next, null, 2)
    if (locatedPath) {
      const currentRaw = readFileSync(locatedPath)
      const current = JSON.parse(currentRaw.toString('utf8'))
      const revision = expectedRevision ?? task.queue?.revision ?? null
      if (revision !== null && current.queue?.revision !== revision) {
        throw new Error('queue_revision_conflict:' + taskId + ':' + current.queue?.revision)
      }
      if (deferToOldRel) {
        updateBaselineAtomic({
          stateRoot: paths.root,
          witnessRoot: context.witnessRoot,
          verifiedManifest: context.verifiedManifest,
          canonicalRel: effectiveRel,
          legacyRel: effectiveClassification.legacyRel,
          content: payload
        })
      } else if (classification.classification === 'baseline_backed') {
        updateBaselineAtomic({
          stateRoot: paths.root,
          witnessRoot: context.witnessRoot,
          verifiedManifest: context.verifiedManifest,
          canonicalRel,
          legacyRel: classification.legacyRel,
          content: payload
        })
      } else if (existsSync(target)) {
        const expectedSha256 = createHash('sha256').update(currentRaw).digest('hex')
        updateCanonicalOnlyAtomic({
          stateRoot: paths.root,
          witnessRoot: context.witnessRoot,
          verifiedManifest: context.verifiedManifest,
          canonicalRel,
          content: payload,
          expectedSha256
        })
      } else {
        createCanonicalOnlyAtomic({
          stateRoot: paths.root,
          witnessRoot: context.witnessRoot,
          verifiedManifest: context.verifiedManifest,
          canonicalRel,
          content: payload
        })
        unlinkLocatedTaskFile(locatedPath, taskId)
      }
    } else {
      if (classification.classification === 'baseline_backed') {
        throw new Error('missing_canonical_after_cutover:' + canonicalRel)
      }
      if (expectedRevision !== null && expectedRevision !== 0) {
        throw new Error('queue_revision_conflict:' + taskId + ':missing')
      }
      createCanonicalOnlyAtomic({
        stateRoot: paths.root,
        witnessRoot: context.witnessRoot,
        verifiedManifest: context.verifiedManifest,
        canonicalRel,
        content: payload
      })
    }
    return next
  }

  mkdirSync(dir, { recursive: true })
  const target = taskPath(dir, taskId)
  if (expectedRevision !== null && locatedPath) {
    const current = JSON.parse(readFileSync(locatedPath, 'utf8'))
    if (current.queue?.revision !== expectedRevision) {
      throw new Error('queue_revision_conflict:' + taskId + ':' + current.queue?.revision)
    }
  }
  const next = {
    ...task,
    queue: { path: target, updatedAt: nowIso(), revision: (task.queue?.revision ?? 0) + 1 }
  }
  const tmp = target + '.tmp-' + randomUUID()
  writeFileSync(tmp, JSON.stringify(next, null, 2))
  renameSync(tmp, target)
  if (locatedPath && locatedPath !== target) {
    unlinkLocatedTaskFile(locatedPath, taskId)
  }
  return next
}

/** Create a task from a minimal descriptor. */
export function createTask(dir, {
  taskId,
  jobs = [],
  state = 'queued',
  pinned = null,
  priority = 'P2',
  blocker = false,
  unblocksCount = 0,
  costTier = 'daily',
  maxReplans = 2,
  replanCount = 0,
  mutationPlan = null,
  source = undefined,
  summary = undefined,
  options = undefined,
  governanceOnly = undefined,
  executionAuthorized = undefined,
  objective = null,
  goal = null,
  reason = null,
  evidence = null,
  evidenceRefs = [],
  provenance = null,
  repository = undefined,
  project = undefined,
  acceptanceCriteria = [],
  constraints = [],
  assumptions = [],
  scope = []
}) {
  if (!VALID_STATES.has(state)) throw new Error(`queue_state_invalid:${state}`)
  const task = {
    taskId,
    state,
    priority,
    blocker: Boolean(blocker),
    unblocksCount: Number(unblocksCount) || 0,
    costTier,
    maxReplans: Number(maxReplans) ?? 2,
    replanCount: Number(replanCount) || 0,
    pinned: pinned && pinned.sessionId ? pinned : null,
    // SCHED-C-321 increment 3: optional declared mutation plan {steps, testCmd,
    // timeoutMs} — when present, the queue-runner simulates it before admitting
    // the live mutating build job (fail-closed on sim failure).
    mutationPlan: mutationPlan && Array.isArray(mutationPlan.steps) ? mutationPlan : null,
    ...(source !== undefined && source !== null ? { source } : {}),
    ...(summary !== undefined && summary !== null ? { summary } : {}),
    ...(Array.isArray(options) ? { options } : {}),
    ...(typeof governanceOnly === 'boolean' ? { governanceOnly } : {}),
    ...(typeof executionAuthorized === 'boolean' ? { executionAuthorized } : {}),
    ...((typeof objective === 'string' && objective.trim()) || (typeof goal === 'string' && goal.trim()) || (typeof reason === 'string' && reason.trim())
      ? { intent: {
          ...(typeof objective === 'string' && objective.trim() ? { objective: objective.trim() } : {}),
          ...(typeof goal === 'string' && goal.trim() ? { goal: goal.trim() } : {}),
          ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {})
        } }
      : {}),
    ...(evidence !== null ? { evidence } : {}),
    ...(provenance && typeof provenance === 'object' ? { provenance } : {}),
    ...(repository !== undefined ? { repository } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(Array.isArray(evidenceRefs) && evidenceRefs.length ? { evidenceRefs: [...new Set(evidenceRefs.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))] } : {}),
    ...(Array.isArray(acceptanceCriteria) && acceptanceCriteria.length ? { acceptanceCriteria } : {}),
    ...(Array.isArray(constraints) && constraints.length ? { constraints } : {}),
    ...(Array.isArray(assumptions) && assumptions.length ? { assumptions } : {}),
    ...(Array.isArray(scope) && scope.length ? { scope } : {}),
    jobs: jobs.map((j, i) => ({
      id: j.id ?? `j${i + 1}`,
      type: j.type,
      status: j.status ?? 'pending',
      attempts: j.attempts ?? 0,
      timeoutMs: j.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS[j.type],
      result: j.result ?? {},
      verdict: j.verdict ?? null,
      reason: j.reason ?? null,
      reviewedAt: j.reviewedAt ?? null
    })),
    queue: { path: taskPath(dir, taskId), updatedAt: nowIso(), revision: 0 }
  }
  return writeTask(dir, task)
}

/** Create or recover the single queued task implied by an external closeout. */
export function ensureExternalCloseoutFollowUp(dir, sourceTask) {
  const suggestion = sourceTask?.externalCompletion?.nextStepSuggestion
  const sourceTaskId = sourceTask?.taskId
  if (typeof sourceTaskId !== 'string' || !sourceTaskId.trim()) {
    throw new Error('external_closeout_follow_up_source_required')
  }
  if (typeof suggestion !== 'string' || !suggestion.trim()) {
    throw new Error('external_closeout_follow_up_suggestion_required')
  }
  const digest = createHash('sha256').update(`${sourceTaskId}\0${suggestion.trim()}`).digest('hex').slice(0, 12)
  const taskId = `followup-${digest}`
  const existing = readTask(dir, taskId)
  if (existing) return { task: existing, created: false }
  const task = createTask(dir, {
    taskId,
    jobs: [{ type: 'plan' }],
    state: 'queued',
    priority: sourceTask.priority || 'P2',
    costTier: sourceTask.costTier || 'daily',
    source: `external-closeout:${sourceTaskId}`,
    summary: suggestion.trim(),
    objective: suggestion.trim(),
    provenance: { parentTaskId: sourceTaskId, closeoutCompletedAt: sourceTask.externalCompletion.completedAt }
  })
  return { task, created: true }
}

/** True when an earlier prerequisite job failed and no pending `replan` recovery job exists. */
function hasFailedPrerequisite(task) {
  if (!task || TERMINAL_STATES.has(task.state) || !Array.isArray(task.jobs)) return false
  const hasPendingReplan = task.jobs.some((j) => j && j.status === 'pending' && j.type === 'replan')
  if (hasPendingReplan) return false
  const firstFailedIdx = task.jobs.findIndex((j) => j && j.status === 'failed')
  if (firstFailedIdx === -1) return false
  return true
}

/** Next actionable job for a task, or null when the task is waiting/exited/blocked by a failed prerequisite. */
export function nextPendingJob(task) {
  if (!task || TERMINAL_STATES.has(task.state) || !Array.isArray(task.jobs)) return null
  const pendingReplan = task.jobs.find((j) => j && j.status === 'pending' && j.type === 'replan')
  if (pendingReplan) return pendingReplan
  const firstPendingIdx = task.jobs.findIndex((j) => j && j.status === 'pending')
  if (firstPendingIdx === -1) return null
  const hasEarlierFailure = task.jobs.slice(0, firstPendingIdx).some((j) => j && j.status === 'failed')
  if (hasEarlierFailure) return null
  return task.jobs[firstPendingIdx]
}

/** Deterministic lifecycle classification for queue governance and audit reporting. */
export function classifyTaskLifecycle(task) {
  if (!task || typeof task !== 'object') return 'invalid'
  if (TERMINAL_STATES.has(task.state)) return 'terminal'
  if (hasFailedPrerequisite(task)) return 'zombie_failed_prerequisite'
  const job = nextPendingJob(task)
  if (REVIEW_STATES.has(task.state)) return 'awaiting_review'
  if (!isAutoDispatchEligible(task)) return 'governance_unapproved'
  if (job) return 'actionable'
  return 'stalled'
}

/**
 * Structural anomalies that make a queue record unable to advance. A record with
 * any anomaly must never be treated as ordinary queued work. repairQueueRecord()
 * restores missing jobs/revision; other anomalies are surfaced for operator action.
 */
export function queueRecordAnomalies(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return ['record_invalid']
  const anomalies = []
  const terminal = TERMINAL_STATES.has(task.state)
  if (!Array.isArray(task.jobs)) anomalies.push('jobs_missing')
  else if (!terminal && task.jobs.length === 0) anomalies.push('jobs_empty')
  if (!Number.isInteger(task.queue?.revision) || task.queue.revision < 1) anomalies.push('revision_missing')
  // Stalled only when nothing can move it: a running job is in flight, and a
  // failed prerequisite is a governance/zombie condition, not a structural one.
  const inFlight = Array.isArray(task.jobs) && task.jobs.some((j) => j && (j.status === 'running' || j.status === 'failed'))
  if (!terminal && Array.isArray(task.jobs) && task.jobs.length > 0
    && !inFlight && !REVIEW_STATES.has(task.state) && !nextPendingJob(task)) {
    anomalies.push('no_pending_job')
  }
  return anomalies
}

/** Read-only anomaly report across queue records, in the order supplied. */
export function auditQueueRecords(tasks) {
  return (Array.isArray(tasks) ? tasks : [])
    .map((task) => ({
      taskId: task?.taskId ?? task?.id ?? null,
      state: task?.state ?? null,
      anomalies: queueRecordAnomalies(task)
    }))
    .filter((row) => row.anomalies.length > 0)
}

/**
 * Record a review verdict. Fail-closed: an absent or malformed verdict leaves the task
 * in its review state with the job still pending.
 */
export function applyVerdict(task, { verdict, reason = null, reviewedAt = null }) {
  const normalized = typeof verdict === 'string' ? verdict.toUpperCase() : ''
  if (!['ACCEPT', 'REJECT'].includes(normalized)) {
    return { ...task, state: task.state, jobs: task.jobs.map((j) => (j.type === 'review' && j.status === 'pending' ? j : j)) }
  }
  const job = task.jobs.find((j) => j.type === 'review' && j.status === 'pending')
  if (!job) return task
  const jobs = task.jobs.map((j) => (j.id === job.id
    ? { ...j, status: 'done', verdict: normalized, reason, reviewedAt: reviewedAt ?? nowIso() }
    : j))
  return { ...task, jobs }
}

/**
 * Mark a job's outcome and advance the task state.
 *
 * SWARM-DISPATCH-RULES-HARDENING-001 rule 3 — reason preservation: a failed
 * attempt must never overwrite `job.reason` when it already carries operator or
 * review feedback (that text feeds the next replan prompt). The failure reason is
 * appended to `lastFailureReason` instead, and preserved `reason` stays verbatim.
 */
export function completeJob(task, jobId, { status, result = {}, reason = null, state = null, now = nowIso() }) {
  const jobs = task.jobs.map((j) => {
    if (j.id !== jobId) return j
    if (status !== 'failed') return { ...j, status, result, reason }
    const hadFeedback = typeof j.reason === 'string' ? j.reason.trim().length > 0 : j.reason !== null && j.reason !== undefined
    const next = {
      ...j,
      status,
      result,
      reason: hadFeedback ? j.reason : reason
    }
    if (reason !== null && reason !== undefined) {
      next.lastFailureReason = reason
      next.lastFailureAt = now
    }
    next.failedAttempts = Number(j.failedAttempts || 0) + 1
    return next
  })
  return { ...task, jobs, ...(state ? { state } : {}) }
}

/**
 * Bounded replan transition (SP-009): on worker REJECT, enqueue a `replan` job
 * up to `maxReplans`; once exhausted, fail-closed to `parked`.
 * Fail-closed wrapper/policy rejections (`source: 'fail_closed'`) are tracked
 * separately (`failClosedCount`) and do NOT consume the worker `replanCount` budget.
 */
export function transitionToReplan(task, { reason = null, source = 'worker_reject' } = {}) {
  if (source === 'fail_closed') {
    return {
      ...task,
      failClosedCount: Number(task.failClosedCount || 0) + 1,
      lastFailClosedReason: reason
    }
  }
  const maxReplans = Number.isFinite(task.maxReplans) ? task.maxReplans : 2
  const current = Number(task.replanCount || 0)
  if (current >= maxReplans) {
    return { ...task, state: 'parked', parkReason: reason ? `max_replans_exceeded:${reason}` : 'max_replans_exceeded' }
  }
  const nextCount = current + 1
  const replanJob = {
    id: `replan-${nextCount}`,
    type: 'replan',
    status: 'pending',
    attempts: 0,
    timeoutMs: DEFAULT_JOB_TIMEOUT_MS.replan,
    result: {},
    verdict: null,
    reason,
    reviewedAt: null
  }
  return {
    ...task,
    state: 'replanning',
    replanCount: nextCount,
    jobs: [...task.jobs, replanJob]
  }
}

/** Priority-first, pool-LRU deterministic selection (SP-009). */
const REVIEW_STATES = new Set()

export function isGovernanceOnlyTask(task) {
  if (!task || typeof task !== 'object') return false
  return task.source === 'operator_seed_governance' || task.governanceOnly === true
}

export function isAutoDispatchEligible(task) {
  if (!task || typeof task !== 'object') return false
  if (isGovernanceOnlyTask(task) && task.executionAuthorized !== true) return false
  return true
}

export function selectNextTask(tasks, { lastUsedByPool = {}, includeReview = false } = {}) {
  const actionable = tasks.filter((t) => {
    if (TERMINAL_STATES.has(t.state)) return false
    if (!isAutoDispatchEligible(t)) return false
    const job = nextPendingJob(t)
    if (!job) return false
    // SWARM-HOL-001: tasks awaiting operator review are non-dispatchable unless a verdict is being applied.
    if (!includeReview && REVIEW_STATES.has(t.state)) return false
    return true
  })
  if (!actionable.length) return null
  return rankTasks(actionable, { lastUsedByPool })[0]
}

export function queueStats(dir) {
  const tasks = readQueue(dir)
  const by = (s) => tasks.filter((t) => t.state === s).length
  const zombie = tasks.filter((t) => classifyTaskLifecycle(t) === 'zombie_failed_prerequisite').length
  return {
    total: tasks.length,
    queued: by('queued'),
    review_plan: by('review_plan'),
    zombie,
    ready_to_publish: by('ready_to_publish'),
    done: by('done'),
    parked: by('parked'),
    active: tasks.length - by('done') - by('parked')
  }
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

/**
 * Audited external-completion closeout (SP007-EXTERNAL-COMPLETION-CLOSEOUT-001).
 *
 * Defaults to dry-run (`apply = false`). When `apply: true`, requires a valid
 * existing queue revision and persists atomically via writeTask() CAS.
 */
export function closeTaskExternally(dir, taskId, {
  evidence,
  nextStepSuggestion,
  commitRef = null,
  reason = null,
  completedAt = nowIso(),
  expectedRevision = null,
  apply = false
} = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    throw new Error('external_closeout_task_id_required')
  }
  if (typeof evidence !== 'string' || !evidence.trim()) {
    throw new Error('external_closeout_evidence_required')
  }
  if (typeof nextStepSuggestion !== 'string' || !nextStepSuggestion.trim()) {
    throw new Error('external_closeout_next_step_suggestion_required')
  }
  if (nextStepSuggestion.length > 4000 || nextStepSuggestion.includes('\0')) {
    throw new Error('external_closeout_next_step_suggestion_invalid')
  }
  if (!isValidIsoTimestamp(completedAt)) {
    throw new Error('external_closeout_timestamp_invalid')
  }

  const current = readTask(dir, taskId)
  if (!current) {
    throw new Error(`queue_task_not_found:${taskId}`)
  }

  const currentRev = current.queue?.revision
  if (!Number.isInteger(currentRev) || currentRev < 1) {
    throw new Error(`external_closeout_revision_missing:${taskId}`)
  }

  if (expectedRevision !== null && expectedRevision !== undefined) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error(`external_closeout_expected_revision_invalid:${expectedRevision}`)
    }
    if (currentRev !== expectedRevision) {
      throw new Error(`queue_revision_conflict:${taskId}:${currentRev}`)
    }
  }

  // Idempotent when already closed externally: return without mutating or bumping revision.
  if (current.state === 'done' && current.externalCompletion?.completedOutsideSwarm === true) {
    return {
      ok: true,
      idempotent: true,
      applied: false,
      dryRun: !apply,
      task: current
    }
  }

  // Reject all non-external terminal states (done, parked, ready_to_publish, waiting_remote).
  if (TERMINAL_STATES.has(current.state)) {
    throw new Error(`external_closeout_terminal_state:${taskId}:${current.state}`)
  }

  const jobs = Array.isArray(current.jobs) ? current.jobs : []
  if (jobs.some((j) => j && j.status === 'running')) {
    throw new Error(`external_closeout_job_running:${taskId}`)
  }

  const nextJobs = jobs.map((j) => {
    if (j.status === 'pending') {
      return {
        ...j,
        status: 'skipped',
        reason: 'completed_externally'
      }
    }
    return { ...j }
  })

  const nextTask = {
    ...current,
    state: 'done',
    externalCompletion: {
      completedOutsideSwarm: true,
      evidence: evidence.trim(),
      nextStepSuggestion: nextStepSuggestion.trim(),
      commitRef: typeof commitRef === 'string' && commitRef.trim() ? commitRef.trim() : null,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
      completedAt
    },
    jobs: nextJobs
  }

  if (apply !== true) {
    return {
      ok: true,
      idempotent: false,
      applied: false,
      dryRun: true,
      task: nextTask
    }
  }

  const saved = writeTask(dir, nextTask, { expectedRevision: expectedRevision ?? currentRev })
  return {
    ok: true,
    idempotent: false,
    applied: true,
    dryRun: false,
    task: saved
  }
}

/**
 * Audited operator verdict for `review_plan` tasks (SWARM-QUEUE-LIFECYCLE-GOVERNANCE-001).
 *
 * Defaults to dry-run (`apply = false`). When `apply: true`, requires an exact
 * `expectedRevision` and persists atomically via writeTask() CAS.
 */
export function applyPlanReviewVerdict(dir, taskId, {
  verdict,
  reason = null,
  reviewedAt = nowIso(),
  expectedRevision = null,
  apply = false
} = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    throw new Error('lifecycle_task_id_required')
  }
  const normalized = typeof verdict === 'string' ? verdict.trim().toUpperCase() : ''
  if (!['ACCEPT', 'REJECT', 'PARK'].includes(normalized)) {
    throw new Error(`lifecycle_verdict_invalid:${verdict ?? ''}`)
  }
  if (!isValidIsoTimestamp(reviewedAt)) {
    throw new Error('lifecycle_timestamp_invalid')
  }
  const trimmedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null
  if (normalized === 'PARK' && !trimmedReason) {
    throw new Error('lifecycle_park_reason_required')
  }

  const current = readTask(dir, taskId)
  if (!current) {
    throw new Error(`queue_task_not_found:${taskId}`)
  }

  const currentRev = current.queue?.revision
  if (!Number.isInteger(currentRev) || currentRev < 1) {
    throw new Error(`lifecycle_revision_missing:${taskId}`)
  }
  if (apply === true && (expectedRevision === null || expectedRevision === undefined)) {
    throw new Error('lifecycle_expected_revision_required')
  }
  if (expectedRevision !== null && expectedRevision !== undefined) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error(`lifecycle_expected_revision_invalid:${expectedRevision}`)
    }
    if (currentRev !== expectedRevision) {
      throw new Error(`queue_revision_conflict:${taskId}:${currentRev}`)
    }
  }

  if (TERMINAL_STATES.has(current.state)) {
    throw new Error(`lifecycle_terminal_state:${taskId}:${current.state}`)
  }
  const jobs = Array.isArray(current.jobs) ? current.jobs : []
  if (jobs.some((j) => j && j.status === 'running')) {
    throw new Error(`lifecycle_job_running:${taskId}`)
  }
  if (current.state !== 'review_plan') {
    throw new Error(`lifecycle_not_in_review_plan:${taskId}:${current.state}`)
  }

  const planJobIdx = jobs.map((j, idx) => ({ j, idx })).filter(({ j }) => j && j.type === 'plan').pop()?.idx ?? -1
  const reviewJobIdx = jobs.findIndex((j) => j && j.type === 'review' && j.status === 'pending')
  if (planJobIdx === -1) {
    throw new Error(`lifecycle_plan_job_missing:${taskId}`)
  }

  let nextTask
  if (normalized === 'ACCEPT') {
    const nextJobs = jobs.map((j, idx) => {
      if (idx === planJobIdx) {
        return { ...j, verdict: 'ACCEPT', reviewedAt, ...(trimmedReason ? { reason: trimmedReason } : {}) }
      }
      if (idx === reviewJobIdx) {
        return { ...j, status: 'done', verdict: 'ACCEPT', reason: trimmedReason, reviewedAt }
      }
      return { ...j }
    })
    nextTask = { ...current, state: 'queued', jobs: nextJobs }
  } else if (normalized === 'REJECT') {
    const nextJobs = jobs.map((j, idx) => {
      if (idx === planJobIdx) {
        return { ...j, verdict: 'REJECT', reviewedAt, ...(trimmedReason ? { reason: trimmedReason } : {}) }
      }
      if (idx === reviewJobIdx) {
        return { ...j, status: 'done', verdict: 'REJECT', reason: trimmedReason, reviewedAt }
      }
      return { ...j }
    })
    nextTask = transitionToReplan({ ...current, jobs: nextJobs }, { reason: trimmedReason, source: 'worker_reject' })
  } else {
    const nextJobs = jobs.map((j, idx) => (idx === reviewJobIdx
      ? { ...j, status: 'skipped', verdict: 'PARK', reason: trimmedReason, reviewedAt }
      : { ...j }))
    nextTask = {
      ...current,
      state: 'parked',
      parkReason: trimmedReason,
      parkedAt: reviewedAt,
      jobs: nextJobs
    }
  }

  if (apply !== true) {
    return {
      ok: true,
      idempotent: false,
      applied: false,
      dryRun: true,
      verdict: normalized,
      task: nextTask
    }
  }

  const saved = writeTask(dir, nextTask, { expectedRevision })
  return {
    ok: true,
    idempotent: false,
    applied: true,
    dryRun: false,
    verdict: normalized,
    task: saved
  }
}

/**
 * Audited transition to `parked` for zombie/exhausted/operator-parked tasks
 * (SWARM-QUEUE-LIFECYCLE-GOVERNANCE-001).
 *
 * Defaults to dry-run (`apply = false`). When `apply: true`, requires an exact
 * `expectedRevision` and persists atomically via writeTask() CAS.
 */
export function parkTask(dir, taskId, {
  reason,
  parkedAt = nowIso(),
  expectedRevision = null,
  apply = false
} = {}) {
  if (typeof taskId !== 'string' || !taskId.trim()) {
    throw new Error('lifecycle_task_id_required')
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new Error('lifecycle_park_reason_required')
  }
  if (!isValidIsoTimestamp(parkedAt)) {
    throw new Error('lifecycle_timestamp_invalid')
  }

  const current = readTask(dir, taskId)
  if (!current) {
    throw new Error(`queue_task_not_found:${taskId}`)
  }

  const currentRev = current.queue?.revision
  if (!Number.isInteger(currentRev) || currentRev < 1) {
    throw new Error(`lifecycle_revision_missing:${taskId}`)
  }
  if (apply === true && (expectedRevision === null || expectedRevision === undefined)) {
    throw new Error('lifecycle_expected_revision_required')
  }
  if (expectedRevision !== null && expectedRevision !== undefined) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error(`lifecycle_expected_revision_invalid:${expectedRevision}`)
    }
    if (currentRev !== expectedRevision) {
      throw new Error(`queue_revision_conflict:${taskId}:${currentRev}`)
    }
  }

  if (current.state === 'parked') {
    return {
      ok: true,
      idempotent: true,
      applied: false,
      dryRun: !apply,
      task: current
    }
  }
  if (TERMINAL_STATES.has(current.state)) {
    throw new Error(`lifecycle_terminal_state:${taskId}:${current.state}`)
  }
  const jobs = Array.isArray(current.jobs) ? current.jobs : []
  if (jobs.some((j) => j && j.status === 'running')) {
    throw new Error(`lifecycle_job_running:${taskId}`)
  }

  const nextTask = {
    ...current,
    state: 'parked',
    parkReason: reason.trim(),
    parkedAt
  }

  if (apply !== true) {
    return {
      ok: true,
      idempotent: false,
      applied: false,
      dryRun: true,
      task: nextTask
    }
  }

  const saved = writeTask(dir, nextTask, { expectedRevision })
  return {
    ok: true,
    idempotent: false,
    applied: true,
    dryRun: false,
    task: saved
  }
}

/**
 * Repair the structural anomalies a queue record cannot fix by itself. Records
 * written before the queue-native contract (legacy `id`, no `jobs`, no revision)
 * are unexecutable and stay invisible to nextPendingJob() forever.
 *
 * Dry-run by default. The original record is never rewritten in place: the
 * repaired record keeps every original field, appends an audited
 * provenance.repair entry, and is persisted through writeTask() with CAS on the
 * live revision. A record that never carried a revision cannot be CAS-guarded,
 * so `apply` requires acceptMissingRevision: true.
 */
export function repairQueueRecord(dir, taskId, {
  apply = false,
  jobs = [{ type: 'plan' }, { type: 'build' }, { type: 'review' }],
  reason = 'missing_jobs',
  acceptMissingRevision = false,
  now = nowIso()
} = {}) {
  const current = readTask(dir, taskId)
  if (!current) throw new Error(`queue_task_not_found:${String(taskId)}`)
  const anomalies = queueRecordAnomalies(current)
  const jobsRepairable = anomalies.includes('jobs_missing') || anomalies.includes('jobs_empty')
  if (!jobsRepairable) {
    return { ok: true, taskId: current.taskId, changed: false, applied: false, anomalies, task: current }
  }
  if (!Array.isArray(jobs) || jobs.length === 0) throw new Error('queue_repair_jobs_required')
  const replacementJobs = jobs.map((j, i) => ({
    id: j.id ?? `j${i + 1}`,
    type: j.type,
    status: j.status ?? 'pending',
    attempts: j.attempts ?? 0,
    timeoutMs: j.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS[j.type],
    result: j.result ?? {},
    verdict: j.verdict ?? null,
    reason: j.reason ?? null,
    reviewedAt: j.reviewedAt ?? null
  }))
  const revision = current.queue?.revision
  const hasRevision = Number.isInteger(revision) && revision >= 1
  if (apply && !hasRevision && acceptMissingRevision !== true) {
    throw new Error(`queue_repair_revision_missing:${current.taskId}`)
  }
  const repaired = {
    ...current,
    jobs: replacementJobs,
    provenance: {
      ...(current.provenance && typeof current.provenance === 'object' && !Array.isArray(current.provenance) ? current.provenance : {}),
      repair: {
        at: now,
        reason,
        source: 'queue-repair/v1',
        jobs: replacementJobs.map((j) => j.type)
      }
    }
  }
  if (!apply) {
    return { ok: true, taskId: current.taskId, changed: true, applied: false, anomalies, task: repaired }
  }
  const written = writeTask(dir, repaired, { expectedRevision: hasRevision ? revision : null })
  return { ok: true, taskId: current.taskId, changed: true, applied: true, anomalies, task: written }
}

export function removeTask(dir, taskId) {
  for (const p of resolveQueueTaskPath(dir, taskId)) {
    if (existsSync(p)) rmSync(p, { force: true })
  }
}

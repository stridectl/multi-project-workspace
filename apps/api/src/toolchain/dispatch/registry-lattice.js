/**
 * REG-LATTICE-001 — case / task / job / work-item registry lattice.
 *
 * One lattice, four tiers, six legal transitions:
 *
 *   case <──promote (select exactly one option)──> task
 *   task <──prioritize (authorize + admit)───────> job
 *   job  <──schedule (bind a slot)───────────────> work-item
 *
 * and the reverse of each. Every transition is fail-closed, appends an immutable
 * history entry, and never destroys the source record's identity.
 *
 * Composition, not duplication: the case<->task pair delegates to
 * `./case-task-lifecycle.js` (SP-009), which remains the owner of those rules.
 *
 * Naming contract (SWARM-C-007): `schemas/work-item.schema.json` and this module
 * reserve "work-item" strictly for the scheduled (slot-bound) tier.
 * `case-task-lifecycle.createCaseOrTask` is the canonical factory for case|task
 * objects (`createWorkItem` remains there only as a deprecated compatibility alias).
 *
 * This module is pure: no filesystem or database access.
 */
import {
  canonicalContentHash,
  createTrioItem,
  promoteCaseToTask,
  demoteTaskToCase,
  promoteDiscoveryToTask,
  promoteDiscoveryToCase,
  demoteTaskToDiscovery,
  demoteCaseToDiscovery
} from './case-task-lifecycle.js'

export const TIERS = Object.freeze({
  WISHLIST: 'wishlist',
  DISCOVERY: 'discovery',
  CASE: 'case',
  TASK: 'task',
  TODO: 'todo',
  NEXT_STEP: 'next-step',
  JOB: 'job',
  WORK_ITEM: 'work-item'
})

/** authority: true means the transition grants execution power and needs an authorization ref. */
export const TRANSITIONS = Object.freeze({
  'wishlist>discovery': { authority: false },
  'wishlist>case': { authority: false },
  'wishlist>task': { authority: false },
  'discovery>wishlist': { authority: false },
  'case>wishlist': { authority: false },
  'task>wishlist': { authority: false },
  'todo>wishlist': { authority: false },
  'discovery>task': { authority: false },
  'discovery>case': { authority: false },
  'task>discovery': { authority: false },
  'case>discovery': { authority: false },
  'case>task': { authority: false },
  'task>case': { authority: false },
  'task>todo': { authority: false },
  'todo>task': { authority: false },
  'todo>case': { authority: false },
  'todo>discovery': { authority: false },
  'task>next-step': { authority: false },
  'todo>next-step': { authority: false },
  'next-step>discovery': { authority: false },
  'next-step>task': { authority: false },
  'next-step>case': { authority: false },
  'next-step>todo': { authority: false },
  'task>job': { authority: true },
  'job>task': { authority: false },
  'job>work-item': { authority: true },
  'work-item>job': { authority: false }
})

/** Source states from which a transition is legal. Absent state = not checked. */
const LEGAL_SOURCE_STATES = Object.freeze({
  'wishlist>discovery': Object.freeze(['open_wishlist', 'wishlist', 'deferred']),
  'wishlist>case': Object.freeze(['open_wishlist', 'wishlist', 'deferred']),
  'wishlist>task': Object.freeze(['open_wishlist', 'wishlist', 'deferred']),
  'discovery>wishlist': Object.freeze(['open_discovery', 'deferred']),
  'case>wishlist': Object.freeze(['open_case']),
  'task>wishlist': Object.freeze(['queued', 'awaiting_verification', 'failed']),
  'todo>wishlist': Object.freeze(['pending', 'claimed', 'blocked']),
  'discovery>task': Object.freeze(['open_discovery', 'deferred']),
  'discovery>case': Object.freeze(['open_discovery', 'deferred']),
  'task>discovery': Object.freeze(['queued', 'awaiting_verification', 'failed']),
  'case>discovery': Object.freeze(['open_case']),
  'case>task': Object.freeze(['open_case']),
  'task>case': Object.freeze(['queued', 'awaiting_verification', 'failed']),
  'task>todo': Object.freeze(['queued', 'awaiting_verification', 'failed']),
  'todo>task': Object.freeze(['pending', 'claimed', 'blocked']),
  'todo>case': Object.freeze(['pending', 'claimed', 'blocked']),
  'todo>discovery': Object.freeze(['pending', 'claimed', 'blocked']),
  'task>next-step': Object.freeze(['done', 'completed']),
  'todo>next-step': Object.freeze(['done', 'blocked']),
  'next-step>discovery': Object.freeze(['suggested']),
  'next-step>task': Object.freeze(['suggested']),
  'next-step>case': Object.freeze(['suggested']),
  'next-step>todo': Object.freeze(['suggested']),
  'task>job': Object.freeze(['queued']),
  'job>task': Object.freeze(['queued']),
  'job>work-item': Object.freeze(['queued']),
  'work-item>job': Object.freeze(['PENDING', 'ASSIGNED', 'BLOCKED'])
})

function nowIso() {
  return new Date().toISOString()
}

function transitionKey(fromTier, toTier) {
  return `${fromTier}>${toTier}`
}

/**
 * Fail-closed gate for every transition. Throws on an unknown tier, an illegal
 * pairing, a source state that may not move, or a missing authorization ref.
 */
export function assertLegalTransition(fromTier, toTier, record, ctx = {}) {
  if (!Object.values(TIERS).includes(fromTier)) throw new Error(`unknown_tier:${fromTier}`)
  if (!Object.values(TIERS).includes(toTier)) throw new Error(`unknown_tier:${toTier}`)
  const key = transitionKey(fromTier, toTier)
  const rule = TRANSITIONS[key]
  if (!rule) throw new Error(`illegal_transition:${key}`)

  const legalStates = LEGAL_SOURCE_STATES[key]
  const sourceState = record?.state ?? record?.status
  if (legalStates && sourceState !== undefined && !legalStates.includes(sourceState)) {
    throw new Error(`illegal_source_state:${key}:${sourceState}`)
  }

  if (rule.authority && !String(ctx.authorizationRef || '').trim()) {
    throw new Error(`transition_requires_authorization_ref:${key}`)
  }
  return true
}

/**
 * case -> task: select exactly one option. Owned by SP-009 (`case-task-lifecycle`), which
 * validates the source kind and the option id; this wrapper only adds lattice context.
 */
export function promoteCaseToTaskRecord(item, optionId, ctx = {}) {
  return promoteCaseToTask(item, optionId, {
    reason: ctx.reason || null,
    permissionClass: ctx.permissionClass ?? null,
    scope: ctx.scope ?? null,
    objective: ctx.objective,
    goal: ctx.goal,
    evidenceRefs: ctx.evidenceRefs,
    evidence: ctx.evidence,
    acceptanceCriteria: ctx.acceptanceCriteria,
    constraints: ctx.constraints,
    assumptions: ctx.assumptions
  })
}

/** task -> case: the work resolved to two or more viable options. Owned by SP-009. */
export function demoteTaskToCaseRecord(item, newOptions, ctx = {}) {
  return demoteTaskToCase(item, newOptions, { reason: ctx.reason || null, objective: ctx.objective, goal: ctx.goal, evidenceRefs: ctx.evidenceRefs, evidence: ctx.evidence, acceptanceCriteria: ctx.acceptanceCriteria, constraints: ctx.constraints, assumptions: ctx.assumptions })
}

/** discovery -> task: single clear option identified. Owned by SP-009. */
export function promoteDiscoveryToTaskRecord(item, option, ctx = {}) {
  return promoteDiscoveryToTask(item, option, {
    reason: ctx.reason || null,
    permissionClass: ctx.permissionClass ?? null,
    scope: ctx.scope ?? null,
    objective: ctx.objective,
    goal: ctx.goal,
    evidenceRefs: ctx.evidenceRefs,
    evidence: ctx.evidence,
    acceptanceCriteria: ctx.acceptanceCriteria,
    constraints: ctx.constraints,
    assumptions: ctx.assumptions
  })
}

/** discovery -> case: multiple viable options identified. Owned by SP-009. */
export function promoteDiscoveryToCaseRecord(item, newOptions, ctx = {}) {
  return promoteDiscoveryToCase(item, newOptions, { reason: ctx.reason || null, objective: ctx.objective, goal: ctx.goal, evidenceRefs: ctx.evidenceRefs, evidence: ctx.evidence, acceptanceCriteria: ctx.acceptanceCriteria, constraints: ctx.constraints, assumptions: ctx.assumptions })
}

/** task -> discovery: root cause or single option invalidated. Owned by SP-009. */
export function demoteTaskToDiscoveryRecord(item, ctx = {}) {
  return demoteTaskToDiscovery(item, { reason: ctx.reason || null, objective: ctx.objective, goal: ctx.goal, evidenceRefs: ctx.evidenceRefs, evidence: ctx.evidence, acceptanceCriteria: ctx.acceptanceCriteria, constraints: ctx.constraints, assumptions: ctx.assumptions })
}

/** case -> discovery: all case options rejected or inconclusive. Owned by SP-009. */
export function demoteCaseToDiscoveryRecord(item, ctx = {}) {
  return demoteCaseToDiscovery(item, { reason: ctx.reason || null, objective: ctx.objective, goal: ctx.goal, evidenceRefs: ctx.evidenceRefs, evidence: ctx.evidence, acceptanceCriteria: ctx.acceptanceCriteria, constraints: ctx.constraints, assumptions: ctx.assumptions })
}

function inferredTier(record) {
  if (record?.kind && Object.values(TIERS).includes(record.kind)) return record.kind
  if (record?.todoId || record?.todo_id) return TIERS.TODO
  if (record?.suggestion && record?.source) return TIERS.NEXT_STEP
  return null
}

function recordId(record) {
  return record?.id ?? record?.taskId ?? record?.todoId ?? record?.todo_id ?? record?.workItemId ?? null
}

function recordHistory(record) {
  if (Array.isArray(record?.history)) return record.history
  if (Array.isArray(record?.metadata?.history)) return record.metadata.history
  return []
}

function mergeArtifacts(record, ctx = {}) {
  const prev = Array.isArray(record?.artifacts)
    ? record.artifacts
    : Array.isArray(record?.metadata?.artifacts)
      ? record.metadata.artifacts
      : []
  const next = Array.isArray(ctx.artifacts) ? ctx.artifacts : []
  const seen = new Set()
  const out = []
  for (const item of [...prev, ...next]) {
    if (!item) continue
    const normalized = typeof item === 'string'
      ? { path: item.trim() }
      : { ...item, path: String(item.path || item.ref || item.id || '').trim() }
    if (!normalized.path || seen.has(normalized.path)) continue
    seen.add(normalized.path)
    out.push(normalized)
  }
  return out
}

function lifecycleMetadata(record, ctx = {}) {
  const metadata = record?.metadata && typeof record.metadata === 'object' ? record.metadata : {}
  const artifacts = mergeArtifacts(record, ctx)
  return {
    objective: ctx.objective ?? record?.objective ?? record?.intent?.objective ?? metadata.objective,
    goal: ctx.goal ?? record?.goal ?? record?.intent?.goal ?? metadata.goal,
    reason: ctx.reason ?? record?.reason ?? record?.intent?.reason ?? metadata.reason,
    evidence: ctx.evidence ?? record?.evidence ?? metadata.evidence,
    evidenceRefs: ctx.evidenceRefs ?? record?.evidenceRefs ?? metadata.evidenceRefs,
    acceptanceCriteria: ctx.acceptanceCriteria ?? record?.acceptanceCriteria ?? metadata.acceptanceCriteria,
    constraints: ctx.constraints ?? record?.constraints ?? metadata.constraints,
    assumptions: ctx.assumptions ?? record?.assumptions ?? metadata.assumptions,
    scope: ctx.scope ?? record?.scope ?? metadata.scope,
    provenance: ctx.provenance ?? record?.provenance ?? metadata.provenance,
    ...(artifacts.length > 0 ? { artifacts } : {})
  }
}

export function promoteWishlistToDiscoveryRecord(item, ctx = {}) {
  const at = nowIso()
  const created = createTrioItem({
    id: ctx.id || recordId(item),
    title: ctx.title || item.title || item.summary || String(recordId(item)),
    options: [],
    priority: ctx.priority || item.priority || 'P2',
    costTier: ctx.costTier || item.costTier || 'local',
    ...lifecycleMetadata(item, ctx)
  })
  const promoted = {
    ...created,
    sourceWishlistId: String(recordId(item)),
    history: [...recordHistory(item), ...created.history, { event: 'promoted_wishlist_to_discovery', wishlistId: String(recordId(item)), reason: ctx.reason || null, at }]
  }
  return { ...promoted, contentHash: canonicalContentHash(promoted) }
}

export function promoteWishlistToCaseRecord(item, options, ctx = {}) {
  const at = nowIso()
  const created = createTrioItem({
    id: ctx.id || recordId(item),
    title: ctx.title || item.title || item.summary || String(recordId(item)),
    options,
    priority: ctx.priority || item.priority || 'P2',
    costTier: ctx.costTier || item.costTier || 'local',
    ...lifecycleMetadata(item, ctx)
  })
  if (created.kind !== TIERS.CASE) throw new Error(`wishlist_case_requires_multiple_options:${options?.length ?? 0}`)
  const promoted = {
    ...created,
    sourceWishlistId: String(recordId(item)),
    history: [...recordHistory(item), ...created.history, { event: 'promoted_wishlist_to_case', wishlistId: String(recordId(item)), reason: ctx.reason || null, at }]
  }
  return { ...promoted, contentHash: canonicalContentHash(promoted) }
}

export function promoteWishlistToTaskRecord(item, option, ctx = {}) {
  const at = nowIso()
  const chosen = Array.isArray(option) ? option : (option ? [option] : [ctx.title || item.title || item.summary || String(recordId(item))])
  const created = createTrioItem({
    id: ctx.id || recordId(item),
    title: ctx.title || item.title || item.summary || String(recordId(item)),
    options: chosen,
    priority: ctx.priority || item.priority || 'P2',
    costTier: ctx.costTier || item.costTier || 'local',
    ...lifecycleMetadata(item, ctx)
  })
  if (created.kind !== TIERS.TASK) throw new Error(`wishlist_task_requires_single_option:${chosen.length}`)
  const promoted = {
    ...created,
    sourceWishlistId: String(recordId(item)),
    history: [...recordHistory(item), ...created.history, { event: 'promoted_wishlist_to_task', wishlistId: String(recordId(item)), reason: ctx.reason || null, at }]
  }
  return { ...promoted, contentHash: canonicalContentHash(promoted) }
}

export function demoteToWishlistRecord(item, fromTier, ctx = {}) {
  const at = nowIso()
  const id = ctx.id || recordId(item)
  const wishlist = {
    id: String(id),
    kind: TIERS.WISHLIST,
    state: 'open_wishlist',
    title: ctx.title || item.title || item.summary || String(id),
    priority: ctx.priority || item.priority || 'P3',
    costTier: ctx.costTier || item.costTier || 'local',
    sourceTier: fromTier,
    sourceId: String(recordId(item)),
    ...lifecycleMetadata(item, ctx),
    history: [...recordHistory(item), { event: `demoted_${fromTier}_to_wishlist`, sourceId: String(recordId(item)), reason: ctx.reason || null, at }]
  }
  return { ...wishlist, contentHash: canonicalContentHash(wishlist) }
}

function nextStepSuggestion(record, ctx) {
  const suggestion = ctx.nextStepSuggestion
    ?? record?.nextStepSuggestion
    ?? record?.externalCompletion?.nextStepSuggestion
    ?? record?.history?.at?.(-1)?.nextStepSuggestion
    ?? record?.metadata?.history?.at?.(-1)?.nextStepSuggestion
  if (typeof suggestion !== 'string' || !suggestion.trim()) {
    throw new Error('next_step_suggestion_required')
  }
  return suggestion.trim()
}

function createNextStepRecord(record, fromTier, ctx = {}) {
  const suggestion = nextStepSuggestion(record, ctx)
  const sourceId = recordId(record)
  if (sourceId === null) throw new Error('next_step_source_id_required')
  const id = ctx.id || `NEXT-${canonicalContentHash({ fromTier, sourceId: String(sourceId), suggestion }).slice(0, 16)}`
  const at = nowIso()
  const nextStep = {
    id,
    kind: TIERS.NEXT_STEP,
    state: 'suggested',
    title: suggestion,
    suggestion,
    source: { tier: fromTier, id: String(sourceId) },
    parentTaskId: fromTier === TIERS.TODO ? (record.taskId ?? record.task_id ?? null) : null,
    ...lifecycleMetadata(record, ctx),
    history: [{ event: 'next_step_suggested', sourceTier: fromTier, sourceId: String(sourceId), at }]
  }
  return { ...nextStep, contentHash: canonicalContentHash(nextStep) }
}

function promoteNextStepRecord(record, toTier, ctx = {}) {
  const options = Array.isArray(ctx.options)
    ? ctx.options
    : [{ id: 'opt-1', label: record.suggestion }]
  const expectedTier = options.length === 0
    ? TIERS.DISCOVERY
    : options.length === 1
      ? (ctx.parentTaskId || record.parentTaskId ? TIERS.TODO : TIERS.TASK)
      : TIERS.CASE
  if (toTier !== expectedTier) {
    throw new Error(`next_step_option_count_routes_to:${expectedTier}:${options.length}`)
  }

  const at = nowIso()
  if (toTier === TIERS.TODO) {
    const parentTaskId = ctx.parentTaskId ?? record.parentTaskId
    if (!parentTaskId) throw new Error('next_step_todo_parent_task_required')
    const todoId = ctx.todoId ?? ctx.id
    if (!todoId) throw new Error('todo_id_required')
    const todo = {
      id: todoId,
      todoId,
      kind: TIERS.TODO,
      taskId: String(parentTaskId),
      seq: ctx.seq ?? null,
      title: ctx.title || record.suggestion,
      status: 'pending',
      ...lifecycleMetadata(record, ctx),
      sourceNextStepId: record.id,
      history: [...recordHistory(record), { event: 'promoted_next_step_to_todo', nextStepId: record.id, parentTaskId: String(parentTaskId), at }]
    }
    return { ...todo, contentHash: canonicalContentHash(todo) }
  }

  const created = createTrioItem({
    id: ctx.id || `${record.id}-${toTier}`,
    title: ctx.title || record.suggestion,
    options,
    priority: ctx.priority || record.priority || 'P2',
    costTier: ctx.costTier || record.costTier || 'daily',
    origin: 'system',
    ...lifecycleMetadata(record, ctx),
    provenance: {
      ...(record.provenance || {}),
      ...(ctx.provenance || {}),
      sourceNextStepId: record.id,
      sourceRecord: record.source
    }
  })
  const promoted = {
    ...created,
    ...(record.parentTaskId ? { parentTaskId: record.parentTaskId } : {}),
    sourceNextStepId: record.id,
    history: [...recordHistory(record), ...created.history, { event: `promoted_next_step_to_${toTier}`, nextStepId: record.id, at }],
  }
  return { ...promoted, contentHash: canonicalContentHash(promoted) }
}

/**
 * Unified record-level promotion/demotion entrypoint for discoveries, cases,
 * tasks, todos, and completion next steps. Registry adapters persist the returned
 * descriptor; every transition carries source identity and appends history.
 * Next-step routing follows the shared 0/1/>1 option rule: discovery/task-or-todo/case.
 */
export function transitionWorkRecord(record, toTier, ctx = {}) {
  const fromTier = ctx.fromTier || inferredTier(record)
  if (!fromTier) throw new Error('source_tier_required')
  assertLegalTransition(fromTier, toTier, record, ctx)

  if (fromTier === TIERS.WISHLIST && toTier === TIERS.DISCOVERY) {
    return promoteWishlistToDiscoveryRecord(record, ctx)
  }
  if (fromTier === TIERS.WISHLIST && toTier === TIERS.CASE) {
    return promoteWishlistToCaseRecord(record, ctx.options, ctx)
  }
  if (fromTier === TIERS.WISHLIST && toTier === TIERS.TASK) {
    return promoteWishlistToTaskRecord(record, ctx.option, ctx)
  }
  if (toTier === TIERS.WISHLIST && [TIERS.DISCOVERY, TIERS.CASE, TIERS.TASK, TIERS.TODO].includes(fromTier)) {
    return demoteToWishlistRecord(record, fromTier, ctx)
  }
  if (fromTier === TIERS.DISCOVERY && toTier === TIERS.TASK) {
    return promoteDiscoveryToTaskRecord(record, ctx.option, ctx)
  }
  if (fromTier === TIERS.DISCOVERY && toTier === TIERS.CASE) {
    return promoteDiscoveryToCaseRecord(record, ctx.options, ctx)
  }
  if (fromTier === TIERS.CASE && toTier === TIERS.TASK) {
    return promoteCaseToTaskRecord(record, ctx.optionId, ctx)
  }
  if (fromTier === TIERS.TASK && toTier === TIERS.CASE) {
    return demoteTaskToCaseRecord(record, ctx.options, ctx)
  }
  if (fromTier === TIERS.TASK && toTier === TIERS.DISCOVERY) {
    return demoteTaskToDiscoveryRecord(record, ctx)
  }
  if (fromTier === TIERS.CASE && toTier === TIERS.DISCOVERY) {
    return demoteCaseToDiscoveryRecord(record, ctx)
  }
  if (fromTier === TIERS.TASK && toTier === TIERS.TODO) {
    const todoId = ctx.todoId ?? ctx.id
    const parentTaskId = ctx.parentTaskId ?? recordId(record)
    if (!todoId) throw new Error('todo_id_required')
    if (!parentTaskId) throw new Error('todo_parent_task_required')
    if (typeof ctx.title !== 'string' || !ctx.title.trim()) throw new Error('todo_title_required')
    const todo = {
      id: todoId,
      todoId,
      kind: TIERS.TODO,
      taskId: String(parentTaskId),
      seq: ctx.seq ?? null,
      title: ctx.title.trim(),
      status: 'pending',
      allowlist: Array.isArray(ctx.allowlist) ? [...new Set(ctx.allowlist)] : [],
      ...lifecycleMetadata(record, ctx),
      sourceTaskId: String(parentTaskId),
      history: [...recordHistory(record), { event: 'task_decomposed_to_todo', taskId: String(parentTaskId), todoId, reason: ctx.reason || null, at: nowIso() }]
    }
    return { ...todo, contentHash: canonicalContentHash(todo) }
  }
  if (fromTier === TIERS.TODO && toTier === TIERS.TASK) {
    const todoId = record.todoId ?? record.todo_id ?? record.id
    const taskId = ctx.id || `TASK-${todoId}`
    const title = ctx.title || record.title
    const created = createTrioItem({
      id: taskId,
      title,
      options: [ctx.option || title],
      priority: ctx.priority || record.priority || 'P2',
      costTier: ctx.costTier || record.costTier || 'daily',
      ...lifecycleMetadata(record, ctx)
    })
    const promoted = {
      ...created,
      parentTaskId: record.taskId ?? record.task_id ?? null,
      sourceTodoId: String(todoId),
      history: [...recordHistory(record), ...created.history, { event: 'promoted_todo_to_task', todoId: String(todoId), reason: ctx.reason || null, at: nowIso() }],
    }
    return { ...promoted, contentHash: canonicalContentHash(promoted) }
  }
  if (fromTier === TIERS.TODO && (toTier === TIERS.CASE || toTier === TIERS.DISCOVERY)) {
    const options = toTier === TIERS.DISCOVERY ? [] : ctx.options
    const created = createTrioItem({
      id: ctx.id || `WORK-${record.todoId ?? record.todo_id ?? record.id}`,
      title: ctx.title || record.title,
      options,
      priority: ctx.priority || record.priority || 'P2',
      costTier: ctx.costTier || record.costTier || 'daily',
      ...lifecycleMetadata(record, ctx)
    })
    if (created.kind !== toTier) throw new Error(`todo_option_count_routes_to:${created.kind}:${options?.length ?? 0}`)
    const todoId = record.todoId ?? record.todo_id ?? record.id
    const promoted = {
      ...created,
      parentTaskId: record.taskId ?? record.task_id ?? null,
      sourceTodoId: String(todoId),
      history: [...recordHistory(record), ...created.history, { event: `demoted_todo_to_${toTier}`, todoId: String(todoId), reason: ctx.reason || null, at: nowIso() }],
    }
    return { ...promoted, contentHash: canonicalContentHash(promoted) }
  }
  if ((fromTier === TIERS.TASK || fromTier === TIERS.TODO) && toTier === TIERS.NEXT_STEP) {
    return createNextStepRecord(record, fromTier, ctx)
  }
  if (fromTier === TIERS.NEXT_STEP && [TIERS.DISCOVERY, TIERS.TASK, TIERS.CASE, TIERS.TODO].includes(toTier)) {
    return promoteNextStepRecord(record, toTier, ctx)
  }
  throw new Error(`illegal_transition:${fromTier}>${toTier}`)
}

function defaultJobPlan() {
  return [{ type: 'plan', status: 'pending' }]
}

/**
 * task -> job: admit an authorized board task into the job registry at a priority,
 * carrying an explicit job plan. Requires an authorization reference.
 */
export function prioritizeTaskAsJob(task, {
  priority = 'P2',
  jobPlan = null,
  authorizationRef = null,
  jobId = null,
  reason = null
} = {}) {
  assertLegalTransition(TIERS.TASK, TIERS.JOB, task, { authorizationRef })
  const taskId = task?.taskId ?? task?.id
  if (taskId === undefined || taskId === null) throw new Error('prioritize_requires_task_id')
  return {
    jobId: jobId || `JOB-${taskId}`,
    taskId,
    title: task.title ?? null,
    priority,
    state: 'queued',
    jobPlan: Array.isArray(jobPlan) ? jobPlan : defaultJobPlan(),
    originTier: TIERS.TASK,
    originId: String(taskId),
    authorizationRef: String(authorizationRef),
    history: [{
      event: 'promoted_to_job',
      sourceTaskId: String(taskId),
      reason: reason || null,
      at: nowIso()
    }]
  }
}

/**
 * job -> task: withdraw a queued job from the registry. The board task is untouched;
 * the returned descriptor points back at the job so nothing is lost.
 */
export function deprioritizeJobAsTask(job, ctx = {}) {
  assertLegalTransition(TIERS.JOB, TIERS.TASK, job, ctx)
  return {
    kind: TIERS.TASK,
    id: job.taskId,
    title: job.title ?? null,
    state: 'queued',
    parentJobId: job.jobId ?? null,
    parentCaseId: job.parentCaseId ?? null,
    history: [{
      event: 'demoted_to_task',
      jobState: 'deprioritized',
      reason: ctx.reason || null,
      at: nowIso()
    }]
  }
}

/**
 * job -> work-item: bind a queued job to a concrete slot/run/worker. The resulting
 * record carries the core fields of `schemas/work-item.schema.json`; scheduling-only
 * fields (`slotRef`, `runRef`, `scheduledAt`) live beside them.
 */
export function scheduleJobAsWorkItem(job, {
  slotRef = null,
  runRef = null,
  workerId = null,
  sessionId = null,
  quotaPool = null,
  authorizationRef = null,
  policyVersion = 'swarm-plan-v1',
  reason = null
} = {}) {
  assertLegalTransition(TIERS.JOB, TIERS.WORK_ITEM, job, { authorizationRef })
  if (!slotRef) throw new Error(`schedule_requires_slot:${job?.jobId}`)
  const now = nowIso()
  return {
    workItemId: `WI-${job.jobId}`,
    jobId: job.jobId,
    taskId: job.taskId,
    title: job.title ?? null,
    status: 'ASSIGNED',
    origin: 'job-registry',
    assignedParent: workerId ?? null,
    assignedSiblings: [],
    policyVersion,
    authorizationRef: String(authorizationRef),
    mutationClass: 'REVERSIBLE_MUTATE',
    scope: [],
    sessionId: sessionId ?? null,
    quotaPool: quotaPool ?? null,
    slotRef,
    runRef: runRef ?? null,
    scheduledAt: now,
    createdAt: now,
    updatedAt: now,
    history: [{
      event: 'scheduled_from_job',
      jobState: 'queued',
      slotRef,
      reason: reason || null,
      at: now
    }]
  }
}

/** work-item -> job: release the slot and return the job to the queued registry tier. */
export function descheduleWorkItemAsJob(workItem, ctx = {}) {
  assertLegalTransition(TIERS.WORK_ITEM, TIERS.JOB, workItem, ctx)
  const now = nowIso()
  const releasedSlotRef = workItem.slotRef ?? null
  return {
    jobId: workItem.jobId,
    taskId: workItem.taskId,
    title: workItem.title ?? null,
    priority: workItem.priority ?? 'P2',
    state: 'queued',
    jobPlan: Array.isArray(workItem.jobPlan) ? workItem.jobPlan : [],
    originTier: TIERS.WORK_ITEM,
    originId: workItem.workItemId ?? null,
    authorizationRef: workItem.authorizationRef ?? null,
    slotRef: null,
    runRef: null,
    releasedSlotRef,
    history: [{
      event: 'descheduled_to_job',
      releasedSlotRef,
      reason: ctx.reason || null,
      at: now
    }]
  }
}

/** Ordered, immutable history projection for a record. */
export function transitionLog(record) {
  return Array.isArray(record?.history) ? [...record.history] : []
}

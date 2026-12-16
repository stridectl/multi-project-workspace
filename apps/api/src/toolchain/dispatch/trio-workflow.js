/**
 * Storage-backed Discovery <-> Case <-> Task trio workflow orchestrator.
 *
 * Bridges the pure transition rules in `case-task-lifecycle.js` + `registry-lattice.js`
 * with the three canonical stores:
 * - discoveries: `discoveries.sqlite` (`discovery-registry.js`)
 * - cases:       `cases.sqlite` (`case-registry.js`)
 * - tasks:       `active/queue/active/task-<id>.json` (legacy `<id>.json` readable)
 *
 * Guarantees:
 * - Dry-run by default (`apply: false`): never mutates disk unless explicitly requested.
 * - Fail-closed on missing IDs, duplicate IDs across stores, illegal transitions,
 *   or invalid option counts.
 * - Write-before-delete ordering on `apply: true` so a write failure never loses the source record.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'
import { appendLifecycleTransition } from './lifecycle-audit.js'
import {
  queueFileStemAccepts,
  queueTaskFileName,
  resolveQueueTaskPath,
  writeTask as writeQueueTask
} from './job-queue.js'
import {
  deleteDiscovery,
  getDiscovery,
  readDiscoveries,
  writeDiscovery
} from './discovery-registry.js'
import {
  deleteCase,
  readCase,
  readCases,
  writeCase
} from './case-registry.js'
import {
  recordTaskVerification,
  setDiscoveryDisposition
} from './case-task-lifecycle.js'
import {
  assertLegalTransition,
  demoteCaseToDiscoveryRecord,
  demoteTaskToCaseRecord,
  demoteTaskToDiscoveryRecord,
  promoteCaseToTaskRecord,
  promoteDiscoveryToCaseRecord,
  promoteDiscoveryToTaskRecord,
  transitionWorkRecord
} from './registry-lattice.js'

function resolveDirs(opts = {}) {
  const paths = statePaths(opts.env || process.env)
  return {
    wishlistDir: opts.wishlistDir || paths.wishlistDir,
    discoveriesDir: opts.discoveriesDir || paths.discoveriesDir,
    casesDir: opts.casesDir || paths.casesDir,
    queueActiveDir: opts.queueActiveDir || paths.queueActiveDir,
    todosDir: opts.todosDir || paths.todosDir,
    artifactsDir: opts.artifactsDir || paths.artifactsDir,
    auditDir: opts.auditDir || paths.root
  }
}

function assertSafeId(id) {
  const s = String(id || '').trim()
  if (!s || /[/\\]|\.\./.test(s)) {
    throw new Error(`invalid_trio_id:${id}`)
  }
  return s
}

function taskFilePath(queueActiveDir, id) {
  return join(queueActiveDir, queueTaskFileName(assertSafeId(id)))
}

function toQueueNative(record) {
  // Promotion into the queue strips the discovery namespace prefix: queue
  // taskIds never occupy disc-* (job-queue write guard); origin stays in provenance.registryId.
  const taskId = assertSafeId(record?.taskId ?? record?.id).replace(/^disc-/, '')
  const { id: _legacyId, ...rest } = record || {}
  const jobs = Array.isArray(rest.jobs) && rest.jobs.length
    ? rest.jobs
    : [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
  const provenance = {
    ...(rest.provenance && typeof rest.provenance === 'object' ? rest.provenance : {}),
    ...(record?.id && record.id !== taskId ? { registryId: record.id } : {}),
    ...(record?.parentDiscoveryId ? { parentDiscoveryId: record.parentDiscoveryId } : {}),
    ...(record?.parentCaseId ? { parentCaseId: record.parentCaseId } : {}),
    registryKind: rest.kind || 'task'
  }
  return {
    ...rest,
    taskId,
    state: rest.state || 'queued',
    jobs,
    provenance
  }
}

function readTasks(queueActiveDir) {
  if (!queueActiveDir || !existsSync(queueActiveDir)) return []
  const entries = []
  for (const name of readdirSync(queueActiveDir).sort()) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(readFileSync(join(queueActiveDir, name), 'utf8'))
      if (!raw || typeof raw !== 'object') continue
      const stem = name.replace(/\.json$/, '')
      const stemDerivedId = stem.startsWith('task-') ? stem.slice('task-'.length) : stem
      const id = String(raw.taskId || raw.id || stemDerivedId)
      entries.push({
        stem,
        id,
        accepted: queueFileStemAccepts(stem, id),
        isTaskShape: stem === `task-${id}` && !id.startsWith('disc-'),
        record: {
          ...raw,
          id,
          taskId: raw.taskId || id,
          kind: raw.kind || 'task',
          state: raw.state || 'queued'
        }
      })
    } catch {
      // ignore malformed JSON files during read-only listing
    }
  }
  const acceptedIds = new Set(entries.filter((e) => e.accepted).map((e) => e.id))
  const byId = new Map()
  for (const entry of entries) {
    if (!entry.accepted && acceptedIds.has(entry.id)) continue
    const existing = byId.get(entry.id)
    if (!existing || (entry.isTaskShape && !existing.isTaskShape)) {
      byId.set(entry.id, entry)
    }
  }
  return [...byId.values()].map((e) => e.record)
}

function readTask(queueActiveDir, id) {
  const safeId = assertSafeId(id)
  const file = [taskFilePath(queueActiveDir, safeId), ...resolveQueueTaskPath(queueActiveDir, safeId)]
    .find((candidate) => existsSync(candidate))
  if (!file) return null
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  return {
    ...raw,
    id: String(raw.id || raw.taskId || safeId),
    taskId: raw.taskId || String(raw.id || safeId),
    kind: raw.kind || 'task',
    state: raw.state || 'queued'
  }
}

function writeTask(queueActiveDir, record) {
  const normalized = toQueueNative(record)
  return writeQueueTask(queueActiveDir, normalized)
}

function deleteTask(queueActiveDir, id) {
  const safeId = assertSafeId(id)
  let deleted = false
  for (const file of resolveQueueTaskPath(queueActiveDir, safeId)) {
    if (existsSync(file)) {
      unlinkSync(file)
      deleted = true
    }
  }
  return deleted
}

function readJsonStore(dir, kind, defaultState) {
  if (!dir || !existsSync(dir)) return []
  const items = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      const id = raw.id || raw.todoId || name.slice(0, -5)
      items.push({ ...raw, id: String(id), kind, state: raw.state || raw.status || defaultState })
    } catch { /* ignore unreadable json */ }
  }
  return items
}

function readJsonItem(dir, id, kind, defaultState) {
  const file = join(dir, `${assertSafeId(id)}.json`)
  if (!existsSync(file)) return null
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  return { ...raw, id: String(raw.id || raw.todoId || id), kind, state: raw.state || raw.status || defaultState }
}

function writeJsonItem(dir, record, kind, defaultState) {
  const id = assertSafeId(record.id || record.todoId)
  mkdirSync(dir, { recursive: true })
  const next = { ...record, id, kind, state: record.state || record.status || defaultState, updatedAt: new Date().toISOString() }
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

function deleteJsonItem(dir, id) {
  const file = join(dir, `${assertSafeId(id)}.json`)
  if (!existsSync(file)) return false
  unlinkSync(file)
  return true
}

/**
 * Strictly read-only listing across wishlists, discoveries, cases, tasks, and todos.
 */
export function listTrioItems(opts = {}) {
  const { wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir } = resolveDirs(opts)
  const kindFilter = opts.kind ? String(opts.kind).trim().toLowerCase() : null
  const wishlists = (!kindFilter || kindFilter === 'wishlist') ? readJsonStore(wishlistDir, 'wishlist', 'open_wishlist') : []
  const discoveries = (!kindFilter || kindFilter === 'discovery') ? readDiscoveries(discoveriesDir) : []
  const cases = (!kindFilter || kindFilter === 'case') ? readCases(casesDir) : []
  const tasks = (!kindFilter || kindFilter === 'task') ? readTasks(queueActiveDir) : []
  const todos = (!kindFilter || kindFilter === 'todo') ? readJsonStore(todosDir, 'todo', 'pending') : []
  return {
    wishlists,
    discoveries,
    cases,
    tasks,
    todos,
    counts: {
      wishlists: wishlists.length,
      discoveries: discoveries.length,
      cases: cases.length,
      tasks: tasks.length,
      todos: todos.length
    }
  }
}

/**
 * Locate an item by ID across all five stores. Fails closed if the ID exists
 * in more than one store (split-brain guard).
 */
export function findTrioItem(id, opts = {}) {
  const safeId = assertSafeId(id)
  const { wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir } = resolveDirs(opts)
  const matches = []
  const wish = readJsonItem(wishlistDir, safeId, 'wishlist', 'open_wishlist')
  if (wish) matches.push({ kind: 'wishlist', record: wish, store: wishlistDir })
  const disc = getDiscovery(discoveriesDir, safeId)
  if (disc) matches.push({ kind: 'discovery', record: disc, store: discoveriesDir })
  const kase = readCase(casesDir, safeId)
  if (kase) matches.push({ kind: 'case', record: kase, store: casesDir })
  const task = readTask(queueActiveDir, safeId)
  if (task) matches.push({ kind: 'task', record: task, store: queueActiveDir })
  const todo = readJsonItem(todosDir, safeId, 'todo', 'pending')
  if (todo) matches.push({ kind: 'todo', record: todo, store: todosDir })

  if (matches.length === 0) return null
  if (matches.length > 1) {
    throw new Error(`trio_duplicate_id_across_stores:${safeId}:${matches.map((m) => m.kind).join(',')}`)
  }
  return matches[0]
}

/**
 * Execute (or dry-run) a Discovery <-> Case <-> Task promotion or demotion.
 */
export function transitionTrioItem({
  id,
  toKind,
  option = null,
  options = [],
  optionId = null,
  reason = null,
  permissionClass = null,
  scope = null,
  objective = null,
  goal = null,
  evidenceRefs = [],
  evidence = null,
  acceptanceCriteria = [],
  constraints = [],
  assumptions = [],
  artifacts = [],
  todoId = null,
  title = null,
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const targetKind = String(toKind || '').trim().toLowerCase()
  const dirs = resolveDirs({ wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir, auditDir, env })

  const found = findTrioItem(safeId, dirs)
  if (!found) {
    throw new Error(`trio_item_not_found:${safeId}`)
  }
  const { kind: fromKind, record: before } = found
  assertLegalTransition(fromKind, targetKind, before)

  const ctx = {
    fromTier: fromKind,
    reason: reason || null,
    permissionClass: permissionClass ?? null,
    scope: scope ?? null,
    objective,
    goal,
    evidenceRefs,
    evidence,
    acceptanceCriteria,
    constraints,
    assumptions,
    artifacts,
    option: option ?? (Array.isArray(options) && options.length === 1 ? options[0] : null),
    options,
    optionId: optionId || (typeof option === 'string' ? option : option?.id),
    todoId: todoId || (targetKind === 'todo' ? `${safeId}-TODO-1` : null),
    title: title || before.title || before.summary || safeId
  }
  let after
  const key = `${fromKind}>${targetKind}`
  if (key === 'discovery>task') {
    const single = option ?? (Array.isArray(options) && options.length === 1 ? options[0] : options)
    after = promoteDiscoveryToTaskRecord(before, single, ctx)
  } else if (key === 'discovery>case') {
    after = promoteDiscoveryToCaseRecord(before, options, ctx)
  } else if (key === 'case>task') {
    const chosenId = optionId || (typeof option === 'string' ? option : option?.id)
    after = promoteCaseToTaskRecord(before, chosenId, ctx)
  } else if (key === 'task>case') {
    after = demoteTaskToCaseRecord(before, options, ctx)
  } else if (key === 'task>discovery') {
    after = demoteTaskToDiscoveryRecord(before, ctx)
  } else if (key === 'case>discovery') {
    after = demoteCaseToDiscoveryRecord(before, ctx)
  } else {
    after = transitionWorkRecord(before, targetKind, ctx)
  }
  if (artifacts.length > 0 && !after.artifacts) {
    after = { ...after, artifacts }
  }

  if (!apply) {
    return {
      ok: true,
      mode: 'dry-run',
      transition: key,
      id: safeId,
      fromKind,
      toKind: targetKind,
      before,
      after
    }
  }

  // Write-before-delete for crash safety
  let persisted
  if (targetKind === 'wishlist') {
    persisted = writeJsonItem(dirs.wishlistDir, after, 'wishlist', 'open_wishlist')
  } else if (targetKind === 'discovery') {
    persisted = writeDiscovery(dirs.discoveriesDir, after)
  } else if (targetKind === 'case') {
    persisted = writeCase(dirs.casesDir, after)
  } else if (targetKind === 'task') {
    persisted = writeTask(dirs.queueActiveDir, after)
  } else if (targetKind === 'todo') {
    persisted = writeJsonItem(dirs.todosDir, after, 'todo', 'pending')
  }

  if (fromKind === 'wishlist') {
    deleteJsonItem(dirs.wishlistDir, safeId)
  } else if (fromKind === 'discovery') {
    deleteDiscovery(dirs.discoveriesDir, safeId)
  } else if (fromKind === 'case') {
    deleteCase(dirs.casesDir, safeId)
  } else if (fromKind === 'task' && targetKind !== 'todo') {
    deleteTask(dirs.queueActiveDir, safeId)
  } else if (fromKind === 'todo') {
    deleteJsonItem(dirs.todosDir, safeId)
  }

  appendLifecycleTransition(dirs.auditDir, {
    event: 'registry_transition_applied',
    transition: key,
    fromKind,
    toKind: targetKind,
    sourceId: safeId,
    targetId: String(persisted?.id ?? persisted?.taskId ?? persisted?.todoId ?? safeId),
    reason: reason || null,
    optionCount: Array.isArray(persisted?.options) ? persisted.options.length : null
  })
  return {
    ok: true,
    mode: 'applied',
    transition: key,
    id: safeId,
    fromKind,
    toKind: targetKind,
    before,
    after: persisted
  }
}

/**
 * Non-destructive discovery disposition (`deferred | rejected | superseded | open_discovery`).
 * Keeps the record in `discoveries.sqlite` so detectors do not re-file dismissed findings.
 */
export function disposeDiscovery({
  id,
  disposition,
  reason = null,
  actor = 'operator',
  apply = false,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const dirs = resolveDirs({ discoveriesDir, casesDir, queueActiveDir, env })
  const before = getDiscovery(dirs.discoveriesDir, safeId)
  if (!before) {
    throw new Error(`trio_discovery_not_found:${safeId}`)
  }
  const after = setDiscoveryDisposition(before, disposition, { reason, actor })
  if (!apply) {
    return { ok: true, mode: 'dry-run', id: safeId, disposition: after.state, before, after }
  }
  const persisted = writeDiscovery(dirs.discoveriesDir, after)
  return { ok: true, mode: 'applied', id: safeId, disposition: persisted.state, before, after: persisted }
}

/**
 * Record an independent verification verdict on a task, with optional chained demotion
 * (`demoteTo: 'case' | 'discovery'`) when the verdict is `failed` or `inconclusive`.
 */
export function verifyTask({
  id,
  verdict,
  verifierKind = 'operator',
  evidenceRefs = [],
  reason = null,
  demoteTo = null,
  options = [],
  apply = false,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const dirs = resolveDirs({ discoveriesDir, casesDir, queueActiveDir, env })
  const before = readTask(dirs.queueActiveDir, safeId)
  if (!before) {
    throw new Error(`trio_task_not_found:${safeId}`)
  }
  const verified = recordTaskVerification(before, { verdict, verifierKind, evidenceRefs, reason })
  const wantDemote = demoteTo ? String(demoteTo).trim().toLowerCase() : null
  if (wantDemote && verified.state === 'verified') {
    throw new Error(`cannot_demote_verified_task:${safeId}`)
  }

  if (!apply) {
    let demotionPreview = null
    if (wantDemote) {
      assertLegalTransition('task', wantDemote, verified)
      demotionPreview = wantDemote === 'case'
        ? demoteTaskToCaseRecord(verified, options, { reason: reason || `verification_${verdict}` })
        : demoteTaskToDiscoveryRecord(verified, { reason: reason || `verification_${verdict}` })
    }
    return {
      ok: true,
      mode: 'dry-run',
      id: safeId,
      verdict: verified.verifications.at(-1).verdict,
      recommendedDemotion: verified.recommendedDemotion,
      before,
      after: demotionPreview || verified,
      demotedTo: wantDemote || null
    }
  }

  const persistedTask = writeTask(dirs.queueActiveDir, verified)
  if (wantDemote) {
    const demoted = transitionTrioItem({
      id: safeId,
      toKind: wantDemote,
      options,
      reason: reason || `verification_${verdict}`,
      apply: true,
      ...dirs
    })
    return {
      ok: true,
      mode: 'applied',
      id: safeId,
      verdict: verified.verifications.at(-1).verdict,
      recommendedDemotion: verified.recommendedDemotion,
      before,
      after: demoted.after,
      demotedTo: wantDemote
    }
  }

  return {
    ok: true,
    mode: 'applied',
    id: safeId,
    verdict: verified.verifications.at(-1).verdict,
    recommendedDemotion: verified.recommendedDemotion,
    before,
    after: persistedTask,
    demotedTo: null
  }
}

/**
 * Divide a task into 1..N lightweight sub-task todos, linking childTodoIds on the parent.
 */
export function decomposeTaskToTodos({
  id,
  todos = [],
  reason = null,
  artifacts = [],
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  if (!Array.isArray(todos) || todos.length === 0) throw new Error('decompose_requires_at_least_one_todo')
  const dirs = resolveDirs({ wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir, auditDir, env })
  const task = readTask(dirs.queueActiveDir, safeId)
  if (!task) throw new Error(`trio_task_not_found:${safeId}`)
  assertLegalTransition('task', 'todo', task)

  const existingIds = Array.isArray(task.childTodoIds) ? task.childTodoIds : []
  const created = todos.map((t, idx) => {
    const title = typeof t === 'string' ? t : t?.title
    const todoId = (typeof t === 'object' && t?.todoId) || `${safeId}-TODO-${existingIds.length + idx + 1}`
    return transitionWorkRecord(task, 'todo', {
      fromTier: 'task',
      todoId,
      parentTaskId: safeId,
      seq: existingIds.length + idx + 1,
      title,
      reason,
      artifacts
    })
  })
  const childTodoIds = [...existingIds, ...created.map((c) => c.todoId)]
  const updatedParent = { ...task, childTodoIds }

  if (!apply) {
    return { ok: true, mode: 'dry-run', id: safeId, parent: updatedParent, todos: created }
  }
  const persistedTodos = created.map((c) => writeJsonItem(dirs.todosDir, c, 'todo', 'pending'))
  const persistedParent = writeTask(dirs.queueActiveDir, updatedParent)
  appendLifecycleTransition(dirs.auditDir, {
    event: 'task_decomposed_to_todos',
    fromKind: 'task',
    toKind: 'todo',
    sourceId: safeId,
    targetIds: persistedTodos.map((t) => t.id),
    reason: reason || null
  })
  return { ok: true, mode: 'applied', id: safeId, parent: persistedParent, todos: persistedTodos }
}

/**
 * Demote/escalate a todo back to a standalone task when found too heavy for a lightweight worker.
 */
export function escalateTodoToTask({
  id,
  reason = null,
  artifacts = [],
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  return transitionTrioItem({
    id,
    toKind: 'task',
    reason: reason || 'too_heavy_for_lightweight_worker',
    artifacts,
    apply,
    wishlistDir,
    discoveriesDir,
    casesDir,
    queueActiveDir,
    todosDir,
    auditDir,
    env
  })
}

const DONE_STATES = new Set(['done', 'completed', 'verified'])

function isDoneRecord(rec) {
  if (!rec) return false
  const s = String(rec.state ?? rec.status ?? '').trim().toLowerCase()
  return DONE_STATES.has(s)
}

/**
 * Evaluate child todos of a parent task and roll up parent state to `ready_for_verify`
 * once every child todo (or escalated child task) is done.
 */
export function rollupParentTaskFromTodos({
  id,
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const dirs = resolveDirs({ wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir, auditDir, env })
  const parent = readTask(dirs.queueActiveDir, safeId)
  if (!parent) throw new Error(`trio_task_not_found:${safeId}`)
  const childIds = Array.isArray(parent.childTodoIds) ? parent.childTodoIds : []
  const doneIds = []
  const openIds = []
  const escalatedIds = []
  const missingIds = []
  for (const cid of childIds) {
    const todo = readJsonItem(dirs.todosDir, cid, 'todo', 'pending')
    if (todo) {
      if (isDoneRecord(todo)) doneIds.push(cid)
      else openIds.push(cid)
      continue
    }
    const escalatedTask = readTask(dirs.queueActiveDir, cid)
    if (escalatedTask) {
      escalatedIds.push(cid)
      if (isDoneRecord(escalatedTask)) doneIds.push(cid)
      else openIds.push(cid)
      continue
    }
    missingIds.push(cid)
  }
  const total = childIds.length
  const allDone = total > 0 && doneIds.length === total && openIds.length === 0 && missingIds.length === 0
  const nextParent = allDone
    ? {
        ...parent,
        state: isDoneRecord(parent) ? parent.state : 'awaiting_verification',
        rollupStatus: 'all_todos_done',
        completedChildTodoIds: doneIds,
        updatedAt: new Date().toISOString()
      }
    : {
        ...parent,
        rollupStatus: total === 0 ? 'no_todos' : 'in_progress',
        completedChildTodoIds: doneIds
      }

  const summary = { total, done: doneIds.length, open: openIds.length, escalated: escalatedIds.length, missing: missingIds.length, allDone }
  if (!apply || !allDone) {
    return { ok: true, mode: apply ? 'noop' : 'dry-run', id: safeId, summary, parent: nextParent }
  }
  const persisted = writeTask(dirs.queueActiveDir, nextParent)
  appendLifecycleTransition(dirs.auditDir, {
    event: 'parent_task_rolled_up',
    fromKind: 'todo',
    toKind: 'task',
    sourceIds: doneIds,
    targetId: safeId,
    state: persisted.state
  })
  return { ok: true, mode: 'applied', id: safeId, summary, parent: persisted }
}

/**
 * Mark a todo done and immediately check parent-task rollup if `parentTaskId` is set.
 */
export function completeTodoAndRollup({
  id,
  reason = null,
  artifacts = [],
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const dirs = resolveDirs({ wishlistDir, discoveriesDir, casesDir, queueActiveDir, todosDir, auditDir, env })
  const todo = readJsonItem(dirs.todosDir, safeId, 'todo', 'pending')
  if (!todo) throw new Error(`trio_todo_not_found:${safeId}`)
  const mergedArtifacts = [...new Set([...(Array.isArray(todo.artifacts) ? todo.artifacts : []), ...(Array.isArray(artifacts) ? artifacts : [])])]
  const updatedTodo = {
    ...todo,
    state: 'done',
    status: 'done',
    completedAt: new Date().toISOString(),
    completionReason: reason || null,
    ...(mergedArtifacts.length > 0 ? { artifacts: mergedArtifacts } : {})
  }
  if (!apply) {
    return { ok: true, mode: 'dry-run', id: safeId, todo: updatedTodo, parentRollup: null }
  }
  const persistedTodo = writeJsonItem(dirs.todosDir, updatedTodo, 'todo', 'done')
  const parentId = persistedTodo.parentTaskId || persistedTodo.taskId
  const parentRollup = parentId && parentId !== safeId
    ? rollupParentTaskFromTodos({ id: parentId, apply: true, ...dirs })
    : null
  return { ok: true, mode: 'applied', id: safeId, todo: persistedTodo, parentRollup }
}

export const DEFAULT_TODO_ESCALATION_THRESHOLDS = Object.freeze({
  maxDurationMs: 120_000,
  maxRetries: 2,
  maxChangedFiles: 5
})

/**
 * Pure predicate deciding whether a todo is too heavy for a lightweight worker.
 */
export function evaluateTodoEscalation(metrics = {}, thresholds = {}) {
  const t = { ...DEFAULT_TODO_ESCALATION_THRESHOLDS, ...thresholds }
  const reasons = []
  if (metrics.tooHeavy === true) reasons.push('explicit_too_heavy')
  if (Number.isFinite(metrics.durationMs) && metrics.durationMs > t.maxDurationMs) {
    reasons.push(`duration_exceeded:${metrics.durationMs}>${t.maxDurationMs}`)
  }
  if (Number.isFinite(metrics.retries) && metrics.retries > t.maxRetries) {
    reasons.push(`retries_exceeded:${metrics.retries}>${t.maxRetries}`)
  }
  if (Number.isFinite(metrics.changedFiles) && metrics.changedFiles > t.maxChangedFiles) {
    reasons.push(`changed_files_exceeded:${metrics.changedFiles}>${t.maxChangedFiles}`)
  }
  return { shouldEscalate: reasons.length > 0, reasons, thresholds: t, metrics }
}

/**
 * Automatically escalate a todo to a standalone task when execution metrics exceed thresholds.
 */
export function autoEscalateTodoIfHeavy({
  id,
  metrics = {},
  thresholds = {},
  artifacts = [],
  apply = false,
  wishlistDir,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  todosDir,
  auditDir,
  env
} = {}) {
  const evaluation = evaluateTodoEscalation(metrics, thresholds)
  if (!evaluation.shouldEscalate) {
    return { ok: true, escalated: false, id: assertSafeId(id), evaluation, transition: null }
  }
  const transition = escalateTodoToTask({
    id,
    reason: evaluation.reasons.join(';'),
    artifacts,
    apply,
    wishlistDir,
    discoveriesDir,
    casesDir,
    queueActiveDir,
    todosDir,
    auditDir,
    env
  })
  return { ok: true, escalated: true, id: assertSafeId(id), evaluation, transition }
}

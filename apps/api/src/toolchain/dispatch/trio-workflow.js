/**
 * Storage-backed Discovery <-> Case <-> Task trio workflow orchestrator.
 *
 * Bridges the pure transition rules in `case-task-lifecycle.js` + `registry-lattice.js`
 * with the three canonical stores:
 * - discoveries: `discoveries.sqlite` (`discovery-registry.js`)
 * - cases:       `cases.sqlite` (`case-registry.js`)
 * - tasks:       `active/queue/active/<id>.json`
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
import { writeTask as writeQueueTask } from './job-queue.js'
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
  promoteDiscoveryToTaskRecord
} from './registry-lattice.js'

function resolveDirs(opts = {}) {
  const paths = statePaths(opts.env || process.env)
  return {
    discoveriesDir: opts.discoveriesDir || paths.discoveriesDir,
    casesDir: opts.casesDir || paths.casesDir,
    queueActiveDir: opts.queueActiveDir || paths.queueActiveDir,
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
  return join(queueActiveDir, `${assertSafeId(id)}.json`)
}

function toQueueNative(record) {
  const taskId = assertSafeId(record?.taskId ?? record?.id)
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
  const out = []
  for (const name of readdirSync(queueActiveDir).sort()) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(readFileSync(join(queueActiveDir, name), 'utf8'))
      if (!raw || typeof raw !== 'object') continue
      const id = String(raw.taskId || raw.id || name.replace(/\.json$/, ''))
      out.push({
        ...raw,
        id,
        taskId: raw.taskId || id,
        kind: raw.kind || 'task',
        state: raw.state || 'queued'
      })
    } catch {
      // ignore malformed JSON files during read-only listing
    }
  }
  return out
}

function readTask(queueActiveDir, id) {
  const safeId = assertSafeId(id)
  const file = taskFilePath(queueActiveDir, safeId)
  if (!existsSync(file)) return null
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
  const file = taskFilePath(queueActiveDir, id)
  if (!existsSync(file)) return false
  unlinkSync(file)
  return true
}

/**
 * Strictly read-only listing across discoveries, cases, and queued tasks.
 */
export function listTrioItems(opts = {}) {
  const { discoveriesDir, casesDir, queueActiveDir } = resolveDirs(opts)
  const kindFilter = opts.kind ? String(opts.kind).trim().toLowerCase() : null
  const discoveries = (!kindFilter || kindFilter === 'discovery') ? readDiscoveries(discoveriesDir) : []
  const cases = (!kindFilter || kindFilter === 'case') ? readCases(casesDir) : []
  const tasks = (!kindFilter || kindFilter === 'task') ? readTasks(queueActiveDir) : []
  return {
    discoveries,
    cases,
    tasks,
    counts: {
      discoveries: discoveries.length,
      cases: cases.length,
      tasks: tasks.length
    }
  }
}

/**
 * Locate an item by ID across all three stores. Fails closed if the ID exists
 * in more than one store (split-brain guard).
 */
export function findTrioItem(id, opts = {}) {
  const safeId = assertSafeId(id)
  const { discoveriesDir, casesDir, queueActiveDir } = resolveDirs(opts)
  const matches = []
  const disc = getDiscovery(discoveriesDir, safeId)
  if (disc) matches.push({ kind: 'discovery', record: disc, store: discoveriesDir })
  const kase = readCase(casesDir, safeId)
  if (kase) matches.push({ kind: 'case', record: kase, store: casesDir })
  const task = readTask(queueActiveDir, safeId)
  if (task) matches.push({ kind: 'task', record: task, store: queueActiveDir })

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
  apply = false,
  discoveriesDir,
  casesDir,
  queueActiveDir,
  auditDir,
  env
} = {}) {
  const safeId = assertSafeId(id)
  const targetKind = String(toKind || '').trim().toLowerCase()
  const dirs = resolveDirs({ discoveriesDir, casesDir, queueActiveDir, auditDir, env })

  const found = findTrioItem(safeId, dirs)
  if (!found) {
    throw new Error(`trio_item_not_found:${safeId}`)
  }
  const { kind: fromKind, record: before } = found
  assertLegalTransition(fromKind, targetKind, before)

  const ctx = {
    reason: reason || null,
    permissionClass: permissionClass ?? null,
    scope: scope ?? null,
    objective,
    goal,
    evidenceRefs,
    evidence,
    acceptanceCriteria,
    constraints,
    assumptions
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
    throw new Error(`unsupported_trio_transition:${key}`)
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
  if (targetKind === 'discovery') {
    persisted = writeDiscovery(dirs.discoveriesDir, after)
  } else if (targetKind === 'case') {
    persisted = writeCase(dirs.casesDir, after)
  } else if (targetKind === 'task') {
    persisted = writeTask(dirs.queueActiveDir, after)
  }

  if (fromKind === 'discovery') {
    deleteDiscovery(dirs.discoveriesDir, safeId)
  } else if (fromKind === 'case') {
    deleteCase(dirs.casesDir, safeId)
  } else if (fromKind === 'task') {
    deleteTask(dirs.queueActiveDir, safeId)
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

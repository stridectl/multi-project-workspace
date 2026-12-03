/**
 * Discovery <-> Case <-> Task trio lifecycle (SP-009):
 * - 0 options (`createTrioItem`): creates a `discovery` (state: `open_discovery`) for findings with no immediate options.
 * - 1 option: creates a `task` (state: `queued`) ready for execution.
 * - > 1 options: creates a `case` (state: `open_case`) awaiting option selection.
 * - Promotions: `discovery -> task`, `discovery -> case`, `case -> task`.
 * - Demotions: `task -> case`, `task -> discovery`, `case -> discovery`.
 */

function nowIso() {
  return new Date().toISOString()
}

function normalizeOptions(options = []) {
  return (Array.isArray(options) ? options : [])
    .filter(Boolean)
    .map((opt, idx) => (typeof opt === 'string'
      ? { id: `opt-${idx + 1}`, label: opt }
      : { id: String(opt.id || `opt-${idx + 1}`), label: String(opt.label || opt.id || `opt-${idx + 1}`), ...opt }))
}

/**
 * Canonical entry point for creating a `case` (> 1 options) or `task` (<= 1 option).
 * Resolves the REG-LATTICE-001 naming collision: "work-item" is reserved for the
 * scheduled, slot-bound tier (`schemas/work-item.schema.json` / `registry-lattice.js`).
 */
export function createCaseOrTask({ id, title, options = [], priority = 'P2', costTier = 'daily' }) {
  const normalized = normalizeOptions(options)
  if (normalized.length > 1) {
    return {
      id,
      title,
      kind: 'case',
      state: 'open_case',
      priority,
      costTier,
      options: normalized,
      selectedOption: null,
      history: [{ event: 'created_as_case', optionCount: normalized.length, at: nowIso() }]
    }
  }
  return {
    id,
    title,
    kind: 'task',
    state: 'queued',
    priority,
    costTier,
    options: normalized,
    selectedOption: normalized[0] || null,
    history: [{ event: 'created_as_task', optionCount: normalized.length, at: nowIso() }]
  }
}

/**
 * @deprecated Use `createCaseOrTask`. Retained for backward compatibility;
 * "work-item" is reserved for the scheduled slot-bound tier in `registry-lattice.js`.
 */
export const createWorkItem = createCaseOrTask

export function promoteCaseToTask(item, optionId, { reason = null } = {}) {
  if (item?.kind !== 'case') {
    throw new Error(`cannot_promote_non_case:${item?.id}:${item?.kind}`)
  }
  const chosen = (item.options || []).find((o) => o.id === optionId)
  if (!chosen) {
    throw new Error(`invalid_case_option:${item.id}:${optionId}`)
  }
  return {
    ...item,
    kind: 'task',
    state: 'queued',
    parentCaseId: item.parentCaseId || item.id,
    selectedOption: chosen,
    history: [...(item.history || []), { event: 'promoted_to_task', optionId: chosen.id, reason, at: nowIso() }]
  }
}

export function demoteTaskToCase(item, newOptions, { reason = null } = {}) {
  if (item?.kind !== 'task') {
    throw new Error(`cannot_demote_non_task:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(newOptions)
  if (normalized.length < 2) {
    throw new Error(`demote_requires_multiple_options:${item.id}:${normalized.length}`)
  }
  return {
    ...item,
    kind: 'case',
    state: 'open_case',
    options: normalized,
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_to_case', optionCount: normalized.length, reason, at: nowIso() }]
  }
}

/**
 * Trio entry point:
 * - 0 options  -> `discovery` (state: `open_discovery`)
 * - 1 option   -> `task` (state: `queued`)
 * - >1 options -> `case` (state: `open_case`)
 */
export function createTrioItem({ id, title, options = [], priority = 'P2', costTier = 'daily', evidence = null }) {
  const normalized = normalizeOptions(options)
  if (normalized.length === 0) {
    return {
      id,
      title,
      kind: 'discovery',
      state: 'open_discovery',
      priority,
      costTier,
      options: [],
      selectedOption: null,
      evidence,
      history: [{ event: 'created_as_discovery', optionCount: 0, at: nowIso() }]
    }
  }
  return createCaseOrTask({ id, title, options: normalized, priority, costTier })
}

export function promoteDiscoveryToTask(item, option, { reason = null } = {}) {
  if (item?.kind !== 'discovery') {
    throw new Error(`cannot_promote_non_discovery:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(Array.isArray(option) ? option : [option])
  if (normalized.length !== 1) {
    throw new Error(`promote_discovery_to_task_requires_single_option:${item.id}:${normalized.length}`)
  }
  const chosen = normalized[0]
  return {
    ...item,
    kind: 'task',
    state: 'queued',
    parentDiscoveryId: item.parentDiscoveryId || item.id,
    options: [chosen],
    selectedOption: chosen,
    history: [...(item.history || []), { event: 'promoted_discovery_to_task', optionId: chosen.id, reason, at: nowIso() }]
  }
}

export function promoteDiscoveryToCase(item, newOptions, { reason = null } = {}) {
  if (item?.kind !== 'discovery') {
    throw new Error(`cannot_promote_non_discovery:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(newOptions)
  if (normalized.length < 2) {
    throw new Error(`promote_discovery_to_case_requires_multiple_options:${item.id}:${normalized.length}`)
  }
  return {
    ...item,
    kind: 'case',
    state: 'open_case',
    parentDiscoveryId: item.parentDiscoveryId || item.id,
    options: normalized,
    selectedOption: null,
    history: [...(item.history || []), { event: 'promoted_discovery_to_case', optionCount: normalized.length, reason, at: nowIso() }]
  }
}

export function demoteTaskToDiscovery(item, { reason = null } = {}) {
  if (item?.kind !== 'task') {
    throw new Error(`cannot_demote_non_task:${item?.id}:${item?.kind}`)
  }
  return {
    ...item,
    kind: 'discovery',
    state: 'open_discovery',
    options: [],
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_task_to_discovery', reason, at: nowIso() }]
  }
}

export function demoteCaseToDiscovery(item, { reason = null } = {}) {
  if (item?.kind !== 'case') {
    throw new Error(`cannot_demote_non_case:${item?.id}:${item?.kind}`)
  }
  return {
    ...item,
    kind: 'discovery',
    state: 'open_discovery',
    options: [],
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_case_to_discovery', reason, at: nowIso() }]
  }
}

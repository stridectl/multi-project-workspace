/**
 * Discovery <-> Case <-> Task trio lifecycle (SP-009):
 * - 0 options (`createTrioItem`): creates a `discovery` (state: `open_discovery`) for findings with no immediate options.
 * - 1 option: creates a `task` (state: `queued`) ready for execution.
 * - > 1 options: creates a `case` (state: `open_case`) awaiting option selection.
 * - Promotions: `discovery -> task`, `discovery -> case`, `case -> task`.
 * - Demotions: `task -> case`, `task -> discovery`, `case -> discovery`.
 */

import { createHash } from 'node:crypto'

export const DISCOVERY_STATES = Object.freeze(['open_discovery', 'deferred', 'rejected', 'superseded', 'promoted'])
export const DISCOVERY_ORIGINS = Object.freeze(['operator', 'agent', 'system', 'external'])
export const PERMISSION_CLASSES = Object.freeze(['READ', 'PROPOSE', 'MUTATE'])
export const VERIFICATION_VERDICTS = Object.freeze(['passed', 'failed', 'inconclusive'])
export const VERIFIER_KINDS = Object.freeze(['operator', 'system'])

export const NON_AUTHORITY_STAMP = Object.freeze({
  grants_dispatch_authority: false,
  grants_execution_authority: false
})

function nowIso() {
  return new Date().toISOString()
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined && key !== 'contentHash' && key !== 'updatedAt') {
        sorted[key] = canonicalValue(value[key])
      }
    }
    return sorted
  }
  return value
}

export function canonicalContentHash(record) {
  return createHash('sha256').update(JSON.stringify(canonicalValue(record)), 'utf8').digest('hex')
}

function normalizeScope(scope = []) {
  if (!Array.isArray(scope)) return []
  return [...new Set(scope.map((s) => String(s || '').trim()).filter(Boolean))]
}

function normalizePermissionClass(permissionClass = null) {
  if (permissionClass === null || permissionClass === undefined || permissionClass === '') return null
  const upper = String(permissionClass).trim().toUpperCase()
  if (!PERMISSION_CLASSES.includes(upper)) {
    throw new Error(`invalid_permission_class:${permissionClass}`)
  }
  return upper
}

function normalizeOptions(options = []) {
  return (Array.isArray(options) ? options : [])
    .filter(Boolean)
    .map((opt, idx) => (typeof opt === 'string'
      ? { id: `opt-${idx + 1}`, label: opt }
      : { id: String(opt.id || `opt-${idx + 1}`), label: String(opt.label || opt.id || `opt-${idx + 1}`), ...opt }))
}

function normalizeOptionalText(value, field, maxLength = 4000) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\u0000')) {
    throw new TypeError(`work_${field}_invalid`)
  }
  return value.normalize('NFC').trim() || null
}

function normalizeTextList(value, field, maxItems = 100) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > maxItems) throw new TypeError(`work_${field}_invalid`)
  return [...new Set(value.map((entry) => normalizeOptionalText(entry, field, 2000)).filter(Boolean))]
}

function workMetadata(fields = {}) {
  const sourceIntent = fields.intent && typeof fields.intent === 'object' && !Array.isArray(fields.intent)
    ? fields.intent
    : {}
  const intent = {}
  for (const key of ['objective', 'goal', 'reason']) {
    const value = normalizeOptionalText(fields[key] ?? sourceIntent[key], key)
    if (value) intent[key] = value
  }
  const out = {}
  if (Object.keys(intent).length) out.intent = intent
  for (const key of ['evidenceRefs', 'acceptanceCriteria', 'constraints', 'assumptions', 'scope']) {
    const values = normalizeTextList(fields[key], key)
    if (values.length) out[key] = values
  }
  if (fields.evidence !== undefined && fields.evidence !== null) out.evidence = fields.evidence
  if (fields.provenance !== undefined && fields.provenance !== null) out.provenance = fields.provenance
  return out
}

function withWorkMetadata(record, fields = {}) {
  const metadata = workMetadata(fields)
  const next = { ...record }
  if (metadata.intent) next.intent = { ...(record.intent || {}), ...metadata.intent }
  for (const key of ['evidenceRefs', 'acceptanceCriteria', 'constraints', 'assumptions', 'scope']) {
    if (metadata[key]) next[key] = [...new Set([...(record[key] || []), ...metadata[key]])]
  }
  if (metadata.evidence !== undefined) {
    next.evidence = record.evidence && typeof record.evidence === 'object' && !Array.isArray(record.evidence)
      && metadata.evidence && typeof metadata.evidence === 'object' && !Array.isArray(metadata.evidence)
      ? { ...record.evidence, ...metadata.evidence }
      : metadata.evidence
  }
  if (metadata.provenance !== undefined) next.provenance = { ...(record.provenance || {}), ...metadata.provenance }
  return next
}

/**
 * Canonical entry point for creating a `case` (> 1 options) or `task` (<= 1 option).
 * Resolves the REG-LATTICE-001 naming collision: "work-item" is reserved for the
 * scheduled, slot-bound tier (`schemas/work-item.schema.json` / `registry-lattice.js`).
 */
export function createCaseOrTask({ id, title, options = [], priority = 'P2', costTier = 'daily', ...metadata }) {
  const normalized = normalizeOptions(options)
  const record = normalized.length > 1
    ? {
        id, title, kind: 'case', state: 'open_case', priority, costTier,
        options: normalized, selectedOption: null,
        history: [{ event: 'created_as_case', optionCount: normalized.length, at: nowIso() }]
      }
    : {
        id, title, kind: 'task', state: 'queued', priority, costTier,
        options: normalized, selectedOption: normalized[0] || null,
        history: [{ event: 'created_as_task', optionCount: normalized.length, at: nowIso() }]
      }
  return withWorkMetadata(record, metadata)
}

/**
 * @deprecated Use `createCaseOrTask`. Retained for backward compatibility;
 * "work-item" is reserved for the scheduled slot-bound tier in `registry-lattice.js`.
 */
export const createWorkItem = createCaseOrTask

export function promoteCaseToTask(item, optionId, { reason = null, permissionClass = null, scope = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'case') {
    throw new Error(`cannot_promote_non_case:${item?.id}:${item?.kind}`)
  }
  const chosen = (item.options || []).find((o) => o.id === optionId)
  if (!chosen) {
    throw new Error(`invalid_case_option:${item.id}:${optionId}`)
  }
  const perm = normalizePermissionClass(permissionClass ?? item.permissionClass)
  const scoped = normalizeScope(scope ?? item.scope)
  const next = {
    ...item,
    kind: 'task',
    state: 'queued',
    parentCaseId: item.parentCaseId || item.id,
    selectedOption: chosen,
    authority: { ...NON_AUTHORITY_STAMP },
    ...(perm ? { permissionClass: perm } : {}),
    ...(scoped.length > 0 ? { scope: scoped } : {}),
    history: [...(item.history || []), { event: 'promoted_to_task', optionId: chosen.id, reason, at: nowIso() }]
  }
  const enriched = withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions, scope })
  return { ...enriched, contentHash: canonicalContentHash(enriched) }
}

export function demoteTaskToCase(item, newOptions, { reason = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'task') {
    throw new Error(`cannot_demote_non_task:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(newOptions)
  if (normalized.length < 2) {
    throw new Error(`demote_requires_multiple_options:${item.id}:${normalized.length}`)
  }
  const next = {
    ...item,
    kind: 'case',
    state: 'open_case',
    options: normalized,
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_to_case', optionCount: normalized.length, reason, at: nowIso() }]
  }
  return withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions })
}

/**
 * Trio entry point:
 * - 0 options  -> `discovery` (state: `open_discovery`)
 * - 1 option   -> `task` (state: `queued`)
 * - >1 options -> `case` (state: `open_case`)
 */
export function createTrioItem({ id, title, options = [], priority = 'P2', costTier = 'daily', evidence = null, origin = 'system', ...metadata }) {
  const normalized = normalizeOptions(options)
  if (normalized.length === 0) {
    const safeOrigin = DISCOVERY_ORIGINS.includes(origin) ? origin : 'system'
    const record = {
      id,
      title,
      kind: 'discovery',
      state: 'open_discovery',
      origin: safeOrigin,
      priority,
      costTier,
      options: [],
      selectedOption: null,
      evidence,
      history: [{ event: 'created_as_discovery', origin: safeOrigin, optionCount: 0, at: nowIso() }]
    }
    const enriched = withWorkMetadata(record, { ...metadata, evidence })
    return { ...enriched, contentHash: canonicalContentHash(enriched) }
  }
  return createCaseOrTask({ id, title, options: normalized, priority, costTier, evidence, ...metadata })
}

export function promoteDiscoveryToTask(item, option, { reason = null, permissionClass = null, scope = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'discovery') {
    throw new Error(`cannot_promote_non_discovery:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(Array.isArray(option) ? option : [option])
  if (normalized.length !== 1) {
    throw new Error(`promote_discovery_to_task_requires_single_option:${item.id}:${normalized.length}`)
  }
  const chosen = normalized[0]
  const perm = normalizePermissionClass(permissionClass ?? item.permissionClass)
  const scoped = normalizeScope(scope ?? item.scope)
  const next = {
    ...item,
    kind: 'task',
    state: 'queued',
    parentDiscoveryId: item.parentDiscoveryId || item.id,
    options: [chosen],
    selectedOption: chosen,
    authority: { ...NON_AUTHORITY_STAMP },
    ...(perm ? { permissionClass: perm } : {}),
    ...(scoped.length > 0 ? { scope: scoped } : {}),
    history: [...(item.history || []), { event: 'promoted_discovery_to_task', optionId: chosen.id, reason, at: nowIso() }]
  }
  const enriched = withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions, scope })
  return { ...enriched, contentHash: canonicalContentHash(enriched) }
}

export function promoteDiscoveryToCase(item, newOptions, { reason = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'discovery') {
    throw new Error(`cannot_promote_non_discovery:${item?.id}:${item?.kind}`)
  }
  const normalized = normalizeOptions(newOptions)
  if (normalized.length < 2) {
    throw new Error(`promote_discovery_to_case_requires_multiple_options:${item.id}:${normalized.length}`)
  }
  const next = {
    ...item,
    kind: 'case',
    state: 'open_case',
    parentDiscoveryId: item.parentDiscoveryId || item.id,
    options: normalized,
    selectedOption: null,
    history: [...(item.history || []), { event: 'promoted_discovery_to_case', optionCount: normalized.length, reason, at: nowIso() }]
  }
  return withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions })
}

export function demoteTaskToDiscovery(item, { reason = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'task') {
    throw new Error(`cannot_demote_non_task:${item?.id}:${item?.kind}`)
  }
  const next = {
    ...item,
    kind: 'discovery',
    state: 'open_discovery',
    options: [],
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_task_to_discovery', reason, at: nowIso() }]
  }
  return withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions })
}

export function demoteCaseToDiscovery(item, { reason = null, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions } = {}) {
  if (item?.kind !== 'case') {
    throw new Error(`cannot_demote_non_case:${item?.id}:${item?.kind}`)
  }
  const next = {
    ...item,
    kind: 'discovery',
    state: 'open_discovery',
    options: [],
    selectedOption: null,
    history: [...(item.history || []), { event: 'demoted_case_to_discovery', reason, at: nowIso() }]
  }
  return withWorkMetadata(next, { reason, objective, goal, evidenceRefs, evidence, acceptanceCriteria, constraints, assumptions })
}

const TERMINAL_DISCOVERY_STATES = new Set(['rejected', 'superseded', 'promoted'])

/**
 * Non-destructive discovery disposition (`deferred | rejected | superseded | open_discovery`).
 * Preserves the original record in `discoveries.sqlite` so detectors do not re-file it.
 */
export function setDiscoveryDisposition(item, disposition, { reason = null, actor = 'operator' } = {}) {
  if (item?.kind !== 'discovery') {
    throw new Error(`cannot_dispose_non_discovery:${item?.id}:${item?.kind}`)
  }
  const nextState = String(disposition || '').trim().toLowerCase()
  if (!DISCOVERY_STATES.includes(nextState)) {
    throw new Error(`invalid_discovery_disposition:${nextState}`)
  }
  if (TERMINAL_DISCOVERY_STATES.has(item.state)) {
    throw new Error(`discovery_already_terminal:${item.id}:${item.state}`)
  }
  const next = {
    ...item,
    state: nextState,
    disposition: { state: nextState, actor: String(actor || 'operator'), reason: reason || null, at: nowIso() },
    history: [...(item.history || []), { event: 'discovery_disposed', state: nextState, actor: String(actor || 'operator'), reason, at: nowIso() }]
  }
  return { ...next, contentHash: canonicalContentHash(next) }
}

/**
 * Record an independent verification verdict (`passed | failed | inconclusive`) on a task.
 * Preserves verifier kind (`operator | system`) and surfaces a recommended demotion on
 * `inconclusive` or `failed` verdicts.
 */
export function recordTaskVerification(item, {
  verdict,
  verifierKind = 'operator',
  evidenceRefs = [],
  reason = null
} = {}) {
  if (item?.kind !== 'task') {
    throw new Error(`cannot_verify_non_task:${item?.id}:${item?.kind}`)
  }
  const v = String(verdict || '').trim().toLowerCase()
  if (!VERIFICATION_VERDICTS.includes(v)) {
    throw new Error(`invalid_verification_verdict:${verdict}`)
  }
  const vk = String(verifierKind || 'operator').trim().toLowerCase()
  if (!VERIFIER_KINDS.includes(vk)) {
    throw new Error(`invalid_verifier_kind:${verifierKind}`)
  }
  const refs = Array.isArray(evidenceRefs) ? evidenceRefs.map((r) => String(r || '').trim()).filter(Boolean) : []
  const entry = { verdict: v, verifierKind: vk, evidenceRefs: refs, reason: reason || null, at: nowIso() }
  const nextState = v === 'passed' ? 'verified' : v === 'failed' ? 'failed' : 'awaiting_verification'
  const recommendedDemotion = v === 'passed' ? null : v === 'inconclusive' ? 'case' : 'discovery'
  const next = {
    ...item,
    state: nextState,
    verifications: [...(item.verifications || []), entry],
    recommendedDemotion,
    history: [...(item.history || []), { event: 'task_verified', verdict: v, verifierKind: vk, reason, at: entry.at }]
  }
  return { ...next, contentHash: canonicalContentHash(next) }
}

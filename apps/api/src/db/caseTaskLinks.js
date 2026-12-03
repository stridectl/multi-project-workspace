// Objective: Read the append-only case/task association ledger.
// Requirements: Expose inspection only; never create links, authorize transitions, or grant execution authority.
// Decisions: Writes remain a separately authorized lifecycle operation; link state is derived from append-only events.
// Relevant Files: apps/api/src/db/caseTaskLinks.js, apps/api/src/db/migrations.js, apps/api/src/database.js

import { createHash, randomUUID } from 'node:crypto'

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function derivedKey(prefix, value) {
  return `${prefix}-${sha256(value)}`
}

export function fingerprintCaseTaskLinkRequest(input) {
  const payload = {
    caseId: input.caseId,
    taskId: input.taskId,
    direction: input.direction,
    relationType: input.relationType,
    provenanceKind: input.provenanceKind,
    caseProjectId: input.caseProjectId,
    taskProject: input.taskProject,
    caseVersion: input.caseVersion,
    selectedOptionKey: input.selectedOptionKey ?? null,
    decisionAuthorizationRef: input.decisionAuthorizationRef ?? null,
    recordingAuthorizationRef: input.recordingAuthorizationRef,
    evidenceRefs: input.evidenceRefs ?? []
  }
  return sha256(canonical(payload))
}

/** Internal transaction participant. Caller owns the surrounding SQLite transaction. */
export function createCaseTaskLinkWriter(connection, { clock = () => Date.now() } = {}) {
  const insertLink = connection.prepare(`
    INSERT INTO case_task_links (link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key, decision_authorization_ref,
      recording_authorization_ref, evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertEvent = connection.prepare(`
    INSERT INTO case_task_link_events (event_id, link_id, event_type, actor_id, actor_role,
      authorization_ref, idempotency_key, payload_json, previous_event_sha256, event_sha256, occurred_at)
    VALUES (?, ?, 'asserted', ?, ?, ?, ?, ?, NULL, ?, ?)
  `)
  function recordCaseTaskLink(input) {
    const evidenceRefs = input.evidenceRefs ?? []
    const evidenceJson = canonical(evidenceRefs)
    const evidenceSha256 = sha256(evidenceJson)
    const requestSha256 = input.requestSha256 ?? fingerprintCaseTaskLinkRequest({ ...input, evidenceRefs })
    const linkId = randomUUID()
    const recordedAt = new Date(clock()).toISOString()
    insertLink.run(linkId, input.caseId, input.taskId, input.direction, input.relationType,
      input.provenanceKind, input.caseProjectId, input.taskProject, input.caseVersion,
      input.selectedOptionKey ?? null, input.decisionAuthorizationRef ?? null,
      input.recordingAuthorizationRef, evidenceJson, evidenceSha256, requestSha256,
      input.actorId, recordedAt, input.idempotencyKey)
    const eventPayload = { direction: input.direction, relation_type: input.relationType,
      provenance_kind: input.provenanceKind, request_sha256: requestSha256 }
    const payloadJson = canonical(eventPayload)
    const eventId = randomUUID()
    const eventKey = derivedKey('ctle', input.idempotencyKey)
    const eventSha256 = sha256(canonical({ eventId, linkId, eventType: 'asserted',
      actorId: input.actorId, actorRole: input.actorRole, authorizationRef: input.recordingAuthorizationRef,
      idempotencyKey: eventKey, payload: eventPayload, previousEventSha256: null, occurredAt: recordedAt }))
    insertEvent.run(eventId, linkId, input.actorId, input.actorRole, input.recordingAuthorizationRef,
      eventKey, payloadJson, eventSha256, recordedAt)
    return { linkId, requestSha256, evidenceSha256, recordedAt }
  }
  const byIdempotencyKey = connection.prepare('SELECT * FROM case_task_links WHERE idempotency_key = ?')
  recordCaseTaskLink.getByIdempotencyKey = (key) => byIdempotencyKey.get(key) ?? null
  return recordCaseTaskLink
}

function toLink(row) {
  if (!row) return null
  return {
    linkId: row.link_id,
    caseId: row.case_id,
    taskId: row.task_id,
    direction: row.direction,
    relationType: row.relation_type,
    provenanceKind: row.provenance_kind,
    caseProjectId: row.case_project_id,
    taskProject: row.task_project,
    caseVersion: row.case_version,
    selectedOptionKey: row.selected_option_key,
    decisionAuthorizationRef: row.decision_authorization_ref,
    recordingAuthorizationRef: row.recording_authorization_ref,
    evidenceRefs: JSON.parse(row.evidence_refs_json),
    evidenceSha256: row.evidence_sha256,
    requestSha256: row.request_sha256,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
    idempotencyKey: row.idempotency_key
  }
}

function toEvent(row) {
  if (!row) return null
  return {
    eventId: row.event_id,
    linkId: row.link_id,
    eventType: row.event_type,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    authorizationRef: row.authorization_ref,
    idempotencyKey: row.idempotency_key,
    payload: JSON.parse(row.payload_json),
    previousEventSha256: row.previous_event_sha256,
    eventSha256: row.event_sha256,
    occurredAt: row.occurred_at
  }
}

export function createCaseTaskLinksStore(connection) {
  const byCase = connection.prepare(
    'SELECT * FROM case_task_links WHERE case_id = ? ORDER BY recorded_at, link_id'
  )
  const byTask = connection.prepare(
    'SELECT * FROM case_task_links WHERE task_id = ? ORDER BY recorded_at, link_id'
  )
  const byId = connection.prepare('SELECT * FROM case_task_links WHERE link_id = ?')
  const events = connection.prepare(
    'SELECT * FROM case_task_link_events WHERE link_id = ? ORDER BY occurred_at, event_id'
  )

  return Object.freeze({
    listCaseTaskLinks(caseId) {
      if (typeof caseId !== 'string' || !caseId.trim()) throw new Error('case_task_link_case_id_invalid')
      return byCase.all(caseId).map(toLink)
    },
    listTaskCaseLinks(taskId) {
      if (!Number.isSafeInteger(taskId) || taskId < 1) throw new Error('case_task_link_task_id_invalid')
      return byTask.all(taskId).map(toLink)
    },
    getCaseTaskLink(linkId) {
      if (typeof linkId !== 'string' || !linkId.trim()) throw new Error('case_task_link_id_invalid')
      return toLink(byId.get(linkId))
    },
    listCaseTaskLinkEvents(linkId) {
      if (typeof linkId !== 'string' || !linkId.trim()) throw new Error('case_task_link_id_invalid')
      if (!byId.get(linkId)) return null
      return events.all(linkId).map(toEvent)
    }
  })
}

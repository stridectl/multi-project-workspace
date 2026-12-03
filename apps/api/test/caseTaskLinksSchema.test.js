import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDatabase } from '../src/database.js'
import { createCasesStore } from '../src/db/cases.js'

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function sha256(value) { return createHash('sha256').update(value).digest('hex') }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'case-task-links-'))
  const db = createDatabase(join(dir, 'workspace.sqlite'))
  const task = db.createTask({ title: 'Review lifecycle boundary', project: 'fixture-project' })
  const c = db.createCase({
    caseId: 'FIX-C-001',
    projectId: 'fixture-project',
    title: 'Lifecycle boundary',
    problemStatement: 'Validate the bidirectional case/task association schema.'
  })
  return { dir, db, task, c, close() { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

function insertLink(db, { caseId, taskId, idempotencyKey = 'link-idem-001', direction = 'case_to_task', relation = 'implementation', caseProjectId = 'fixture-project', taskProject = 'fixture-project' } = {}) {
  return db.db.prepare(`
    INSERT INTO case_task_links (
      link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key,
      decision_authorization_ref, recording_authorization_ref,
      evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key
    ) VALUES (?, ?, ?, ?, ?, 'contemporaneous', ?, ?, 1,
      NULL, NULL, 'auth:link-test', '[]', ?, ?, 'operator',
      '2026-12-01T00:00:00.000Z', ?)
  `).run(`link-${idempotencyKey}`, caseId, taskId, direction, relation, caseProjectId, taskProject, 'a'.repeat(64), 'b'.repeat(64), idempotencyKey)
}

test('case/task link schema supports both lifecycle directions without conflating promotion records', () => {
  const f = fixture()
  try {
    const tables = new Set(f.db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    assert.ok(tables.has('case_task_links'))
    assert.ok(tables.has('case_task_link_events'))
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_promotions').get().n, 0)
    assert.throws(() => insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id,
      idempotencyKey: 'link-cross-project', taskProject: 'different-project' }), /CHECK constraint failed/)
    insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id })
    insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id, idempotencyKey: 'link-idem-002', direction: 'task_to_case', relation: 'task_demoted_to_case' })
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_task_links').get().n, 2)
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_promotions').get().n, 0)
    assert.equal(f.db.listCaseTaskLinks(f.c.case_id).length, 2)
    assert.equal(f.db.listTaskCaseLinks(f.task.id).length, 2)
    assert.equal(f.db.getCaseTaskLink('link-link-idem-001').direction, 'case_to_task')
    assert.deepEqual(f.db.listCaseTaskLinkEvents('link-link-idem-001'), [])
  } finally { f.close() }
})

test('case/task links reject mutation, deletion, duplicate idempotency, and task deletion', () => {
  const f = fixture()
  try {
    insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id })
    assert.throws(() => f.db.db.prepare("UPDATE case_task_links SET relation_type = 'supporting'").run(), /append-only/)
    assert.throws(() => f.db.db.prepare('DELETE FROM case_task_links').run(), /append-only/)
    assert.throws(() => insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id }), /UNIQUE constraint failed/)
    assert.throws(() => f.db.deleteTask(f.task.id), /FOREIGN KEY constraint failed/)
    assert.equal(f.db.getTask(f.task.id).id, f.task.id)
  } finally { f.close() }
})

test('case/task link events are append-only and require explicit authorization and integrity hashes', () => {
  const f = fixture()
  try {
    insertLink(f.db, { caseId: f.c.case_id, taskId: f.task.id })
    f.db.db.prepare(`
      INSERT INTO case_task_link_events (
        event_id, link_id, event_type, actor_id, actor_role, authorization_ref,
        idempotency_key, payload_json, previous_event_sha256, event_sha256, occurred_at
      ) VALUES ('event-1', 'link-link-idem-001', 'asserted', 'operator', 'operator',
        'auth:event-test', 'event-idem-1', '{}', NULL, ?, '2026-12-01T00:00:00.000Z')
    `).run('c'.repeat(64))
    assert.throws(() => f.db.db.prepare("UPDATE case_task_link_events SET event_type = 'revoked'").run(), /append-only/)
    assert.throws(() => f.db.db.prepare('DELETE FROM case_task_link_events').run(), /append-only/)
    assert.throws(() => f.db.db.prepare(`
      INSERT INTO case_task_link_events (
        event_id, link_id, event_type, actor_id, actor_role, authorization_ref,
        idempotency_key, event_sha256, occurred_at
      ) VALUES ('event-2', 'link-link-idem-001', 'confirmed', 'operator', 'operator',
        '', 'event-idem-2', ?, '2026-12-01T00:00:00.000Z')
    `).run('d'.repeat(64)), /CHECK constraint failed/)
  } finally { f.close() }
})


test('task-to-case demotion creates a new open case atomically, is idempotent, and preserves the task', () => {
  const f = fixture()
  try {
    const before = f.db.getTask(f.task.id)
    const input = {
      taskId: f.task.id,
      caseId: 'FIX-C-002',
      projectId: 'fixture-project',
      title: 'Reopen decision governance',
      problemStatement: 'The completed task needs a new decision record with explicit context.',
      authorizationRef: 'auth:demotion-001',
      idempotencyKey: 'demote-task-001',
      actorId: 'operator',
      actorRole: 'operator',
      evidenceRefs: ['task:1']
    }
    const result = f.db.demoteTaskToCase(input)
    assert.equal(result.replayed, false)
    assert.equal(result.case.status, 'open')
    assert.equal(result.case.project_id, before.project)
    assert.equal(result.case.decision, null)
    assert.equal(result.authority, 'decision-only')
    assert.equal(result.grants_execution_authority, false)
    const link = f.db.getCaseTaskLink(result.link_id)
    assert.equal(link.direction, 'task_to_case')
    assert.equal(link.provenanceKind, 'retrospective')
    assert.equal(link.decisionAuthorizationRef, null)
    assert.equal(link.recordingAuthorizationRef, 'auth:demotion-001')
    assert.equal(link.relationType, 'task_demoted_to_case')
    const events = f.db.listCaseTaskLinkEvents(result.link_id)
    assert.equal(events.length, 1)
    assert.equal(events[0].eventType, 'asserted')
    assert.equal(events[0].actorRole, 'operator')
    assert.match(events[0].eventSha256, /^[0-9a-f]{64}$/)
    assert.equal(link.evidenceSha256, sha256(canonical(['task:1'])))
    assert.equal(events[0].eventSha256, sha256(canonical({
      eventId: events[0].eventId, linkId: events[0].linkId, eventType: events[0].eventType,
      actorId: events[0].actorId, actorRole: events[0].actorRole,
      authorizationRef: events[0].authorizationRef, idempotencyKey: events[0].idempotencyKey,
      payload: events[0].payload, previousEventSha256: events[0].previousEventSha256,
      occurredAt: events[0].occurredAt
    })))
    assert.deepEqual(f.db.getTask(f.task.id), before)
    const replay = f.db.demoteTaskToCase(input)
    assert.equal(replay.replayed, true)
    assert.equal(replay.link_id, result.link_id)
    assert.equal(f.db.listCaseTaskLinks('FIX-C-002').length, 1)
  } finally { f.close() }
})

test('task-to-case demotion fails closed on missing authorization, project mismatch, and idempotency conflict', () => {
  const f = fixture()
  try {
    const base = {
      taskId: f.task.id, caseId: 'FIX-C-003', projectId: 'fixture-project',
      title: 'Governance case', problemStatement: 'Explicit operator problem statement.',
      idempotencyKey: 'demote-task-002', actorId: 'operator', actorRole: 'operator'
    }
    assert.throws(() => f.db.demoteTaskToCase({ ...base, authorizationRef: '' }), /case_task_link_recording_authorization_required/)
    assert.throws(() => f.db.demoteTaskToCase({ ...base, projectId: 'other-project', authorizationRef: 'auth:ok' }), /cross_project_disabled/)
    const first = f.db.demoteTaskToCase({ ...base, authorizationRef: 'auth:ok' })
    assert.throws(() => f.db.demoteTaskToCase({ ...base, title: 'Changed title', authorizationRef: 'auth:ok' }), /idempotency_conflict/)
    assert.equal(f.db.getCaseTaskLink(first.link_id).caseId, 'FIX-C-003')
    assert.equal(f.db.listCaseTaskLinks('FIX-C-003').length, 1)
  } finally { f.close() }
})

test('case promotion writes promotion, task association, and asserted event in one transaction', () => {
  const f = fixture()
  try {
    let kase = f.db.createCase({ caseId: 'FIX-C-004', projectId: 'fixture-project',
      title: 'Promote governed case', problemStatement: 'Create implementation work after an explicit decision.' })
    kase = f.db.addCaseOption({ caseId: kase.case_id, optionKey: 'DO', title: 'Implement',
      summary: 'Create one implementation task.', expectedTaskCount: 'one', governanceMode: 'standard_task_promotion',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = f.db.addCaseOption({ caseId: kase.case_id, optionKey: 'HOLD', title: 'Defer',
      summary: 'Do not create a task.', expectedTaskCount: 'none', governanceMode: 'no_task_required',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = f.db.addCaseEvidence({ caseId: kase.case_id, sourceType: 'audit_report',
      sourceRef: 'audit:promotion-test', summary: 'Evidence supporting the implementation decision.',
      hashStatus: 'not_applicable', observedAt: '2026-12-01T00:00:00.000Z',
      recordedBy: 'operator', actorRole: 'operator' }).case
    kase = f.db.transitionCase({ caseId: kase.case_id, toStatus: 'investigating',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = f.db.transitionCase({ caseId: kase.case_id, toStatus: 'decision_ready',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = f.db.decideCase({ caseId: kase.case_id, selectedOption: 'DO', decisionRationale: 'Proceed.',
      decisionAuthorizationRef: 'auth:decision-004', idempotencyKey: 'decision-004',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version }).case
    const promoted = f.db.promoteCase({ caseId: kase.case_id,
      tasks: [{ project: 'fixture-project', title: 'Implementation task' }],
      authorizationRef: 'auth:promotion-004', idempotencyKey: 'promotion-004',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    const taskId = promoted.records[0].task_id
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_promotions WHERE case_id = ?').get(kase.case_id).n, 1)
    const links = f.db.listCaseTaskLinks(kase.case_id)
    assert.equal(links.length, 1)
    assert.equal(links[0].taskId, taskId)
    assert.equal(links[0].direction, 'case_to_task')
    assert.equal(links[0].provenanceKind, 'contemporaneous')
    assert.equal(links[0].decisionAuthorizationRef, 'auth:decision-004')
    assert.equal(links[0].recordingAuthorizationRef, 'auth:promotion-004')
    assert.equal(f.db.listCaseTaskLinkEvents(links[0].linkId).length, 1)
    assert.equal(f.db.getTask(taskId).project, 'fixture-project')
    const replay = f.db.promoteCase({ caseId: kase.case_id,
      tasks: [{ project: 'fixture-project', title: 'Implementation task' }],
      authorizationRef: 'auth:promotion-004', idempotencyKey: 'promotion-004',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    assert.equal(replay.replayed, true)
    assert.equal(f.db.listCaseTaskLinks(kase.case_id).length, 1)
    assert.throws(() => f.db.promoteCase({ caseId: kase.case_id,
      tasks: [{ project: 'fixture-project', title: 'Implementation task' }],
      authorizationRef: 'auth:promotion-004', idempotencyKey: 'promotion-004',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version,
      relationType: 'supporting' }), /case_task_link_idempotency_conflict/)
  } finally { f.close() }
})


test('case promotion rolls back task, promotion, status, and link together if provenance recording fails', () => {
  const f = fixture()
  try {
    const store = createCasesStore(f.db.db, {
      tasks: f.db,
      recordCaseTaskLink() { throw new Error('injected_link_writer_failure') }
    })
    let kase = store.createCase({ caseId: 'FIX-C-005', projectId: 'fixture-project',
      title: 'Atomic promotion rollback', problemStatement: 'Prove promotion and provenance share one transaction.' })
    kase = store.addCaseOption({ caseId: kase.case_id, optionKey: 'DO', title: 'Implement',
      summary: 'Create one task.', expectedTaskCount: 'one', governanceMode: 'standard_task_promotion',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = store.addCaseOption({ caseId: kase.case_id, optionKey: 'HOLD', title: 'Defer',
      summary: 'Do not create a task.', expectedTaskCount: 'none', governanceMode: 'no_task_required',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = f.db.addCaseEvidence({ caseId: kase.case_id, sourceType: 'audit_report',
      sourceRef: 'audit:rollback', summary: 'Evidence for atomicity test.', hashStatus: 'not_applicable',
      observedAt: '2026-12-01T00:00:00.000Z', recordedBy: 'operator', actorRole: 'operator' }).case
    kase = store.transitionCase({ caseId: kase.case_id, toStatus: 'investigating',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = store.transitionCase({ caseId: kase.case_id, toStatus: 'decision_ready',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version })
    kase = store.decideCase({ caseId: kase.case_id, selectedOption: 'DO',
      decisionRationale: 'Proceed with the controlled rollback test.', decisionAuthorizationRef: 'auth:decision-005',
      idempotencyKey: 'decision-005', actorId: 'operator', actorRole: 'operator',
      expectedVersion: kase.version }).case
    const taskCountBefore = f.db.db.prepare('SELECT count(*) AS n FROM tasks').get().n
    assert.throws(() => store.promoteCase({ caseId: kase.case_id,
      tasks: [{ project: 'fixture-project', title: 'Must roll back' }],
      authorizationRef: 'auth:promotion-005', idempotencyKey: 'promotion-005',
      actorId: 'operator', actorRole: 'operator', expectedVersion: kase.version }), /injected_link_writer_failure/)
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM tasks').get().n, taskCountBefore)
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_promotions WHERE case_id = ?').get(kase.case_id).n, 0)
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM case_task_links WHERE case_id = ?').get(kase.case_id).n, 0)
    assert.equal(store.getCase(kase.case_id).status, 'decided')
  } finally { f.close() }
})


test('task-to-case demotion rolls back the new case and creation event if link recording fails', () => {
  const f = fixture()
  try {
    const store = createCasesStore(f.db.db, {
      tasks: f.db,
      recordCaseTaskLink() { throw new Error('injected_demotion_link_failure') }
    })
    assert.throws(() => store.demoteTaskToCase({
      taskId: f.task.id, caseId: 'FIX-C-006', projectId: 'fixture-project',
      title: 'Must roll back', problemStatement: 'The case must not survive a failed link write.',
      authorizationRef: 'auth:demotion-rollback', idempotencyKey: 'demotion-rollback',
      actorId: 'operator', actorRole: 'operator'
    }), /injected_demotion_link_failure/)
    assert.equal(store.getCase('FIX-C-006'), null)
    assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM case_events WHERE case_id = 'FIX-C-006'").get().n, 0)
    assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM case_task_links WHERE case_id = 'FIX-C-006'").get().n, 0)
    assert.ok(f.db.getTask(f.task.id))
  } finally { f.close() }
})

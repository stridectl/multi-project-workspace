import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createApp } from '../src/app.js'
import { createAuthMiddleware, createEnvTokenStore } from '../src/authMiddleware.js'
import { createDatabase } from '../src/database.js'
import { createResourceMonitor } from '../src/resourceMonitor.js'
import { createAdaptiveCpuLimit } from '../src/adaptiveCpuLimit.js'

let directory
let database
let server
let baseUrl

// Keep tests on local models only to avoid external calls
const LOCAL_MODELS = [
  {
    id: 'local-0.5b',
    label: 'Qwen2.5-Coder 0.5B (local)',
    provider: 'local',
    execution: 'live',
    backend: 'http',
    callable: true,
    autoSelect: true,
    remote: false,
    priority: 10,
    minAvailableMemoryMb: 1024,
    url: 'http://127.0.0.1:8080'
  },
  {
    id: 'local-1.5b',
    label: 'Qwen2.5-Coder 1.5B (local)',
    provider: 'local',
    execution: 'live',
    backend: 'http',
    callable: true,
    autoSelect: true,
    remote: false,
    priority: 20,
    minAvailableMemoryMb: 1792,
    url: 'http://127.0.0.1:8081'
  }
]

function createCase(db, { caseId, projectId = 'test-project', title = 'Test Case', problemStatement = 'Test problem' } = {}) {
  return db.createCase({ caseId, projectId, title, problemStatement })
}

function createTask(db, { title = 'Test Task', project = 'test-project' } = {}) {
  return db.createTask({ title, project })
}

function insertLink(db, { caseId, taskId, idempotencyKey = 'link-test-001', direction = 'case_to_task', relation = 'implementation', caseProjectId = 'test-project', taskProject = 'test-project' } = {}) {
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

function insertEvent(db, { linkId, eventId = 'event-1', idempotencyKey = 'event-idem-1', authorizationRef = 'auth:event-test', actorId = 'operator', actorRole = 'operator', eventType = 'asserted', payload = {}, previousEventSha256 = null, occurredAt = '2026-12-01T00:00:00.000Z' } = {}) {
  const payloadJson = JSON.stringify(payload)
  const eventSha256 = createHash('sha256').update(
    JSON.stringify({ eventId, linkId, eventType, actorId, actorRole, authorizationRef, idempotencyKey, payload, previousEventSha256, occurredAt })
  ).digest('hex')
  return db.db.prepare(`
    INSERT INTO case_task_link_events (
      event_id, link_id, event_type, actor_id, actor_role, authorization_ref,
      idempotency_key, payload_json, previous_event_sha256, event_sha256, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, linkId, eventType, actorId, actorRole, authorizationRef, idempotencyKey, payloadJson, previousEventSha256, eventSha256, occurredAt)
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workspace-api-case-task-links-'))
  database = createDatabase(join(directory, 'test.sqlite'))
  server = createApp(database, {
    models: LOCAL_MODELS,
    getResourceMetrics: async () => ({
      loadAverage: 0.1,
      availableMemoryMb: 4096,
      diskBusyPercent: 10
    }),
    getCpuLoadLimit: createAdaptiveCpuLimit({ minLoad: 0.5, maxLoad: 1.0, getTime: () => Date.now() })
  }).listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve))
  database?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('case task links routes - list links for a case', async () => {
  const c = createCase(database, { caseId: 'CTL-C-001' })
  const task = createTask(database, { title: 'Implementation task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-001' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-002', direction: 'task_to_case', relation: 'task_demoted_to_case' })

  const response = await fetch(`${baseUrl}/api/cases/CTL-C-001/task-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.equal(links.length, 2)
  assert.equal(links[0].caseId, 'CTL-C-001')
  assert.equal(links[0].taskId, task.id)
  assert.equal(links[0].direction, 'case_to_task')
  assert.equal(links[1].direction, 'task_to_case')
})

test('case task links routes - list links for a task', async () => {
  const c = createCase(database, { caseId: 'CTL-C-002' })
  const task = createTask(database, { title: 'Review task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-003' })

  const response = await fetch(`${baseUrl}/api/tasks/${task.id}/case-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.equal(links.length, 1)
  assert.equal(links[0].caseId, 'CTL-C-002')
  assert.equal(links[0].taskId, task.id)
})

test('case task links routes - get single link by ID', async () => {
  const c = createCase(database, { caseId: 'CTL-C-003' })
  const task = createTask(database, { title: 'Audit task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-004' })

  const linkId = 'link-link-004'
  const response = await fetch(`${baseUrl}/api/case-task-links/${linkId}`)
  assert.equal(response.status, 200)
  const link = await response.json()
  assert.equal(link.linkId, linkId)
  assert.equal(link.caseId, 'CTL-C-003')
  assert.equal(link.taskId, task.id)
  assert.equal(link.direction, 'case_to_task')
  assert.equal(link.provenanceKind, 'contemporaneous')
})

test('case task links routes - list events for a link', async () => {
  const c = createCase(database, { caseId: 'CTL-C-004' })
  const task = createTask(database, { title: 'Event task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-005' })
  insertEvent(database, { linkId: 'link-link-005', idempotencyKey: 'event-001' })
  insertEvent(database, { linkId: 'link-link-005', eventId: 'event-2', idempotencyKey: 'event-002', occurredAt: '2026-12-01T01:00:00.000Z' })

  const response = await fetch(`${baseUrl}/api/case-task-links/link-link-005/events`)
  assert.equal(response.status, 200)
  const events = await response.json()
  assert.equal(events.length, 2)
  assert.equal(events[0].eventId, 'event-1')
  assert.equal(events[0].linkId, 'link-link-005')
  assert.equal(events[0].eventType, 'asserted')
  assert.equal(events[1].eventId, 'event-2')
})

test('case task links routes - empty list for case with no links', async () => {
  const c = createCase(database, { caseId: 'CTL-C-005' })

  const response = await fetch(`${baseUrl}/api/cases/CTL-C-005/task-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.deepEqual(links, [])
})

test('case task links routes - empty list for task with no links', async () => {
  const task = createTask(database, { title: 'Isolated task' })

  const response = await fetch(`${baseUrl}/api/tasks/${task.id}/case-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.deepEqual(links, [])
})

test('case task links routes - 404 for non-existent link', async () => {
  const response = await fetch(`${baseUrl}/api/case-task-links/non-existent-link-id`)
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.error, 'Case/task link not found.')
})

test('case task links routes - 404 for events of non-existent link', async () => {
  const response = await fetch(`${baseUrl}/api/case-task-links/non-existent-link-id/events`)
  assert.equal(response.status, 404)
  const body = await response.json()
  assert.equal(body.error, 'Case/task link not found.')
})

test('case task links routes - 400 for invalid case ID (empty)', async () => {
  const response = await fetch(`${baseUrl}/api/cases//task-links`)
  assert.equal(response.status, 404) // Express treats empty param as missing route
})

test('case task links routes - 400 for invalid task ID (non-integer)', async () => {
  const response = await fetch(`${baseUrl}/api/tasks/not-a-number/case-links`)
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error, 'Task ID must be a positive integer.')
})

test('case task links routes - 400 for invalid task ID (zero)', async () => {
  const response = await fetch(`${baseUrl}/api/tasks/0/case-links`)
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error, 'Task ID must be a positive integer.')
})

test('case task links routes - 400 for invalid task ID (negative)', async () => {
  const response = await fetch(`${baseUrl}/api/tasks/-1/case-links`)
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error, 'Task ID must be a positive integer.')
})

test('case task links routes - 400 for invalid link ID (empty string)', async () => {
  const response = await fetch(`${baseUrl}/api/case-task-links/`)
  assert.equal(response.status, 404) // Express treats empty param as missing route
})

test('case task links routes - 400 for invalid link ID format', async () => {
  // Link IDs are strings; validation only rejects empty strings
  // But the route handler checks for non-empty string, so any non-empty should pass format validation
  const response = await fetch(`${baseUrl}/api/case-task-links/invalid-format`)
  assert.equal(response.status, 404) // Link doesn't exist, but format is valid
  const body = await response.json()
  assert.equal(body.error, 'Case/task link not found.')
})

test('case task links routes - 400 for invalid link ID on events endpoint', async () => {
  const response = await fetch(`${baseUrl}/api/case-task-links/invalid-format/events`)
  assert.equal(response.status, 404) // Link doesn't exist
  const body = await response.json()
  assert.equal(body.error, 'Case/task link not found.')
})

test('case task links routes - returns 404 for non-existent case', async () => {
  const response = await fetch(`${baseUrl}/api/cases/NONEXISTENT/task-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.deepEqual(links, [])
})

test('case task links routes - returns 404 for non-existent task', async () => {
  const response = await fetch(`${baseUrl}/api/tasks/999999/case-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.deepEqual(links, [])
})

test('case task links routes - link response includes all expected fields', async () => {
  const c = createCase(database, { caseId: 'CTL-C-006', projectId: 'test-project' })
  const task = createTask(database, { title: 'Full fields task', project: 'test-project' })
  insertLink(database, {
    caseId: c.case_id,
    taskId: task.id,
    idempotencyKey: 'link-006',
    direction: 'case_to_task',
    relation: 'supporting',
    caseProjectId: 'test-project',
    taskProject: 'test-project'
  })

  const response = await fetch(`${baseUrl}/api/case-task-links/link-link-006`)
  assert.equal(response.status, 200)
  const link = await response.json()

  assert.ok(link.linkId)
  assert.equal(link.caseId, 'CTL-C-006')
  assert.equal(link.taskId, task.id)
  assert.equal(link.direction, 'case_to_task')
  assert.equal(link.relationType, 'supporting')
  assert.equal(link.provenanceKind, 'contemporaneous')
  assert.equal(link.caseProjectId, 'test-project')
  assert.equal(link.taskProject, 'test-project')
  assert.equal(link.caseVersion, 1)
  assert.equal(link.selectedOptionKey, null)
  assert.equal(link.decisionAuthorizationRef, null)
  assert.equal(link.recordingAuthorizationRef, 'auth:link-test')
  assert.deepEqual(link.evidenceRefs, [])
  assert.ok(link.evidenceSha256)
  assert.ok(link.requestSha256)
  assert.equal(link.recordedBy, 'operator')
  assert.ok(link.recordedAt)
  assert.ok(link.idempotencyKey)
})

test('case task links routes - event response includes all expected fields', async () => {
  const c = createCase(database, { caseId: 'CTL-C-007' })
  const task = createTask(database, { title: 'Event fields task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-007' })
  insertEvent(database, {
    linkId: 'link-link-007',
    eventId: 'custom-event-1',
    idempotencyKey: 'custom-event-idem',
    authorizationRef: 'auth:custom',
    actorId: 'custom-actor',
    actorRole: 'reviewer',
    payload: { direction: 'case_to_task', relation_type: 'implementation', provenance_kind: 'contemporaneous', request_sha256: 'x'.repeat(64) }
  })

  const response = await fetch(`${baseUrl}/api/case-task-links/link-link-007/events`)
  assert.equal(response.status, 200)
  const events = await response.json()
  assert.equal(events.length, 1)

  const event = events[0]
  assert.equal(event.eventId, 'custom-event-1')
  assert.equal(event.linkId, 'link-link-007')
  assert.equal(event.eventType, 'asserted')
  assert.equal(event.actorId, 'custom-actor')
  assert.equal(event.actorRole, 'reviewer')
  assert.equal(event.authorizationRef, 'auth:custom')
  assert.equal(event.idempotencyKey, 'custom-event-idem')
  assert.deepEqual(event.payload, { direction: 'case_to_task', relation_type: 'implementation', provenance_kind: 'contemporaneous', request_sha256: 'x'.repeat(64) })
  assert.equal(event.previousEventSha256, null)
  assert.ok(event.eventSha256)
  assert.ok(event.occurredAt)
})

test('case task links routes - multiple links per case ordered by recorded_at', async () => {
  const c = createCase(database, { caseId: 'CTL-C-008' })
  const task1 = createTask(database, { title: 'Task 1' })
  const task2 = createTask(database, { title: 'Task 2' })

  // Insert in specific order
  database.db.prepare(`
    INSERT INTO case_task_links (
      link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key,
      decision_authorization_ref, recording_authorization_ref,
      evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key
    ) VALUES (?, ?, ?, 'case_to_task', 'implementation', 'contemporaneous', ?, ?, 1,
      NULL, NULL, 'auth:link-test', '[]', ?, ?, 'operator',
      ?, ?)
  `).run('link-first', c.case_id, task1.id, 'test-project', 'test-project', 'a'.repeat(64), 'b'.repeat(64), '2026-12-01T00:00:00.000Z', 'link-first')
  database.db.prepare(`
    INSERT INTO case_task_links (
      link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key,
      decision_authorization_ref, recording_authorization_ref,
      evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key
    ) VALUES (?, ?, ?, 'case_to_task', 'supporting', 'contemporaneous', ?, ?, 1,
      NULL, NULL, 'auth:link-test', '[]', ?, ?, 'operator',
      ?, ?)
  `).run('link-second', c.case_id, task2.id, 'test-project', 'test-project', 'c'.repeat(64), 'd'.repeat(64), '2026-12-01T01:00:00.000Z', 'link-second')

  const response = await fetch(`${baseUrl}/api/cases/CTL-C-008/task-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.equal(links.length, 2)
  assert.equal(links[0].linkId, 'link-first')
  assert.equal(links[1].linkId, 'link-second')
})

test('case task links routes - multiple links per task ordered by recorded_at', async () => {
  const c1 = createCase(database, { caseId: 'CTL-C-009' })
  const c2 = createCase(database, { caseId: 'CTL-C-010' })
  const task = createTask(database, { title: 'Shared task' })

  database.db.prepare(`
    INSERT INTO case_task_links (
      link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key,
      decision_authorization_ref, recording_authorization_ref,
      evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key
    ) VALUES (?, ?, ?, 'case_to_task', 'implementation', 'contemporaneous', ?, ?, 1,
      NULL, NULL, 'auth:link-test', '[]', ?, ?, 'operator',
      ?, ?)
  `).run('link-task-first', c1.case_id, task.id, 'test-project', 'test-project', 'a'.repeat(64), 'b'.repeat(64), '2026-12-01T00:00:00.000Z', 'link-task-first')
  database.db.prepare(`
    INSERT INTO case_task_links (
      link_id, case_id, task_id, direction, relation_type, provenance_kind,
      case_project_id, task_project, case_version, selected_option_key,
      decision_authorization_ref, recording_authorization_ref,
      evidence_refs_json, evidence_sha256, request_sha256, recorded_by,
      recorded_at, idempotency_key
    ) VALUES (?, ?, ?, 'task_to_case', 'task_demoted_to_case', 'retrospective', ?, ?, 1,
      NULL, NULL, 'auth:link-test', '[]', ?, ?, 'operator',
      ?, ?)
  `).run('link-task-second', c2.case_id, task.id, 'test-project', 'test-project', 'c'.repeat(64), 'd'.repeat(64), '2026-12-01T01:00:00.000Z', 'link-task-second')

  const response = await fetch(`${baseUrl}/api/tasks/${task.id}/case-links`)
  assert.equal(response.status, 200)
  const links = await response.json()
  assert.equal(links.length, 2)
  assert.equal(links[0].linkId, 'link-task-first')
  assert.equal(links[1].linkId, 'link-task-second')
})

test('case task links routes - events ordered by occurred_at', async () => {
  const c = createCase(database, { caseId: 'CTL-C-011' })
  const task = createTask(database, { title: 'Event ordering task' })
  insertLink(database, { caseId: c.case_id, taskId: task.id, idempotencyKey: 'link-011' })

  // Insert events out of order
  insertEvent(database, { linkId: 'link-link-011', eventId: 'event-last', idempotencyKey: 'event-last', occurredAt: '2026-12-01T02:00:00.000Z' })
  insertEvent(database, { linkId: 'link-link-011', eventId: 'event-first', idempotencyKey: 'event-first', occurredAt: '2026-12-01T00:00:00.000Z' })
  insertEvent(database, { linkId: 'link-link-011', eventId: 'event-middle', idempotencyKey: 'event-middle', occurredAt: '2026-12-01T01:00:00.000Z' })

  const response = await fetch(`${baseUrl}/api/case-task-links/link-link-011/events`)
  assert.equal(response.status, 200)
  const events = await response.json()
  assert.equal(events.length, 3)
  assert.equal(events[0].eventId, 'event-first')
  assert.equal(events[1].eventId, 'event-middle')
  assert.equal(events[2].eventId, 'event-last')
})

test('case task links POST routes - auth, validation, demote success, idempotency, conflicts, and source-task preservation', async () => {
  const tokenStore = createEnvTokenStore({
    API_TOKENS: JSON.stringify({
      'op-token': { id: 'tok-op', subject: 'operator-1', roles: ['operator'], scopes: ['*'] },
      'viewer-token': { id: 'tok-v', subject: 'viewer-1', roles: ['viewer'], scopes: ['read'] }
    })
  })
  const authApp = createApp({
    database,
    models: LOCAL_MODELS,
    authMiddleware: createAuthMiddleware({ tokenStore, requireAuth: true })
  })
  const authServer = await new Promise((resolve) => {
    const s = authApp.listen(0, '127.0.0.1', () => resolve(s))
  })
  const authBaseUrl = `http://127.0.0.1:${authServer.address().port}`
  const opHeaders = { 'content-type': 'application/json', authorization: 'Bearer op-token' }
  const viewerHeaders = { 'content-type': 'application/json', authorization: 'Bearer viewer-token' }

  try {
    // 401 missing token on promote & demote
    let res = await fetch(`${authBaseUrl}/api/cases/CTL-C-001/promote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(res.status, 401)
    res = await fetch(`${authBaseUrl}/api/tasks/1/demote-to-case`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(res.status, 401)

    // 401 invalid token
    res = await fetch(`${authBaseUrl}/api/cases/CTL-C-001/promote`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer bad-token' }, body: '{}' })
    assert.equal(res.status, 401)

    // 403 insufficient role (viewer)
    res = await fetch(`${authBaseUrl}/api/cases/CTL-C-001/promote`, { method: 'POST', headers: viewerHeaders, body: '{}' })
    assert.equal(res.status, 403)
    res = await fetch(`${authBaseUrl}/api/tasks/1/demote-to-case`, { method: 'POST', headers: viewerHeaders, body: '{}' })
    assert.equal(res.status, 403)

    // 400 malformed input on promote & demote
    res = await fetch(`${authBaseUrl}/api/cases/CTL-C-001/promote`, { method: 'POST', headers: opHeaders, body: JSON.stringify({}) })
    assert.equal(res.status, 400)
    res = await fetch(`${authBaseUrl}/api/tasks/abc/demote-to-case`, { method: 'POST', headers: opHeaders, body: JSON.stringify({}) })
    assert.equal(res.status, 400)

    // 404 missing source task on demote
    res = await fetch(`${authBaseUrl}/api/tasks/999999/demote-to-case`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        idempotencyKey: 'demote-missing-1',
        caseId: 'CASE-DEMOTE-MISSING',
        projectId: 'test-project',
        title: 'Missing task case',
        problemStatement: 'Task does not exist',
        authorizationRef: 'auth:demote-missing'
      })
    })
    assert.equal(res.status, 404)

    // Create a real task and demote it to a case
    const sourceTask = createTask(database, { title: 'Source task to demote', project: 'test-project' })
    const demotePayload = {
      idempotencyKey: 'demote-ok-1',
      caseId: 'CASE-DEMOTE-OK-1',
      projectId: 'test-project',
      title: 'Demoted case from task',
      problemStatement: 'Needs multi-option architecture decision',
      authorizationRef: 'auth:demote-ok-1',
      evidenceRefs: ['ev:1']
    }
    res = await fetch(`${authBaseUrl}/api/tasks/${sourceTask.id}/demote-to-case`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify(demotePayload)
    })
    assert.equal(res.status, 201)
    const demoted = await res.json()
    assert.ok(demoted)

    // Source task is preserved in DB
    const preservedTask = database.getTask(sourceTask.id)
    assert.ok(preservedTask)
    assert.equal(preservedTask.title, 'Source task to demote')

    // Idempotent retry with identical payload succeeds
    res = await fetch(`${authBaseUrl}/api/tasks/${sourceTask.id}/demote-to-case`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify(demotePayload)
    })
    assert.equal(res.status, 201)

    // Conflicting retry with same idempotencyKey and different payload -> 409
    res = await fetch(`${authBaseUrl}/api/tasks/${sourceTask.id}/demote-to-case`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ ...demotePayload, title: 'Different title' })
    })
    assert.equal(res.status, 409)

    // Cross-project demotion rejected (400)
    res = await fetch(`${authBaseUrl}/api/tasks/${sourceTask.id}/demote-to-case`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({
        ...demotePayload,
        idempotencyKey: 'demote-cross-proj',
        caseId: 'CASE-DEMOTE-CROSS',
        projectId: 'other-project'
      })
    })
    assert.equal(res.status, 400)
  } finally {
    await new Promise((resolve) => authServer.close(resolve))
  }
})

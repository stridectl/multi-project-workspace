// Objective: Expose GET endpoints for case/task association links and events, and POST endpoints for promote/demote operations.
// Requirements: Validate path IDs and query params; map domain/not-found/validation errors to safe HTTP 400/404/409/500 without leaking internals.
// Decisions: Mutating routes (POST) are auth-gated with requireRole('admin', 'operator').
// Relevant Files: apps/api/src/routes/caseTaskLinks.js, apps/api/src/db/caseTaskLinks.js, apps/api/src/db/cases.js, apps/api/src/app.js
// Important Context: User file. Route group for /api/cases/:caseId/task-links, /api/tasks/:taskId/case-links, /api/case-task-links/:linkId, /api/case-task-links/:linkId/events, /api/cases/:caseId/promote, /api/tasks/:taskId/demote-to-case.
// Work State: Active: Implementing auth-gated POST routes for case promotion and task demotion to case.
import { Router } from 'express'

function parsePositiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null) return null
  if (!/^[1-9]\d*$/.test(value)) return null
  const num = Number(value)
  return Number.isSafeInteger(num) && num <= max ? num : null
}

function parseNonEmptyString(value) {
  if (value === undefined || value === null) return null
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseSingleLineString(value, maxLength = 500) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > maxLength) return null
  if (trimmed.includes('\n') || trimmed.includes('\r')) return null
  return trimmed
}

function parseStringArray(value, maxItems = 50, maxItemLength = 500) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return null
  if (value.length > maxItems) return null
  const result = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const trimmed = item.trim()
    if (!trimmed) return null
    if (trimmed.length > maxItemLength) return null
    if (trimmed.includes('\n') || trimmed.includes('\r')) return null
    result.push(trimmed)
  }
  return result
}

function parsePromotionTasks(value) {
  if (!Array.isArray(value)) return null
  if (value.length === 0) return null
  if (value.length > 50) return null
  const result = []
  for (const task of value) {
    if (!task || typeof task !== 'object') return null
    const title = parseSingleLineString(task.title, 200)
    const project = parseSingleLineString(task.project, 100)
    const kind = parseSingleLineString(task.kind, 50)
    const metadata = task.metadata
    if (!title || !project || !kind) return null
    if (metadata !== undefined && (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata))) {
      return null
    }
    result.push({ title, project, kind, metadata: metadata ?? {} })
  }
  return result
}

function mapErrorToResponse(error, response) {
  const message = error.message
  // Validation errors -> 400
  if (
    message === 'case_task_link_case_id_invalid' ||
    message === 'case_id_invalid' ||
    message === 'case_task_link_task_id_invalid' ||
    message === 'case_task_link_id_invalid' ||
    message === 'case_promotion_idempotency_key_required' ||
    message === 'case_promotion_idempotency_key_invalid' ||
    message === 'case_promotion_invalid_control_char' ||
    message === 'case_promotion_invalid_unicode' ||
    message === 'case_promotion_requires_distinct_idempotency_key' ||
    message === 'case_promotion_tasks_invalid' ||
    message === 'case_option_task_count_mismatch' ||
    message === 'case_option_no_task_promotion' ||
    message === 'case_option_requires_separate_governance_mechanism' ||
    message === 'case_option_not_found' ||
    message === 'case_not_decided' ||
    message === 'case_version_conflict' ||
    message === 'case_promotion_cross_project_disabled' ||
    message === 'case_promotion_managed_bootstrap_unsupported' ||
    message === 'case_promotion_bootstrap_unavailable' ||
    message === 'case_promotion_bootstrap_key_collision' ||
    message === 'case_promotion_tasks_store_unavailable' ||
    message === 'case_task_link_task_id_invalid' ||
    message === 'case_task_link_recording_authorization_required' ||
    message === 'case_task_link_idempotency_key_required' ||
    message === 'case_task_link_idempotency_key_invalid' ||
    message === 'case_project_id_invalid' ||
    message === 'case_title_required' ||
    message === 'case_problem_statement_required' ||
    message === 'case_task_link_evidence_refs_invalid' ||
    message === 'case_task_link_cross_project_disabled' ||
    message === 'case_task_demotion_operator_required' ||
    message === 'case_promotion_operator_required'
  ) {
    return response.status(400).json({ error: toUserMessage(message) })
  }
  // Not found -> 404
  if (
    message === 'case_task_link_task_not_found' ||
    message === 'case_already_exists'
  ) {
    return response.status(404).json({ error: toUserMessage(message) })
  }
  // Conflict -> 409
  if (
    message === 'case_already_promoted_immutable' ||
    message === 'case_promotion_idempotency_conflict' ||
    message === 'case_task_link_idempotency_conflict' ||
    message === 'case_task_link_integrity_incomplete'
  ) {
    return response.status(409).json({ error: toUserMessage(message) })
  }
  // Authorization -> 403 (handled by middleware)
  // Internal error -> 500
  console.error('Case/task link operation failed:', error)
  return response.status(500).json({ error: 'Internal server error.' })
}

function toUserMessage(code) {
  const messages = {
    case_task_link_case_id_invalid: 'Invalid case ID.',
    case_task_link_task_id_invalid: 'Invalid task ID.',
    case_task_link_id_invalid: 'Invalid link ID.',
    case_promotion_idempotency_key_required: 'Idempotency key is required.',
    case_promotion_idempotency_key_invalid: 'Idempotency key must be a single line, max 128 characters.',
    case_promotion_invalid_control_char: 'Idempotency key contains invalid control characters.',
    case_promotion_invalid_unicode: 'Idempotency key contains invalid Unicode.',
    case_promotion_requires_distinct_idempotency_key: 'Promotion idempotency key must differ from decision key.',
    case_promotion_tasks_invalid: 'Tasks array is required and must contain valid task objects.',
    case_option_task_count_mismatch: 'Task count does not match option requirements.',
    case_option_no_task_promotion: 'Selected option does not allow task promotion.',
    case_option_requires_separate_governance_mechanism: 'Selected option requires separate governance mechanism.',
    case_option_not_found: 'Selected option not found.',
    case_not_decided: 'Case must be in decided status to promote.',
    case_version_conflict: 'Case version conflict. Please retry with current version.',
    case_promotion_cross_project_disabled: 'Cross-project promotion is not supported.',
    case_promotion_managed_bootstrap_unsupported: 'Managed project bootstrap not supported for this project.',
    case_promotion_bootstrap_unavailable: 'Bootstrap registration unavailable.',
    case_promotion_bootstrap_key_collision: 'Bootstrap key collision detected.',
    case_promotion_tasks_store_unavailable: 'Task creation store unavailable.',
    case_task_link_recording_authorization_required: 'Authorization reference is required.',
    case_task_link_idempotency_key_required: 'Idempotency key is required.',
    case_task_link_idempotency_key_invalid: 'Idempotency key must be a single line, max 128 characters.',
    case_project_id_invalid: 'Project ID is required, max 100 characters.',
    case_title_required: 'Title is required, max 200 characters.',
    case_problem_statement_required: 'Problem statement is required, max 8000 characters.',
    case_task_link_evidence_refs_invalid: 'Evidence refs must be an array of non-empty strings, max 50 items.',
    case_task_link_cross_project_disabled: 'Cross-project demotion is not supported.',
    case_task_demotion_operator_required: 'Operator role required for demotion.',
    case_promotion_operator_required: 'Operator role required for promotion.',
    case_task_link_task_not_found: 'Source task not found.',
    case_already_exists: 'Case already exists.',
    case_already_promoted_immutable: 'Case is already promoted and immutable.',
    case_promotion_idempotency_conflict: 'Idempotency conflict: same key with different payload.',
    case_task_link_idempotency_conflict: 'Idempotency conflict: same key with different payload.',
    case_task_link_integrity_incomplete: 'Case/task link integrity check failed.'
  }
  return messages[code] || 'Invalid request.'
}

export function createCaseTaskLinksRouter({ database, authMiddleware }) {
  const router = Router()

  // GET /api/cases/:caseId/task-links
  // List all task links for a case
  router.get('/api/cases/:caseId/task-links', (request, response) => {
    const caseId = parseNonEmptyString(request.params.caseId)
    if (!caseId) {
      return response.status(400).json({ error: 'Case ID must be a non-empty string.' })
    }

    try {
      const links = database.listCaseTaskLinks(caseId)
      return response.json(links)
    } catch (error) {
      if (error.message === 'case_task_link_case_id_invalid') {
        return response.status(400).json({ error: 'Invalid case ID.' })
      }
      console.error('Failed to list case task links:', error)
      return response.status(500).json({ error: 'Internal server error.' })
    }
  })

  // GET /api/tasks/:taskId/case-links
  // List all case links for a task
  router.get('/api/tasks/:taskId/case-links', (request, response) => {
    const taskId = parsePositiveInteger(request.params.taskId)
    if (taskId === null) {
      return response.status(400).json({ error: 'Task ID must be a positive integer.' })
    }

    try {
      const links = database.listTaskCaseLinks(taskId)
      return response.json(links)
    } catch (error) {
      if (error.message === 'case_task_link_task_id_invalid') {
        return response.status(400).json({ error: 'Invalid task ID.' })
      }
      console.error('Failed to list task case links:', error)
      return response.status(500).json({ error: 'Internal server error.' })
    }
  })

  // GET /api/case-task-links/:linkId
  // Get a single case/task link by link ID
  router.get('/api/case-task-links/:linkId', (request, response) => {
    const linkId = parseNonEmptyString(request.params.linkId)
    if (!linkId) {
      return response.status(400).json({ error: 'Link ID must be a non-empty string.' })
    }

    try {
      const link = database.getCaseTaskLink(linkId)
      if (!link) {
        return response.status(404).json({ error: 'Case/task link not found.' })
      }
      return response.json(link)
    } catch (error) {
      if (error.message === 'case_task_link_id_invalid') {
        return response.status(400).json({ error: 'Invalid link ID.' })
      }
      console.error('Failed to get case/task link:', error)
      return response.status(500).json({ error: 'Internal server error.' })
    }
  })

  // GET /api/case-task-links/:linkId/events
  // List events for a case/task link
  router.get('/api/case-task-links/:linkId/events', (request, response) => {
    const linkId = parseNonEmptyString(request.params.linkId)
    if (!linkId) {
      return response.status(400).json({ error: 'Link ID must be a non-empty string.' })
    }

    try {
      const events = database.listCaseTaskLinkEvents(linkId)
      if (events === null) {
        return response.status(404).json({ error: 'Case/task link not found.' })
      }
      return response.json(events)
    } catch (error) {
      if (error.message === 'case_task_link_id_invalid') {
        return response.status(400).json({ error: 'Invalid link ID.' })
      }
      console.error('Failed to list case/task link events:', error)
      return response.status(500).json({ error: 'Internal server error.' })
    }
  })

  // POST /api/cases/:caseId/promote
  // Promote a decided case to create tasks
  router.post(
    '/api/cases/:caseId/promote',
    authMiddleware,
    (request, response, next) => {
      if (!request.auth?.roles?.some(r => ['admin', 'operator'].includes(r))) {
        return response.status(403).json({ error: 'Required role: admin or operator' })
      }
      next()
    },
    async (request, response) => {
      const caseId = parseNonEmptyString(request.params.caseId)
      if (!caseId) {
        return response.status(400).json({ error: 'Case ID must be a non-empty string.' })
      }

      const actorId = request.auth.subject
      const actorRole = request.auth.roles?.includes('operator') ? 'operator' : request.auth.roles?.[0]
      const idempotencyKey = parseSingleLineString(request.body?.idempotencyKey, 128)
      const authorizationRef = parseSingleLineString(request.body?.authorizationRef, 500)
      const expectedVersion = request.body?.expectedVersion !== undefined
        ? parsePositiveInteger(request.body.expectedVersion)
        : undefined
      const expectedGeneration = request.body?.expectedGeneration !== undefined
        ? parsePositiveInteger(request.body.expectedGeneration)
        : undefined
      const tasks = parsePromotionTasks(request.body?.tasks)
      const relationType = parseSingleLineString(request.body?.relationType, 50) ?? 'implementation'
      const evidenceRefs = parseStringArray(request.body?.evidenceRefs)

      if (!idempotencyKey) {
        return response.status(400).json({ error: 'Idempotency key is required (max 128 chars, single line).' })
      }
      if (!tasks) {
        return response.status(400).json({ error: 'Tasks array is required with valid task objects (title, project, kind).' })
      }
      if (evidenceRefs === null) {
        return response.status(400).json({ error: 'Evidence refs must be an array of non-empty strings (max 50 items, max 500 chars each).' })
      }
      if (expectedVersion !== undefined && expectedVersion === null) {
        return response.status(400).json({ error: 'Expected version must be a positive integer.' })
      }
      if (expectedGeneration !== undefined && expectedGeneration === null) {
        return response.status(400).json({ error: 'Expected generation must be a positive integer.' })
      }
      if (!['implementation', 'supporting', 'related'].includes(relationType)) {
        return response.status(400).json({ error: 'Relation type must be one of: implementation, supporting, related.' })
      }

      try {
        const result = database.promoteCase({
          actorId,
          actorRole,
          caseId,
          idempotencyKey,
          authorizationRef,
          expectedVersion,
          expectedGeneration,
          tasks,
          relationType,
          evidenceRefs
        })
        return response.status(201).json(result)
      } catch (error) {
        return mapErrorToResponse(error, response)
      }
    }
  )

  // POST /api/tasks/:taskId/demote-to-case
  // Demote a task to a new case
  router.post(
    '/api/tasks/:taskId/demote-to-case',
    authMiddleware,
    (request, response, next) => {
      if (!request.auth?.roles?.some(r => ['admin', 'operator'].includes(r))) {
        return response.status(403).json({ error: 'Required role: admin or operator' })
      }
      next()
    },
    async (request, response) => {
      const taskId = parsePositiveInteger(request.params.taskId)
      if (taskId === null) {
        return response.status(400).json({ error: 'Task ID must be a positive integer.' })
      }

      const actorId = request.auth.subject
      const actorRole = request.auth.roles?.includes('operator') ? 'operator' : request.auth.roles?.[0]
      const idempotencyKey = parseSingleLineString(request.body?.idempotencyKey, 128)
      const caseId = parseNonEmptyString(request.body?.caseId)
      const projectId = parseSingleLineString(request.body?.projectId, 100)
      const title = parseSingleLineString(request.body?.title, 200)
      const problemStatement = request.body?.problemStatement
        ? String(request.body.problemStatement).trim()
        : null
      const authorizationRef = parseSingleLineString(request.body?.authorizationRef, 500)
      const evidenceRefs = parseStringArray(request.body?.evidenceRefs)

      if (!idempotencyKey) {
        return response.status(400).json({ error: 'Idempotency key is required (max 128 chars, single line).' })
      }
      if (!caseId) {
        return response.status(400).json({ error: 'Case ID is required (non-empty string).' })
      }
      if (!projectId) {
        return response.status(400).json({ error: 'Project ID is required (max 100 chars, single line).' })
      }
      if (!title) {
        return response.status(400).json({ error: 'Title is required (max 200 chars, single line).' })
      }
      if (!problemStatement || problemStatement.length > 8000) {
        return response.status(400).json({ error: 'Problem statement is required (max 8000 chars).' })
      }
      if (!authorizationRef) {
        return response.status(400).json({ error: 'Authorization reference is required (max 500 chars, single line).' })
      }
      if (evidenceRefs === null) {
        return response.status(400).json({ error: 'Evidence refs must be an array of non-empty strings (max 50 items, max 500 chars each).' })
      }

      try {
        const result = database.demoteTaskToCase({
          actorId,
          actorRole,
          taskId,
          idempotencyKey,
          caseId,
          projectId,
          title,
          problemStatement,
          authorizationRef,
          evidenceRefs
        })
        return response.status(201).json(result)
      } catch (error) {
        return mapErrorToResponse(error, response)
      }
    }
  )

  return router
}
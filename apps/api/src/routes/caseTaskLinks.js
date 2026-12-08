// Objective: Expose read-only GET endpoints for case/task association links and events.
// Requirements: Validate path IDs and query params; map domain/not-found/validation errors to safe HTTP 400/404/500 without leaking internals.
// Decisions: No mutating routes (POST/PUT/PATCH/DELETE) because auth middleware is not yet established.
// Relevant Files: apps/api/src/routes/caseTaskLinks.js, apps/api/src/db/caseTaskLinks.js, apps/api/src/app.js
// Important Context: User file. Route group for /api/cases/:caseId/task-links, /api/tasks/:taskId/case-links, /api/case-task-links/:linkId, /api/case-task-links/:linkId/events.
// Work State: Active: Implementing read-only GET routes for case/task links.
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

export function createCaseTaskLinksRouter({ database }) {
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

  return router
}

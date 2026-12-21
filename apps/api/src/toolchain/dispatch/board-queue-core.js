/**
 * Pure board-to-queue mapping algebra (MPW-BOARD-QUEUE-CORE-001).
 *
 * Zero host I/O: board tasks and already-resolved repository info are inputs,
 * and the capture time is injected. The adapter in scripts/swarm-board-queue-sync.mjs
 * owns the SQLite board read, path resolution, and queue writes.
 */

export function normalizePriority(value) {
  const v = String(value || '').trim().toUpperCase()
  if (['P0', 'P1', 'P2', 'P3'].includes(v)) return v
  if (['URGENT', 'CRITICAL'].includes(v)) return 'P0'
  if (['HIGH'].includes(v)) return 'P1'
  if (['MEDIUM', 'NORMAL'].includes(v)) return 'P2'
  if (['LOW'].includes(v)) return 'P3'
  return 'P2'
}

export function lines(value) {
  return String(value || '').split(/\r?\n/).map((v) => v.trim()).filter(Boolean)
}

/** Validate the board project slug (pure half of repository resolution). */
export function validateProjectSlug(project) {
  if (typeof project !== 'string' || !/^[A-Za-z0-9._-]+$/.test(project) || project === '.' || project === '..') {
    return { ok: false, reason: 'board_project_slug_invalid' }
  }
  return { ok: true }
}

export function eligibleBoardTask(task) {
  if (!task || !Number.isInteger(Number(task.id)) || Number(task.id) <= 0) return { ok: false, reason: 'board_task_id_invalid' }
  if (!['todo', 'in_progress'].includes(task.status)) return { ok: false, reason: 'board_task_not_active' }
  if (task.agent_run_id || String(task.worktree_path || '').trim() || String(task.origin_job_id || '').trim()) return { ok: false, reason: 'board_task_already_assigned' }
  if (String(task.work_active || '').trim()) return { ok: false, reason: 'board_task_has_active_work' }
  if (String(task.work_blocked || '').trim()) return { ok: false, reason: 'board_task_blocked' }
  return { ok: true }
}

/** Build the deterministic queue descriptor for one eligible board task. */
export function buildQueueDescriptor(task, { repository, project, nowIso } = {}) {
  const taskId = `board-${Number(task.id)}`
  return {
    taskId,
    state: 'queued',
    priority: normalizePriority(task.priority),
    costTier: 'daily',
    source: 'workspace_board_sync',
    summary: String(task.title || `Board task ${task.id}`).trim(),
    objective: String(task.objectives || task.description || task.title || '').trim(),
    reason: String(task.next_move || '').trim() || null,
    repository,
    project,
    governanceOnly: Boolean(task.governed),
    executionAuthorized: task.governed ? false : undefined,
    evidence: {
      boardTaskId: Number(task.id),
      boardStatus: task.status,
      boardPriority: task.priority,
      boardTaskType: task.task_type,
      acceptanceCriteria: task.acceptance_criteria || '',
      requirements: task.requirements || '',
      decisions: task.decisions || '',
      importantContext: task.important_context || '',
      workCompleted: task.work_completed || '',
      capturedAt: nowIso
    },
    acceptanceCriteria: lines(task.acceptance_criteria),
    constraints: lines(task.requirements),
    assumptions: lines(task.decisions),
    scope: lines(task.relevant_files),
    provenance: {
      source: 'mpw_board',
      boardTaskId: Number(task.id),
      boardProject: project,
      boardStatus: task.status,
      boardUpdatedAt: task.updated_at || null,
      parentTaskId: task.parent_task_id ?? null
    },
    jobs: [{ type: 'plan', status: 'pending' }, { type: 'build', status: 'pending' }, { type: 'review', status: 'pending' }]
  }
}

/**
 * Read active MPW board tasks and idempotently seed the workspace-wide queue.
 * The SQLite board is opened read-only; only the active queue is written when
 * apply=true. A project must map to a direct child Git repository under ~/Code.
 */
import Database from 'better-sqlite3'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTask, readTask } from '../apps/api/src/toolchain/dispatch/job-queue.js'
import {
  buildQueueDescriptor,
  eligibleBoardTask,
  validateProjectSlug
} from '../apps/api/src/toolchain/dispatch/board-queue-core.js'
import { resolveDatabasePath } from './env.mjs'

const MODULE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function readActiveBoardTasks({ databasePath = null, env = process.env } = {}) {
  const path = resolve(databasePath || resolveDatabasePath({ env, rootDir: MODULE_ROOT }))
  if (!existsSync(path)) throw new Error(`workspace_board_database_missing:${path}`)
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 5000 })
  try {
    db.pragma('query_only = ON')
    return db.prepare(`
      SELECT id, title, description, project, status, priority, task_type,
             acceptance_criteria, objectives, requirements, decisions,
             relevant_files, important_context, work_completed, work_active,
             work_blocked, next_move, worktree_path, origin_job_id,
             parent_task_id, agent_run_id, created_at, updated_at, governed
      FROM tasks
      WHERE status IN ('todo', 'in_progress')
      ORDER BY updated_at ASC, id ASC
    `).all()
  } finally {
    db.close()
  }
}

function resolveProjectRepository(project, workspaceRoot) {
  const slug = validateProjectSlug(project)
  if (!slug.ok) return slug
  try {
    const repository = realpathSync(resolve(workspaceRoot, project))
    if (dirname(repository) !== workspaceRoot || repository === workspaceRoot) return { ok: false, reason: 'board_project_outside_workspace' }
    if (!existsSync(join(repository, '.git'))) return { ok: false, reason: 'board_project_repository_missing' }
    return { ok: true, repository, project: basename(repository) }
  } catch {
    return { ok: false, reason: 'board_project_repository_unresolved' }
  }
}

export function syncBoardTasksToQueue({
  tasks = [],
  queueDir,
  workspaceRoot,
  apply = false
} = {}) {
  if (typeof queueDir !== 'string' || !queueDir.trim()) throw new Error('board_queue_dir_required')
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) throw new Error('board_workspace_root_required')
  const root = realpathSync(resolve(workspaceRoot))
  const created = []
  const wouldCreate = []
  const skipped = []
  const blocked = []

  for (const task of Array.isArray(tasks) ? tasks : []) {
    const eligibility = eligibleBoardTask(task)
    if (!eligibility.ok) {
      skipped.push({ boardTaskId: task?.id ?? null, reason: eligibility.reason })
      continue
    }
    const taskId = `board-${Number(task.id)}`
    if (readTask(queueDir, taskId)) {
      skipped.push({ boardTaskId: Number(task.id), taskId, reason: 'queue_record_exists' })
      continue
    }
    const repo = resolveProjectRepository(task.project, root)
    if (!repo.ok) {
      blocked.push({ boardTaskId: Number(task.id), project: task.project || null, reason: repo.reason })
      continue
    }

    const descriptor = buildQueueDescriptor(task, {
      repository: repo.repository,
      project: repo.project,
      nowIso: new Date().toISOString()
    })

    if (apply) {
      createTask(queueDir, descriptor)
      created.push(taskId)
    } else {
      wouldCreate.push(descriptor)
    }
  }

  return {
    ok: true,
    apply,
    activeBoardTaskCount: Array.isArray(tasks) ? tasks.length : 0,
    created,
    createdCount: created.length,
    wouldCreate,
    wouldCreateCount: wouldCreate.length,
    skipped,
    blocked
  }
}

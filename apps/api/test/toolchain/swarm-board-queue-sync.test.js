import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readQueue } from '../../src/toolchain/dispatch/job-queue.js'
import { readActiveBoardTasks, syncBoardTasksToQueue } from '../../../../scripts/swarm-board-queue-sync.mjs'

function makeRepo(root, name) {
  const repo = join(root, name)
  mkdirSync(join(repo, '.git'), { recursive: true })
  return repo
}

test('board task import reads SQLite in read-only mode', () => {
  const dir = mkdtempSync(join('/tmp', 'board-readonly-'))
  const dbPath = join(dir, 'workspace.sqlite')
  const db = new Database(dbPath)
  db.exec(`CREATE TABLE tasks (
    id INTEGER PRIMARY KEY, title TEXT, description TEXT, project TEXT, status TEXT,
    priority TEXT, task_type TEXT, acceptance_criteria TEXT, objectives TEXT,
    requirements TEXT, decisions TEXT, relevant_files TEXT, important_context TEXT,
    work_completed TEXT, work_active TEXT, work_blocked TEXT, next_move TEXT,
    worktree_path TEXT, origin_job_id TEXT, parent_task_id INTEGER, agent_run_id TEXT,
    created_at TEXT, updated_at TEXT, governed INTEGER
  ); INSERT INTO tasks (id,title,project,status,priority,created_at,updated_at,governed)
     VALUES (7,'Read-only task','alpha','todo','P1','2026-01-01','2026-01-02',0);`)
  db.close()
  try {
    const rows = readActiveBoardTasks({ databasePath: dbPath })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 7)
    assert.equal(rows[0].project, 'alpha')
    assert.throws(() => {
      const readonly = new Database(dbPath, { readonly: true })
      try { readonly.prepare("UPDATE tasks SET title='mutated' WHERE id=7").run() } finally { readonly.close() }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('board sync maps active tasks to repository-pinned queue records and skips assigned or unresolved work', () => {
  const root = mkdtempSync(join('/tmp', 'board-sync-root-'))
  const queueDir = join(root, 'queue')
  const alpha = makeRepo(root, 'alpha')
  makeRepo(root, 'stridenet-fabric')
  try {
    const tasks = [
      { id: 474, title: 'Expand Code sweep', project: 'alpha', status: 'in_progress', priority: 'P2', updated_at: '2026-01-01' },
      { id: 477, title: 'Governed migration', project: 'alpha', status: 'in_progress', priority: 'medium', governed: 1 },
      { id: 478, title: 'Already assigned', project: 'alpha', status: 'in_progress', worktree_path: '/tmp/worktree' },
      { id: 479, title: 'Unknown repo', project: 'missing-project', status: 'todo', priority: 'P1' },
      { id: 480, title: 'Blocked', project: 'alpha', status: 'todo', work_blocked: 'dependency' }
    ]
    const preview = syncBoardTasksToQueue({ tasks, queueDir, workspaceRoot: root, apply: false })
    assert.equal(preview.wouldCreateCount, 2)
    assert.equal(preview.blocked[0].reason, 'board_project_repository_unresolved')
    assert.ok(preview.skipped.some((x) => x.boardTaskId === 478 && x.reason === 'board_task_already_assigned'))
    assert.ok(preview.skipped.some((x) => x.boardTaskId === 480 && x.reason === 'board_task_blocked'))
    assert.equal(readQueue(queueDir).length, 0)

    const applied = syncBoardTasksToQueue({ tasks, queueDir, workspaceRoot: root, apply: true })
    assert.deepEqual(applied.created, ['board-474', 'board-477'])
    const queue = readQueue(queueDir)
    assert.equal(queue.length, 2)
    const governed = queue.find((x) => x.taskId === 'board-477')
    assert.equal(governed.repository, alpha)
    assert.equal(governed.governanceOnly, true)
    assert.equal(governed.executionAuthorized, false)
    assert.equal(governed.provenance.boardTaskId, 477)

    const repeat = syncBoardTasksToQueue({ tasks, queueDir, workspaceRoot: root, apply: true })
    assert.equal(repeat.createdCount, 0)
    assert.ok(repeat.skipped.some((x) => x.taskId === 'board-474' && x.reason === 'queue_record_exists'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

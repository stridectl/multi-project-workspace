// Objective: Compose the workspace database from per-domain stores behind one public entry.
// Requirements: Keep the createDatabase signature and returned surface identical, so routes, scripts, and tests never know about the split; run migrations before any store builds its statements; hand the toolRuns store to the event-emitting domains.
// Decisions: Each domain owns its statements, mappers, and methods in apps/api/src/db/; git worktrees take the repositories store so root resolution stays explicit; tasks and user files take the toolRuns store the same way so event stamping never reaches method signatures; task proposals take the tasks store so approve and rollback coordinate task creation and deletion in one transaction; close stays here because it owns the connection.
// Relevant Files: apps/api/src/database.js, apps/api/src/db/migrations.js, apps/api/src/db/tasks.js, apps/api/src/db/taskProposals.js, apps/api/src/db/repositories.js, apps/api/src/db/toolRuns.js, apps/api/src/db/mcpCatalog.js
// Important Context: User file. The composition entry for scripts/, the API, and the tests.
// Work State: Completed: Split into db/ domain modules as task #45; Active: None; Blocked: None; Next Move: Maintain as needed.
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { runMigrations } from './db/migrations.js'
import { createTasksStore } from './db/tasks.js'
import { createProjectWriterLeasesStore } from './db/projectWriterLeases.js'
import { createTaskBootstrapStore, createCurrentGenerationTaskBootstrapStore } from './db/taskBootstrap.js'
import { createTaskReadinessStore } from './db/taskReadiness.js'
import { createProjectWriterLeaseGuard } from './projectWriterLease.js'
import { createTaskProposalsStore } from './db/taskProposals.js'
import { createCasesStore } from './db/cases.js'
import { createCaseTaskLinksStore, createCaseTaskLinkWriter } from './db/caseTaskLinks.js'
import { createAiJobsStore } from './db/aiJobs.js'
import { createAiQuotaStore } from './db/aiQuota.js'
import { createUserFilesStore } from './db/userFiles.js'
import { createFoldersStore } from './db/folders.js'
import { createRepositoriesStore } from './db/repositories.js'
import { createGitWorktreesStore } from './db/gitWorktrees.js'
import { createToolsStore } from './db/tools.js'
import { createEnvironmentsStore } from './db/environments.js'
import { createMcpCatalogStore } from './db/mcpCatalog.js'
import { createAiSessionsStore } from './db/aiSessions.js'
import { createPromptTemplatesStore } from './db/promptTemplates.js'
import { createToolRunsStore } from './db/toolRuns.js'
import { createAgentRunsStore } from './db/agentRuns.js'
import { createAgentTaskOpsStore } from './db/agentTaskOps.js'
import { createAgentScriptsStore } from './db/agentScripts.js'
import { createSensorsStore } from './db/sensors.js'

const defaultDatabasePath = fileURLToPath(new URL('../data/workspace.sqlite', import.meta.url))

export function createDatabase(
  databasePath = process.env.DATABASE_PATH || defaultDatabasePath,
  { rootDir, artifactDir } = {}
) {
  // Special-case SQLite's in-memory sentinel so tests using ':memory:' do not
  // create a literal file named ':memory:' (with -wal/-shm siblings) on disk.
  const isInMemory = String(databasePath) === ':memory:'
  const resolvedPath = isInMemory
    ? ':memory:'
    : (rootDir !== undefined
      ? resolve(String(rootDir), databasePath)
      : resolve(databasePath))
  if (!isInMemory) mkdirSync(dirname(resolvedPath), { recursive: true })

  const connection = new Database(resolvedPath)
  if (!isInMemory) connection.pragma('journal_mode = WAL')
  connection.pragma('foreign_keys = ON')
  runMigrations(connection, { rootDir, databasePath: resolvedPath, defaultDatabasePath })

  const repositories = createRepositoriesStore(connection)
  const repositoryScopes = connection.prepare('SELECT id AS repositoryId, name, root_path AS rootPath FROM repositories WHERE id IN (1, 4)').all()
  const gitWorktrees = createGitWorktreesStore(connection, { repositories })
  const writerLeases = createProjectWriterLeasesStore(connection)
  const taskBootstrap = createTaskBootstrapStore(connection)
  const currentGenerationTaskBootstrap = createCurrentGenerationTaskBootstrapStore(connection)
  const taskReadiness = createTaskReadinessStore(connection)
  const writerLeaseGuard = createProjectWriterLeaseGuard({ connection, leaseStore: writerLeases, repositories: repositoryScopes, worktrees: () => gitWorktrees.listGitWorktrees() })
  const toolRuns = createToolRunsStore(connection)
  const tasks = createTasksStore(connection, { toolRuns, writerLeaseGuard })
  const proposals = createTaskProposalsStore(connection, { tasks })
  const recordCaseTaskLink = createCaseTaskLinkWriter(connection)
  const cases = createCasesStore(connection, {
    tasks,
    registerTaskAtCurrentGeneration: currentGenerationTaskBootstrap.registerTaskAtCurrentGeneration,
    recordCaseTaskLink
  })
  const agentRuns = createAgentRunsStore(connection)
  const agentTaskOps = createAgentTaskOpsStore(connection, { tasks, proposals, agentRuns })
  return {
    ...tasks,
    writerLeases,
    registerTaskBootstrap: taskBootstrap.registerTaskBootstrap,
    registerTaskAtCurrentGeneration: currentGenerationTaskBootstrap.registerTaskAtCurrentGeneration,
    recordTaskReadiness: taskReadiness.recordTaskReadiness,
    writerLeaseGuard,
    ...createAiJobsStore(connection),
    ...createAiQuotaStore(connection),
    ...createUserFilesStore(connection, { toolRuns }),
    ...createFoldersStore(connection),
    ...proposals,
    ...cases,
    ...createCaseTaskLinksStore(connection),
    ...agentRuns,
    ...agentTaskOps,
    ...createAgentScriptsStore(connection, artifactDir ? { artifactDir } : {}),
    ...createSensorsStore(connection, { tasks }),
    ...repositories,
    ...gitWorktrees,
    ...createToolsStore(connection),
    ...createEnvironmentsStore(connection),
    ...createMcpCatalogStore(connection),
    ...createAiSessionsStore(connection),
    ...createPromptTemplatesStore(connection),
    ...toolRuns,
    db: connection,
    close() {
      connection.close()
    }
  }
}

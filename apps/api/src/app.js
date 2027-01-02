import { safeGitArgs } from './gitSafe.js'
// Objective: Compose the API application from per-domain route groups behind one public entry.
// Requirements: Keep the createApp signature and behavior identical so index.js and the tests never know about the split; resolve the verifier, task worktrees, and MCP discovery lazily so the API works from any cwd inside the repository; turn every mutating request into a tool run.
// Decisions: The shared context (scheduler, job store, metrics, budget) is built here and handed to each group; the repository scope is built once and shared by repositories, files, and folders so scoping cannot drift; the JSON error handler stays with the app because it is cross-group; the request-run middleware scopes an AsyncLocalStorage context with run() (never enterWith()) so events written by async handlers stamp their own request without one request overwriting another's run, and finishes the run on response finish or close; MCP discovery resolves the repository root once and passes it as the CLI cwd because the catalog is scoped to the working directory.
// Relevant Files: apps/api/src/app.js, apps/api/src/routes/tasks.js, apps/api/src/routes/aiDrafts.js, apps/api/src/routes/repositories.js, apps/api/src/routes/runs.js, apps/api/src/routes/mcp.js
// Important Context: User file. The composition entry for the API server and the tests.
// Work State: Completed: Split into routes/ group modules as task #45; env loading moved to the first import as task #63; Active: None; Blocked: None; Next Move: Maintain as needed.
import './env.js'
import express from 'express'
import { execFileSync } from 'node:child_process'
import { createResourceMonitor } from './resourceMonitor.js'
import { createAdaptiveCpuLimit } from './adaptiveCpuLimit.js'
import { modelQuotaProfiles } from './modelRegistry.js'
import { createModelRegistry } from './modelRegistryHost.js'
import { createModelScheduler } from './modelScheduler.js'
import { createModelClient } from './modelClient.js'
import { parseFallbackChain } from './modelFallback.js'
import { createTaskJobStore } from './taskJobStore.js'
import { createModelMetrics } from './modelMetrics.js'
import { createModelBudget } from './modelBudgetAdapter.js'
import { createLocalVerifier } from './localVerifier.js'
import { createTaskWorktrees } from './taskWorktrees.js'
import { discoverMcpCatalog } from './mcpDiscovery.js'
import { createVerifyRouter } from './routes/verify.js'
import { createTasksRouter } from './routes/tasks.js'
import { createRepositoryScope, createRepositoriesRouter } from './routes/repositories.js'
import { createFilesRouter } from './routes/files.js'
import { createFoldersRouter } from './routes/folders.js'
import { createGitWorktreesRouter } from './routes/gitWorktrees.js'
import { createToolsRouter } from './routes/tools.js'
import { createEnvironmentsRouter } from './routes/environments.js'
import { createAiSessionsRouter } from './routes/aiSessions.js'
import { createPromptTemplatesRouter } from './routes/promptTemplates.js'
import { createModelsRouter } from './routes/models.js'
import { createAiDraftsRouter } from './routes/aiDrafts.js'
import { createRunsRouter } from './routes/runs.js'
import { createMcpRouter } from './routes/mcp.js'
import { createProposalsRouter } from './routes/proposals.js'
import { createSensorsRouter } from './routes/sensors.js'
import { createSwarmLiveRouter } from './routes/swarmLive.js'
import { createCaseTaskLinksRouter } from './routes/caseTaskLinks.js'
import { createAuthMiddleware, createEnvTokenStore } from './authMiddleware.js'
import { createAgentBus } from './agentBus.js'
import { createAgentsRouter } from './routes/agents.js'
import { createSwarmRunner } from './swarmRunner.js'

const LOCAL_AI_MIN_LOAD = Number(process.env.LOCAL_AI_MIN_LOAD ?? 0.5)
const LOCAL_AI_MAX_LOAD = Number(process.env.LOCAL_AI_MAX_LOAD ?? 1.0)
const LOCAL_AI_MIN_AVAILABLE_MEMORY_MB = Number(process.env.LOCAL_AI_MIN_AVAILABLE_MEMORY_MB ?? 1024)
const LOCAL_AI_MAX_DISK_BUSY_PERCENT = Number(process.env.LOCAL_AI_MAX_DISK_BUSY_PERCENT ?? 30)
const LOCAL_AI_TURN_COOLDOWN_MS = Number(process.env.LOCAL_AI_TURN_COOLDOWN_MS ?? 15000)
const LOCAL_AI_URL = (process.env.LOCAL_AI_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '')
const LOCAL_AI_API_KEY = process.env.LOCAL_AI_API_KEY ?? ''
const AI_FALLBACK_CHAIN = parseFallbackChain(process.env.AI_FALLBACK_CHAIN ?? '')
const AI_FALLBACK_ALLOW_SESSIONS = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.AI_FALLBACK_ALLOW_SESSIONS ?? 'false').toLowerCase()
)

if (!Number.isFinite(LOCAL_AI_MIN_LOAD) || LOCAL_AI_MIN_LOAD < 0) {
  throw new Error('LOCAL_AI_MIN_LOAD must be a non-negative number.')
}
if (!Number.isFinite(LOCAL_AI_MAX_LOAD) || LOCAL_AI_MAX_LOAD < LOCAL_AI_MIN_LOAD) {
  throw new Error('LOCAL_AI_MAX_LOAD must be at least LOCAL_AI_MIN_LOAD.')
}
if (!Number.isFinite(LOCAL_AI_MIN_AVAILABLE_MEMORY_MB) || LOCAL_AI_MIN_AVAILABLE_MEMORY_MB < 0) {
  throw new Error('LOCAL_AI_MIN_AVAILABLE_MEMORY_MB must be a non-negative number.')
}
if (
  !Number.isFinite(LOCAL_AI_MAX_DISK_BUSY_PERCENT) ||
  LOCAL_AI_MAX_DISK_BUSY_PERCENT < 0 ||
  LOCAL_AI_MAX_DISK_BUSY_PERCENT > 100
) {
  throw new Error('LOCAL_AI_MAX_DISK_BUSY_PERCENT must be between 0 and 100.')
}
if (!Number.isFinite(LOCAL_AI_TURN_COOLDOWN_MS) || LOCAL_AI_TURN_COOLDOWN_MS < 0) {
  throw new Error('LOCAL_AI_TURN_COOLDOWN_MS must be a non-negative number.')
}

export function createApp(database, {
  fetchImpl = fetch,
  getResourceMetrics = createResourceMonitor(),
  getCpuLoadLimit = createAdaptiveCpuLimit({
    minLoad: LOCAL_AI_MIN_LOAD,
    maxLoad: LOCAL_AI_MAX_LOAD
  }),
  localAiUrl = LOCAL_AI_URL,
  localAiApiKey = LOCAL_AI_API_KEY,
  models = createModelRegistry({ localAiUrl }),
  modelClient = createModelClient({ fetchImpl, apiKey: localAiApiKey }),
  modelMetrics = createModelMetrics(),
  modelBudget = createModelBudget({
    repository: database,
    profiles: modelQuotaProfiles(models)
  }),
  verifier,
  opencodeRosterCache,
  agyRosterCache,
  taskWorktrees,
  mcpDiscovery,
  fallbackChain = AI_FALLBACK_CHAIN,
  fallbackAllowSessions = AI_FALLBACK_ALLOW_SESSIONS,
  turnCooldownMs = LOCAL_AI_TURN_COOLDOWN_MS,
  authMiddleware = createAuthMiddleware({ tokenStore: createEnvTokenStore(), requireAuth: true }),
  tokenStore
} = {}) {
  const app = express()
  const scheduler = createModelScheduler({
    models,
    getResourceMetrics,
    getCpuLoadLimit,
    fetchImpl,
    probeModel: typeof modelClient.probe === 'function' ? modelClient.probe : async () => ({ ok: true }),
    apiKey: localAiApiKey,
    minAvailableMemoryMb: LOCAL_AI_MIN_AVAILABLE_MEMORY_MB,
    minCpuLoad: LOCAL_AI_MIN_LOAD,
    maxCpuLoad: LOCAL_AI_MAX_LOAD,
    maxDiskBusyPercent: LOCAL_AI_MAX_DISK_BUSY_PERCENT,
    turnCooldownMs,
    getModelMetrics: modelMetrics.snapshot,
    getModelBudget: (model) => modelBudget.check(model.id, model.cli?.model)
  })
  const jobStore = createTaskJobStore({ repository: database })
  const agentBus = createAgentBus({ database, models, modelBudget })
  const swarmRunner = createSwarmRunner({
    database,
    bus: agentBus,
    models,
    modelClient,
    modelBudget,
    scheduler,
    modelMetrics,
    fallbackChain,
    jobStore
  })

  // The local verifier resolves the repository root on first use, mirroring
  // the scan endpoints, so the API works from any cwd inside the repository.
  let resolvedVerifier = null
  const getVerifier = () => {
    if (verifier) return verifier
    if (resolvedVerifier === null) {
      const root = execFileSync('git', safeGitArgs(process.cwd(), ['rev-parse', '--show-toplevel']), {
        cwd: process.cwd(),
        encoding: 'utf8'
      }).trim()
      resolvedVerifier = createLocalVerifier({ rootDir: root })
    }
    return resolvedVerifier
  }

  // Task worktree managers are repository-specific; selector-less calls keep
  // using the injected/default manager for compatibility with existing tests.
  let resolvedTaskWorktrees = null
  const taskWorktreesByRepository = new Map()
  const getTaskWorktrees = (repository, { selectorSupplied = false } = {}) => {
    if (taskWorktrees && !selectorSupplied) return taskWorktrees
    if (repository) {
      if (!taskWorktreesByRepository.has(repository.id)) {
        const injectedRoot = taskWorktrees?.repoRoot
        const worktrees = injectedRoot && injectedRoot === repository.rootPath
          ? taskWorktrees
          : createTaskWorktrees({ repoRoot: repository.rootPath })
        taskWorktreesByRepository.set(repository.id, worktrees)
      }
      return taskWorktreesByRepository.get(repository.id)
    }
    if (resolvedTaskWorktrees === null) {
      const root = execFileSync('git', safeGitArgs(process.cwd(), ['rev-parse', '--show-toplevel']), {
        cwd: process.cwd(),
        encoding: 'utf8'
      }).trim()
      resolvedTaskWorktrees = createTaskWorktrees({ repoRoot: root })
    }
    return resolvedTaskWorktrees
  }

  // MCP discovery runs from the repository root because the CLI scopes its
  // answer to the working directory, so project-configured servers are
  // visible; the root resolves once on first scan, and tests inject a fake
  // discovery instead of the real CLI. This runs the discovery - the route
  // awaits its result - so an injected option is called directly.
  let mcpRoot = null
  const runMcpDiscovery = () => {
    if (mcpDiscovery) return mcpDiscovery()
    if (mcpRoot === null) {
      mcpRoot = execFileSync('git', safeGitArgs(process.cwd(), ['rev-parse', '--show-toplevel']), {
        cwd: process.cwd(),
        encoding: 'utf8'
      }).trim()
    }
    return discoverMcpCatalog({ cwd: mcpRoot })
  }

  const repositoryScope = createRepositoryScope(database)

  app.use(express.json({ limit: '16kb' }))

  // Every mutating request becomes a tool run, and its context propagates
  // through the route handlers (including awaits), so the activity events
  // it writes point at the request that produced them. The context is scoped
  // with run(), not enterWith(), so concurrent requests cannot overwrite one
  // another's run id. The run finishes when the response settles.
  app.use((request, response, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return next()
    const path = request.originalUrl.split('?')[0]
    const run = database.startToolRun({ kind: 'api', label: `${request.method} ${path}` })
    request.toolRunId = run.id
    const finish = () => database.finishToolRun(run.id)
    response.on('finish', finish)
    response.on('close', finish)
    database.runWithToolRun(run, next)
  })

  app.get('/health', (_request, response) => {
    response.json({ status: 'ok', service: 'api', database: 'sqlite' })
  })

  app.use(createSwarmLiveRouter())

  app.use(createCaseTaskLinksRouter({ database, authMiddleware }))

  app.use(createVerifyRouter({ getVerifier }))
  app.use(createTasksRouter({ database, jobStore, getTaskWorktrees }))
  app.use(createProposalsRouter({ database }))
  app.use(createModelsRouter({
    models,
    modelMetrics,
    modelBudget,
    scheduler,
    opencodeRosterCache,
    agyRosterCache
  }))
  app.use(createAiDraftsRouter({
    database,
    jobStore,
    scheduler,
    modelClient,
    modelMetrics,
    modelBudget,
    fallbackChain,
    fallbackAllowSessions,
    agentBus,
    swarmRunner,
    models
  }))
  app.use(createRepositoriesRouter({ database, repositoryScope }))
  app.use(createFilesRouter({ database, repositoryScope }))
  app.use(createFoldersRouter({ database, repositoryScope }))
  app.use(createGitWorktreesRouter({ database }))
  app.use(createToolsRouter({ database }))
  app.use(createEnvironmentsRouter({ database }))
  app.use(createMcpRouter({ database, discoverMcp: runMcpDiscovery }))
  app.use(createAiSessionsRouter({ database }))
  app.use(createPromptTemplatesRouter({ database }))
  app.use(createRunsRouter({ database }))
  app.use(createAgentsRouter({ database, bus: agentBus, swarmRunner }))
  app.use(createSensorsRouter({ database, models, modelBudget }))

  app.use((error, _request, response, _next) => {
    if (error instanceof SyntaxError && 'body' in error) {
      return response.status(400).json({ error: 'Request body contains invalid JSON.' })
    }
    if (error.status === 413) {
      return response.status(413).json({ error: 'Request body is too large.' })
    }
    console.error('API request failed:', error)
    return response.status(500).json({ error: 'Internal server error.' })
  })

  return app
}

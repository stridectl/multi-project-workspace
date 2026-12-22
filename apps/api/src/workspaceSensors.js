// Objective: Detect workspace gaps and improvement opportunities deterministically, without spending model quota.
// Requirements: Sensors read one immutable snapshot and never call a model or a provider; finding keys stay stable across scans so lifecycle state survives; thresholds come from configuration; every detector is independently testable; meta suggestions only appear when the snapshot proves the gap.
// Decisions: The pure detector registry lives in workspaceSensorsCore.js; this adapter builds the snapshot from the database and filesystem and exposes the historical API.
// Relevant Files: apps/api/src/workspaceSensors.js, apps/api/src/workspaceSensorsCore.js, apps/api/src/sensorCycles.js, apps/api/src/db/sensors.js, apps/api/src/routes/sensors.js
// Important Context: User file. Zero-token control plane: findings complement, but never replace, model-generated proposals.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { modelQuotaProfiles } from './modelRegistry.js'
import { resolveLimitsForScope, resolveQuotaProfiles } from './modelBudget.js'
import { providerSnapshots, quotaScopeForModel } from './providerQuota.js'
import {
  NON_TERMINAL_RUN_STATES,
  SENSORS,
  runSensorScan,
  finding,
  resolveSensorConfigFromEnv,
  safePathExists
} from './workspaceSensorsCore.js'

export {
  SENSOR_CATALOG,
  SENSOR_DEFAULTS,
  SENSOR_IDEAS,
  SENSOR_SEVERITIES,
  SENSORS,
  runSensorScan
} from './workspaceSensorsCore.js'

export function resolveSensorConfig({ env = process.env } = {}) {
  return resolveSensorConfigFromEnv(env)
}

export function buildWorkspaceSnapshot({
  database,
  models = [],
  modelBudget,
  now = Date.now(),
  env = process.env,
  pathExists = existsSync,
  thresholds = resolveSensorConfig({ env })
} = {}) {
  if (!database) throw new Error('buildWorkspaceSnapshot requires a database.')

  const tasks = database.listTasks()
  const agentRuns = database.listAgentRuns({ limit: 500 })
  const agentRunUsage = {}
  for (const run of agentRuns) {
    if (NON_TERMINAL_RUN_STATES.has(run.state)) {
      agentRunUsage[run.id] = database.getAgentRunUsage(run.id)
    }
  }

  const configuredProfiles = resolveQuotaProfiles({
    env,
    profiles: modelQuotaProfiles(Array.isArray(models) ? models : [])
  })
  const modelEntries = (Array.isArray(models) ? models : []).map((model) => {
    const scope = quotaScopeForModel(model)
    const scopedLimits = resolveLimitsForScope(configuredProfiles, model.id, scope)
    let budget
    try {
      budget = typeof modelBudget?.snapshot === 'function'
        ? modelBudget.snapshot(model.id, scope)
        : undefined
    } catch (error) {
      budget = undefined
    }
    return {
      id: model.id,
      label: model.label,
      provider: model.provider,
      billingCategory: model.billingCategory,
      ...(scope ? { scope } : {}),
      configured: Boolean(scopedLimits?.length || configuredProfiles.has(model.id)),
      budget
    }
  })

  const repositories = database.listRepositories().map((repository) => ({
    ...repository,
    rootExists: safePathExists(pathExists, repository.rootPath)
  }))
  const repositoryRoots = new Map(
    repositories.map((repository) => [repository.id, repository.rootPath])
  )
  const folders = database.listFolders().map((folder) => {
    const root = repositoryRoots.get(folder.repositoryId)
    const absolutePath = root ? join(root, folder.path) : folder.path
    return {
      ...folder,
      pathExists: safePathExists(pathExists, absolutePath)
    }
  })
  const gitWorktrees = database.listGitWorktrees().map((worktree) => ({
    ...worktree,
    pathExists: safePathExists(pathExists, worktree.worktreePath)
  }))

  return {
    now,
    generatedAt: new Date(now).toISOString(),
    thresholds,
    tasks,
    agentRuns,
    agentRunUsage,
    findings: database.listSensorFindings({ limit: 500 }),
    models: modelEntries,
    providers: providerSnapshots({
      models: Array.isArray(models) ? models : [],
      modelBudget
    }),
    tools: database.listTools(),
    environments: database.listEnvironments(),
    repositories,
    gitWorktrees,
    userFiles: database.listUserFiles(),
    folders,
    agentScripts: database.listAgentScripts({ limit: 500 }),
    mcpServers: database.listMcpServers()
  }
}

// Candidate detectors the meta-sensor can propose. These are intentionally not
// implemented as detectors yet: each idea describes a coverage gap that the
// current snapshot proves is worth closing, so the suggestion queue is
// evidence-based instead of a generic wish list.

export function scanWorkspaceSensors({
  database,
  models = [],
  modelBudget,
  now = Date.now(),
  env = process.env,
  pathExists = existsSync,
  sensors = SENSORS
} = {}) {
  const thresholds = resolveSensorConfig({ env })
  const snapshot = buildWorkspaceSnapshot({
    database,
    models,
    modelBudget,
    now,
    env,
    pathExists,
    thresholds
  })
  return { ...runSensorScan({ snapshot, sensors }), snapshot }
}

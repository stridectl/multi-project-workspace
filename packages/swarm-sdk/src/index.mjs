/**
 * @swarm/sdk — Canonical Node facade over existing swarm modules.
 * Zero duplicated business logic: re-exports the live state, scheduler, workflow,
 * and mutation-guard modules behind the uniform { ok, schema, data, error } contract.
 */
export { resolveEnv, ok, err } from './env.mjs'
export { buildOpenApiSpec } from './openapi.mjs'
export { createSwarmServer, summarizeSnapshot, snapshotDigest, diffSnapshots } from './server.mjs'
export { createEventStream, parseLastEventId, formatFrame, EVENT_NAME_RE } from './events.mjs'
export { collectQuotaHeadroom, collectQuotaBurnRate, collectPoolCooldowns, parseBurnRateParams, resolveQuotaPaths, QUOTA_LIMITS } from './quotaHeadroom.mjs'
export { statePaths, resolveStateRoot } from '../../../scripts/swarm-state-paths.mjs'
export { projectSchedule, caseToWorkItem, taskToWorkItem } from '../../../scripts/swarm-schedule.mjs'
export { listWorkflows, loadWorkflow, validateWorkflow, buildWorkflowPlan, runWorkflow, BUILTIN_WORKFLOWS } from '../../../scripts/swarm-workflow.mjs'
export { classifyMutationRisk, protectedWriteFile, undoLastEdit } from '../../../apps/api/src/toolchain/dispatch/mutation-guard.js'

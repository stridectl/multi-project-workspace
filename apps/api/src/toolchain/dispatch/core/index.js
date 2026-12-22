/**
 * Pure swarm-core barrel (MPW-SWARM-CORE-PURE-001).
 *
 * Re-exports only zero-I/O dispatch primitives: idempotency algebra, case/task
 * lifecycle constants and canonical hashing, CAS state predicates, planner
 * execution-request normalization, and the work-item contracts.
 *
 * Deliberately excluded (host-shaped): assertCurrentLease (fs + clock ports),
 * createCaseOrTask/nowIso (wall clock), and every SQLite/CLI adapter.
 */
export { deriveIdempotencyKey, evaluateInFlight } from '../idempotency.js'
export { createAdaptiveCpuLimit } from '../../../adaptiveCpuLimit.js'
export { normalizeIntent, resolveScript, scoreScriptIntent, validateScriptInput } from '../../../agentScripts.js'
export { CLI_COMMAND_SPECS, CLI_VERIFIED_AT } from '../cli-command-specs.js'
export { buildCliCommand } from '../cli-command-core.js'
export { isCliBinaryAvailableCore, resolveCliBinaryCore } from '../cli-binary-core.js'
export { assertSwarmAgentAuthorization, createSwarmModelAuthorization } from '../../../swarmAuthorization.js'
export {
  AGY_POOL_DEFAULT_MODELS,
  AGY_QUOTA_POOLS,
  EXTERNAL_MODEL_DEFINITIONS,
  GEMINI_API_FREE_TIER_MODELS,
  LOCAL_MODEL_DEFINITIONS,
  OPENCODE_PROVIDERS,
  SERVERLESS_MODEL_DEFINITION
} from '../model-definitions-core.js'
export { estimateGeminiPaidCostMicros, resolveQuotaProfiles, snapshotEnv } from '../../../modelBudget.js'
export {
  BILLING_RANK,
  billingRank,
  compareRosterCandidates,
  modelProviderKey,
  quotaScopeForModel
} from '../../../providerQuota.js'
export {
  buildWorkerHandoffPrefix,
  computeCacheFingerprint,
  detectCacheDrift,
  formatCompactHandoffPrefix,
  getLatestSessionHandoff
} from '../../../sessionCache.js'
export {
  CAPABILITY_MANIFEST_OWNER,
  CAPABILITY_MANIFEST_SCHEMA,
  buildCapabilityManifest
} from '../capability-manifest.js'
export {
  COST_TIER_BONUS,
  PRIORITY_WEIGHTS,
  pinnedQuotaPoolOf,
  rankTasks,
  scoreTask,
  selectParallelBatch
} from '../task-prioritizer.js'
export { classifyOutcome } from '../outcome-classifier.js'
export {
  DEFAULT_COMPACT_THRESHOLDS,
  applyCompactPrefix,
  compactTurns,
  contextBudget,
  isCanonicalEnvelope,
  parseJsonl,
  verifyCompactionIntegrity
} from '../session-compaction-core.js'
export {
  DEFAULT_FIVE_HOUR_CAPS,
  WINDOW_DURATION_MS,
  evaluateFiveHourCap,
  evaluatePoolPacing,
  rankPoolsByPacing
} from '../burn-rate-pacer.js'
export { createModelMetrics } from '../../../modelMetrics.js'
export {
  AGENT_AGENT_STATES,
  AGENT_MESSAGE_KINDS,
  AGENT_MESSAGE_STATES,
  AGENT_ROLES,
  AGENT_RUN_STATES,
  AGENT_TASK_OP_KINDS,
  allowedAgentEdge,
  canonicalJson,
  isTerminalRunState,
  isValidAgentName,
  redactSecrets,
  validateAgentSpec,
  validateEnvelope,
  validateRunInput
} from '../../../agentProtocol.js'
export {
  describeFallback,
  fallbackAllowed,
  fallbackCandidates,
  isFallbackEligible,
  parseFallbackChain
} from '../../../modelFallback.js'
export { compositeKeyFor, normalizeCompositeKey, sessionIdOfCompositeKey } from '../composite-key.js'
export {
  DEFAULT_IMPROVE_THRESHOLDS,
  FAILURE_CLASS_REMEDIATION,
  PROGRESSIVE_LOOP_SCHEMA,
  evaluateProgressiveLoop
} from '../progressive-loop.js'
export {
  LEVEL_ORDER,
  PC_ORDER,
  VALID_LEVELS,
  VALID_PERMISSION_CLASSES,
  VALID_PROVENANCE,
  VALID_SOURCES,
  evaluate,
  isValidLevel,
  isValidPermissionClass,
  isValidProvenance,
  isValidSource,
  normalizeReference
} from '../authority-policy-core.js'
export {
  buildQueueDescriptor,
  eligibleBoardTask,
  normalizePriority,
  validateProjectSlug
} from '../board-queue-core.js'
export {
  ACTION_CLASSES,
  AUTHORITY_SCHEMA,
  evaluateAuthorizationDecision,
  filterActiveSupervisorSessions
} from '../auth-authority-core.js'
export {
  DISCOVERY_STATES,
  DISCOVERY_ORIGINS,
  PERMISSION_CLASSES,
  VERIFICATION_VERDICTS,
  VERIFIER_KINDS,
  NON_AUTHORITY_STAMP,
  canonicalContentHash
} from '../case-task-lifecycle.js'
export {
  LEASE_SCHEMA,
  RESTING_STATES,
  ACTIVE_STATES,
  TERMINAL_STATES,
  isResting,
  isActive,
  isTerminal,
  isReconcilable
} from '../cas-state.js'
export { normalizeExecutionRequest as normalizePlannerExecutionRequest } from '../execution-request-adapter.js'
export {
  READINESS_SCHEMA,
  canBootstrapProviderHealth,
  classifyReadinessDeferral,
  evaluateSwarmReadiness,
  normalizeModelIdentity,
  parseAgyUsage
} from '../readiness-core.js'
export {
  LATENCY_TARGET_MS,
  PERFORMANCE_COMPONENT_WEIGHTS,
  PERFORMANCE_PRIOR_SAMPLES,
  PERFORMANCE_PRIOR_SCORE,
  PERFORMANCE_WINDOW_WEIGHTS,
  RESERVE_DURATION_MS,
  ROUND_DURATION_MS,
  SEGMENT_COUNT,
  SEGMENT_DURATION_MS,
  buildSegmentSchedule,
  scorePoolPerformance
} from '../segment-scheduler-core.js'
export {
  CONTRACTS,
  WORK_KINDS,
  WORK_STORES,
  normalizeWorkReference,
  normalizeDiscoveryEvidence,
  normalizePlanEnvelope,
  normalizeExecutionRequest,
  normalizeExecutionResult,
  normalizeReviewVerdict,
  contractFingerprint
} from '../work-contracts.js'

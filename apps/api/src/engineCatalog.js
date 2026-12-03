/**
 * Canonical inventory of workspace engines and their authority boundaries.
 * This is metadata only: importing it performs no discovery, I/O, provider calls,
 * queue operations, or state mutation.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ENGINE_CATALOG_VERSION = 'workspace-engine-catalog/v1'
export const ENGINE_MODES = Object.freeze([
  'read_only', 'planning', 'governed_mutation', 'execution', 'observation', 'mixed'
])

const freezeDeep = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) freezeDeep(child)
  return Object.freeze(value)
}

const engines = [
  {
    id: 'git-safety', name: 'Repository-Scoped Git Safety Adapter', layer: 'foundation',
    mode: 'read_only', authority: 'none', readOnlyByDefault: true, requiresAuthorization: false,
    owns: ['apps/api/src/gitSafe.js'],
    entrypoints: [],
    stateStores: ['none; per-invocation Git argv only'],
    boundary: 'Scopes safe.directory to the exact discovered repository/worktree for one Git process. Never writes global/system Git config or trusts wildcard paths.',
    dependsOn: []
  },
  {
    id: 'environment-discovery', name: 'Environment and Toolchain Discovery', layer: 'discovery',
    mode: 'read_only', authority: 'none', readOnlyByDefault: true, requiresAuthorization: false,
    owns: ['apps/api/src/toolchain/index.js', 'apps/api/src/toolchain/discovery/ai-cli-discovery.js', 'apps/api/src/toolchain/discovery/node-discovery.js', 'apps/api/src/toolchain/discovery/python-discovery.js', 'apps/api/src/toolchain/discovery/package-manager-discovery.js', 'apps/api/src/toolchain/discovery/shell-discovery.js', 'apps/api/src/toolchain/discovery/operating-system.js', 'apps/api/src/toolchain/discovery/utility-discovery.js'],
    entrypoints: ['scripts/toolchain-scan.mjs', 'scripts/toolchain-doctor.mjs'],
    stateStores: ['live host environment; read-only inventory output'],
    boundary: 'Inventory and diagnostics only. Configuration changes belong to the separately gated toolchain configuration engine.',
    dependsOn: []
  },
  {
    id: 'toolchain-configuration', name: 'Toolchain Planning and Configuration', layer: 'configuration',
    mode: 'governed_mutation', authority: 'operator', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/configuration/env-config-loader.js', 'apps/api/src/toolchain/configuration/configure-apply.js', 'apps/api/src/toolchain/configuration/shell-config-generator.js', 'apps/api/src/toolchain/update-planner.js'],
    entrypoints: ['scripts/toolchain-plan.mjs', 'scripts/toolchain-configure.mjs', 'scripts/toolchain-update.mjs'],
    stateStores: ['project environment files; explicit target configuration'],
    boundary: 'Plan is read-only. Apply/update requires explicit operator authorization, backup, path/symlink checks, and sequential execution.',
    dependsOn: ['environment-discovery', 'governance']
  },
  {
    id: 'work-discovery', name: 'Work Discovery and Candidate Reconciliation', layer: 'discovery',
    mode: 'mixed', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['scripts/swarm-discover.mjs', 'apps/api/src/toolchain/dispatch/discover-reconcile.js', 'apps/api/src/toolchain/dispatch/split-brain-scanner.js', 'apps/api/src/toolchain/dispatch/redundancy-scan.js'],
    entrypoints: ['scripts/swarm-discover.mjs', 'scripts/swarm-scan-workflows.mjs', 'scripts/swarm-preflight.mjs'],
    stateStores: ['repository and CI evidence; candidate snapshots; dispatch registry only after explicit registration'],
    boundary: 'Discovery produces evidence-backed candidates. It does not grant execution authority; registration is a separate Parent-reviewed operation.',
    dependsOn: ['environment-discovery', 'case-task-intelligence', 'git-safety']
  },
  {
    id: 'case-task-intelligence', name: 'Case and Task Intelligence', layer: 'work-intelligence',
    mode: 'planning', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/case-task-lifecycle.js', 'apps/api/src/toolchain/dispatch/task-prioritizer.js', 'apps/api/src/toolchain/dispatch/registry-lattice.js', 'apps/api/src/db/cases.js', 'apps/api/src/db/caseTaskLinks.js', 'apps/api/src/db/tasks.js'],
    entrypoints: ['scripts/case-registry.mjs', 'scripts/task-bootstrap-register-current.mjs', 'scripts/swarm-schedule.mjs'],
    stateStores: ['apps/api/data/workspace.sqlite: cases and tasks'],
    boundary: 'Case/task classification and planning are distinct from dispatchable work-item scheduling. Database registration uses the governed store APIs.',
    dependsOn: ['governance']
  },
  {
    id: 'governance', name: 'Authority, Mutation Safety and Capability Governance', layer: 'governance',
    mode: 'governed_mutation', authority: 'operator', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/auth-authority.js', 'apps/api/src/toolchain/dispatch/mutation-guard.js', 'apps/api/src/toolchain/dispatch/capability-manifest.js'],
    entrypoints: ['scripts/swarm-capabilities.mjs'],
    stateStores: ['identity/authority-state.json; protected mutation snapshots and audit records'],
    boundary: 'Fail closed on missing or corrupt authority. Authorization is deterministic and separate from agent role labels or model output.',
    dependsOn: []
  },
  {
    id: 'registries-and-leases', name: 'Registries, Idempotency and Resource Leases', layer: 'state',
    mode: 'governed_mutation', authority: 'delegated', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/case-registry.js', 'apps/api/src/toolchain/dispatch/job-registry.js', 'apps/api/src/toolchain/dispatch/work-item-registry.js', 'apps/api/src/toolchain/dispatch/lease-store.js', 'apps/api/src/toolchain/dispatch/cas-state.js', 'apps/api/src/toolchain/dispatch/idempotency.js', 'apps/api/src/toolchain/dispatch/lifecycle-audit.js'],
    entrypoints: ['scripts/swarm-lease.mjs', 'scripts/swarm-orchestrator-lock.mjs', 'scripts/swarm-lifecycle.mjs'],
    stateStores: ['dispatch case SQLite registry; job/work-item JSON registries; lease and CAS state under SWARM_STATE_DIR'],
    boundary: 'These stores are intentionally distinct from workspace.sqlite and from one another. Use CAS, leases, idempotency, and owner checks; never mirror records implicitly.',
    dependsOn: ['governance', 'case-task-intelligence']
  },
  {
    id: 'project-writer-leases', name: 'Project-Scoped Writer Lease and Mutation Guard', layer: 'governance',
    mode: 'governed_mutation', authority: 'delegated', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/projectWriterLease.js', 'apps/api/src/db/projectWriterLeases.js'],
    entrypoints: ['scripts/project-writer-lease.mjs'],
    stateStores: ['workspace.sqlite: project_writer_leases, fencing state, and append-only lease events'],
    boundary: 'Project writer leases fence task/file mutations to registered repositories, worktrees, paths, and operations. This is separate from dispatch/session leases and must not be merged with them.',
    dependsOn: ['governance', 'registries-and-leases', 'git-safety']
  },
  {
    id: 'legacy-permission-reference', name: 'Legacy A0/A1/A2 Permission Reference Evaluator', layer: 'governance-compatibility',
    mode: 'read_only', authority: 'reference-only', readOnlyByDefault: true, requiresAuthorization: false,
    owns: ['apps/api/src/authorityPolicy.js'],
    entrypoints: [],
    stateStores: ['normalized authorization-reference objects supplied by callers'],
    boundary: 'Compatibility-only pure evaluator with no production source consumers found during audit. Do not treat it as a credential issuer or substitute for auth-authority; retirement requires an explicit compatibility decision.',
    dependsOn: []
  },
  {
    id: 'model-provider', name: 'Model and Provider Registry', layer: 'capacity',
    mode: 'mixed', authority: 'operator', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/modelRegistry.js', 'apps/api/src/modelClient.js', 'apps/api/src/modelBudget.js', 'apps/api/src/modelFallback.js', 'apps/api/src/modelScheduler.js', 'apps/api/src/modelMetrics.js', 'apps/api/src/providerQuota.js', 'apps/api/src/swarmAuthorization.js'],
    entrypoints: ['scripts/ai-doctor.mjs', 'scripts/ai-quota.mjs', 'scripts/rotate-model.mjs', 'scripts/local-llama-cli.mjs'],
    stateStores: ['workspace SQLite quota and usage tables; configured provider/model catalogues'],
    boundary: 'Offline inspection is read-only. Live probes, provider calls, quota changes, and model selection with external effects require explicit authorization.',
    dependsOn: ['governance']
  },
  {
    id: 'quota-pacing', name: 'Quota Pool Pacing and Admission', layer: 'scheduling',
    mode: 'mixed', authority: 'scheduler', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/burn-rate-pacer.js', 'apps/api/src/toolchain/dispatch/overnight-supervisor.js', 'scripts/swarm-quota-ring.mjs', 'scripts/swarm-ring-state.mjs', 'scripts/swarm-doctor-quota.mjs'],
    entrypoints: ['scripts/swarm-quota-ring.mjs', 'scripts/swarm-doctor-quota.mjs', 'scripts/swarm-window-policy.mjs'],
    stateStores: ['pool-calls-5h.jsonl; quota-ledger.lock.json; ring-state ledger'],
    boundary: 'Quota observations and admission are not equivalent to provider availability. Ledger writes require current lease/generation or explicit unleased-operator mode.',
    dependsOn: ['model-provider', 'registries-and-leases', 'governance']
  },
  {
    id: 'segment-scheduler', name: '24-Hour Segment Scheduling and Shadow Measurement', layer: 'scheduling',
    mode: 'observation', authority: 'scheduler', readOnlyByDefault: true, requiresAuthorization: false,
    owns: ['scripts/swarm-segment-scheduler.mjs', 'scripts/swarm-segment-telemetry.mjs', 'scripts/swarm-segment-shadow-observer.mjs'],
    entrypoints: ['scripts/swarm-segment-scheduler.mjs', 'scripts/swarm-segment-shadow-observer.mjs'],
    stateStores: ['read-only relay reports and leased pool-call ledger; append-only shadow JSONL'],
    boundary: 'Planner and shadow observer only. No live dispatch, queue, quota, provider, or registry mutations.',
    dependsOn: ['quota-pacing', 'work-discovery']
  },
  {
    id: 'agent-orchestration', name: 'Parent, Worker and Reviewer Agent Orchestration', layer: 'orchestration',
    mode: 'execution', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/swarmRunner.js', 'apps/api/src/agentBus.js', 'apps/api/src/agentProtocol.js', 'apps/api/src/agentScripts.js'],
    entrypoints: ['scripts/ai-swarm.mjs', 'scripts/swarm-ask.mjs', 'scripts/swarm-tui.mjs', 'scripts/swarm-entry.sh', 'scripts/swarm-cli.sh'],
    stateStores: ['workspace.sqlite: tasks, agent_runs, agent_agents; authenticated agent bus'],
    boundary: 'Parent owns assignment and authority. Worker/sibling performs assigned work. Reviewer is independent. Agent role names do not themselves confer permissions.',
    dependsOn: ['case-task-intelligence', 'model-provider', 'governance', 'registries-and-leases']
  },
  {
    id: 'dispatch-execution', name: 'Session Pool Dispatch and Bounded Execution', layer: 'execution',
    mode: 'execution', authority: 'delegated', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/session-pool-dispatcher.js', 'apps/api/src/toolchain/dispatch/dispatch-executor.js', 'apps/api/src/toolchain/dispatch/job-queue.js', 'apps/api/src/toolchain/dispatch/resource-gate.js', 'apps/api/src/toolchain/dispatch/execution-request-adapter.js', 'apps/api/src/toolchain/dispatch/direct-tool-loop.js', 'apps/api/src/toolchain/dispatch/progressive-loop.js', 'apps/api/src/toolchain/dispatch/cli-commands.js', 'apps/api/src/toolchain/dispatch/headless-cli-adapters.js'],
    entrypoints: ['scripts/swarm-run.mjs', 'scripts/swarm-queue-run.mjs', 'scripts/swarm-readiness.mjs', 'scripts/swarm-session-exec.mjs', 'scripts/swarm-direct.mjs'],
    stateStores: ['dispatch queue; session pool registry; leases; bounded job results'],
    boundary: 'Dry-run/planning is the default. Execute requires an authorized entrypoint, eligible lease, resource admission, idempotency, and a bound plan.',
    dependsOn: ['governance', 'registries-and-leases', 'quota-pacing', 'planning-review']
  },
  {
    id: 'relay-supervision', name: 'Sibling Relay and Long-Run Supervision', layer: 'orchestration',
    mode: 'execution', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/adaptive-timeout.js', 'apps/api/src/toolchain/dispatch/process-tree.js', 'apps/api/src/toolchain/dispatch/provider-availability.js', 'apps/api/src/toolchain/dispatch/remote-idle-countdown.js'],
    entrypoints: ['scripts/swarm-relay.mjs', 'scripts/swarm-overnight.mjs', 'scripts/swarm-workflow.mjs'],
    stateStores: ['relay reports; ring-state ledger; quota ledger; STOP_SWARM sentinel; orchestrator lock'],
    boundary: 'Relay and queue-run remain different execution strategies. Overnight supervises bounded work; it is not a separate task registry or segment executor.',
    dependsOn: ['dispatch-execution', 'quota-pacing', 'governance', 'registries-and-leases', 'git-safety']
  },
  {
    id: 'planning-review', name: 'Plan Binding, Case Sandbox and Independent Review', layer: 'planning',
    mode: 'mixed', authority: 'reviewer', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/plan-binding.js', 'apps/api/src/toolchain/dispatch/case-sandbox.js', 'apps/api/src/toolchain/dispatch/parent-offload-gateway.js', 'apps/api/src/toolchain/dispatch/work-contracts.js'],
    entrypoints: ['scripts/task-plan-sandbox.mjs', 'scripts/swarm-session-plan.mjs', 'scripts/swarm-case-solve.mjs'],
    stateStores: ['plan artifacts bound to task/work-item revision and repository HEAD; isolated case findings'],
    boundary: 'Planner proposes; Parent authorizes; Reviewer independently evaluates. A plan must match the current work-item revision and HEAD before build.',
    dependsOn: ['case-task-intelligence', 'governance', 'registries-and-leases']
  },
  {
    id: 'verification-delivery', name: 'Verification, Replanning and Publication Gates', layer: 'delivery',
    mode: 'governed_mutation', authority: 'reviewer', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/delivery-pipeline.js', 'apps/api/src/toolchain/dispatch/findings-normalize.js', 'apps/api/src/toolchain/dispatch/outcome-classifier.js'],
    entrypoints: ['scripts/swarm-publish-gate.mjs', 'scripts/swarm-review.mjs'],
    stateStores: ['append-only lifecycle transitions; review findings; publish gate artifacts'],
    boundary: 'Verification is independent from build. Publish remains stopped unless separately authorized and all required gates pass.',
    dependsOn: ['planning-review', 'governance', 'registries-and-leases', 'git-safety']
  },
  {
    id: 'observability-reconciliation', name: 'Health, Telemetry and Cross-Store Reconciliation', layer: 'observability',
    mode: 'mixed', authority: 'delegated', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/host-telemetry.js', 'apps/api/src/toolchain/dispatch/health-rollup.js', 'apps/api/src/toolchain/dispatch/session-health.js', 'apps/api/src/toolchain/dispatch/translation-registry.js', 'apps/api/src/toolchain/dispatch/registry-reconciliation.js', 'apps/api/src/toolchain/dispatch/case-promotion-evidence.js', 'apps/api/src/workspaceScan.js', 'apps/api/src/workspaceSensors.js'],
    entrypoints: ['scripts/swarm-health.mjs', 'scripts/swarm-measure.mjs', 'scripts/tracking-reconcile.mjs', 'scripts/registry-reconciliation-preview.mjs', 'scripts/case-promotion-evidence-reconcile.mjs', 'scripts/swarm-notify.mjs'],
    stateStores: ['relay reports; lifecycle JSONL; tracking database; session observations'],
    boundary: 'Read-only by default. Any reconciliation, case/report persistence, or notification side effect must use its explicit protected/apply path. Reports distinguish observed, inferred, missing, stale, and conflicting data.',
    dependsOn: ['registries-and-leases', 'dispatch-execution', 'agent-orchestration', 'git-safety']
  },
  {
    id: 'workspace-portability', name: 'Swarm Bootstrap, Backup and Portability', layer: 'operations',
    mode: 'governed_mutation', authority: 'operator', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['scripts/swarm-bootstrap.mjs', 'scripts/swarm-portable-pack.mjs', 'scripts/swarm-relocate.mjs', 'scripts/swarm-backup.mjs', 'scripts/swarm-entry-drift.mjs'],
    entrypoints: ['scripts/swarm-bootstrap.mjs', 'scripts/swarm-portable-pack.mjs', 'scripts/swarm-relocate.mjs', 'scripts/swarm-backup.mjs', 'scripts/swarm-entry-drift.mjs'],
    stateStores: ['SWARM_STATE_DIR directory tree; verified portable manifests; backup snapshots'],
    boundary: 'Bootstrap/pack/relocate/backup operations are preview-first and require explicit apply where they mutate files or state. Never package secrets.',
    dependsOn: ['governance', 'registries-and-leases', 'git-safety']
  },
  {
    id: 'workspace-federation', name: 'Workspace Federation and Verification', layer: 'workspace',
    mode: 'mixed', authority: 'operator', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['scripts/workspace-federation.mjs', 'scripts/workspace-subtree.mjs', 'scripts/workspace-verify.mjs', 'scripts/workspace-schema.mjs'],
    entrypoints: ['scripts/workspace-federation.mjs', 'scripts/workspace-subtree.mjs', 'scripts/workspace-verify.mjs', 'scripts/workspace-schema.mjs'],
    stateStores: ['federation manifests; repository metadata; verification reports'],
    boundary: 'Federation inventory and verification are read-only. Subtree synchronization or repository mutation requires an explicit operator-approved plan.',
    dependsOn: ['governance', 'observability-reconciliation', 'git-safety']
  },
  {
    id: 'context-continuity', name: 'Session, Context and Knowledge Continuity', layer: 'continuity',
    mode: 'mixed', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true,
    owns: ['apps/api/src/toolchain/dispatch/session-handoff.js', 'apps/api/src/toolchain/dispatch/session-compactor.js', 'apps/api/src/toolchain/dispatch/cir-registry.js'],
    entrypoints: ['scripts/swarm-context.mjs', 'scripts/swarm-context-pack.mjs', 'scripts/swarm-handoff.mjs', 'scripts/swarm-compact.mjs', 'scripts/swarm-brief.mjs', 'scripts/swarm-session.mjs', 'scripts/swarm-lesson-sync.mjs', 'scripts/swarm-improve.mjs'],
    stateStores: ['session handoffs; context capsules; translation and lesson registries'],
    boundary: 'Context collection is read-only; compaction and durable lesson/handoff writes require their existing protected/atomic store contracts.',
    dependsOn: ['governance', 'registries-and-leases', 'agent-orchestration', 'git-safety']
  }
]

export const ENGINE_CATALOG = freezeDeep(engines)

export function getEngineCatalog({ layer = null, mode = null } = {}) {
  return ENGINE_CATALOG.filter((engine) => (!layer || engine.layer === layer) && (!mode || engine.mode === mode))
}

export function getEngine(engineId) {
  return ENGINE_CATALOG.find((engine) => engine.id === engineId) ?? null
}

/** Validate catalogue identity, dependency graph, and source/entrypoint ownership. */
export function validateEngineCatalog({ rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url))) , catalog = ENGINE_CATALOG, checkFiles = true } = {}) {
  const issues = []
  const ids = new Set()
  const ownedPaths = new Map()
  const entrypointOwners = new Map()
  for (const engine of catalog) {
    if (!engine || typeof engine.id !== 'string' || !/^[a-z][a-z0-9-]+$/.test(engine.id)) {
      issues.push({ code: 'invalid_engine_id', engineId: engine?.id ?? null })
      continue
    }
    if (ids.has(engine.id)) issues.push({ code: 'duplicate_engine_id', engineId: engine.id })
    ids.add(engine.id)
    if (!ENGINE_MODES.includes(engine.mode)) issues.push({ code: 'invalid_engine_mode', engineId: engine.id, mode: engine.mode })
    if (!engine.authority || typeof engine.readOnlyByDefault !== 'boolean' || typeof engine.requiresAuthorization !== 'boolean') {
      issues.push({ code: 'missing_authority_contract', engineId: engine.id })
    }
    if (!Array.isArray(engine.owns) || !engine.owns.length) issues.push({ code: 'missing_owned_modules', engineId: engine.id })
    for (const relativePath of [...(engine.owns || []), ...(engine.entrypoints || [])]) {
      if (typeof relativePath !== 'string' || relativePath.startsWith('/') || relativePath.split('/').includes('..')) {
        issues.push({ code: 'unsafe_catalog_path', engineId: engine.id, path: relativePath })
        continue
      }
      if (checkFiles && !existsSync(resolve(rootDir, relativePath))) issues.push({ code: 'catalog_path_missing', engineId: engine.id, path: relativePath })
    }
    for (const relativePath of engine.entrypoints || []) {
      const owner = entrypointOwners.get(relativePath)
      if (owner) issues.push({ code: 'multiple_entrypoint_owners', path: relativePath, owners: [owner, engine.id] })
      else entrypointOwners.set(relativePath, engine.id)
    }
    for (const relativePath of engine.owns || []) {
      const owner = ownedPaths.get(relativePath)
      if (owner) issues.push({ code: 'multiple_module_owners', path: relativePath, owners: [owner, engine.id] })
      else ownedPaths.set(relativePath, engine.id)
    }
    if (['execution', 'governed_mutation', 'mixed'].includes(engine.mode) && !engine.requiresAuthorization) issues.push({ code: 'mutating_or_execution_engine_without_authorization', engineId: engine.id })
    if (engine.mode === 'read_only' && engine.readOnlyByDefault !== true) issues.push({ code: 'read_only_engine_not_default_read_only', engineId: engine.id })
  }
  for (const engine of catalog) {
    for (const dependency of engine.dependsOn || []) {
      if (!ids.has(dependency)) issues.push({ code: 'unknown_engine_dependency', engineId: engine.id, dependency })
      if (dependency === engine.id) issues.push({ code: 'self_dependency', engineId: engine.id })
    }
  }
  const byId = new Map(catalog.map((engine) => [engine.id, engine]))
  const visiting = new Set()
  const visited = new Set()
  const visit = (id, trail = []) => {
    if (visiting.has(id)) {
      issues.push({ code: 'dependency_cycle', cycle: [...trail, id] })
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of byId.get(id)?.dependsOn || []) if (byId.has(dependency)) visit(dependency, [...trail, id])
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)
  return { ok: issues.length === 0, version: ENGINE_CATALOG_VERSION, engineCount: catalog.length, ownedModuleCount: ownedPaths.size, issues }
}

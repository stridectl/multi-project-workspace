# ENGINE-CONSOLIDATION-001 — Canonical Engine Architecture

**Status:** Initial consolidation baseline implemented; behavioral integration remains staged.  
**Scope:** Existing multi-project-workspace engines, their source ownership, entrypoints, state stores, and authority boundaries.

**Audited inventory:** 21 canonical engines, 91 uniquely owned source modules, and a single-owner entrypoint map. `npm run engine:audit` validates all paths and dependency edges.

## Decision

Consolidate by **canonical responsibility and explicit contracts**, not by deleting specialized runners or combining unlike persistence layers. The workspace contains several valid execution strategies; they are adapters over shared primitives, not duplicate implementations to flatten into one process.

The machine-readable source of truth is `apps/api/src/engineCatalog.js`. Run `npm run engine:audit` (or `node scripts/engine-audit.mjs`) for a read-only inventory and validation. `node scripts/engine-audit.mjs --json` emits the full catalogue.

## Canonical engines

| Engine | Responsibility | Primary owner |
|---|---|---|
| Git safety | Exact-repository Git subprocess scoping for user-owned checkouts | `gitSafe.js` |
| Environment discovery | OS, shells, Node/Python, package managers, AI CLIs | `toolchain/index.js` and discovery modules |
| Toolchain configuration | Plan and explicitly apply environment changes | `configure-apply.js`, toolchain plan/configure/update CLIs |
| Work discovery | Find signals, normalize candidates, detect duplicates/hazards | `swarm-discover.mjs`, `discover-reconcile.js` |
| Case/task intelligence | Classify case vs task, priority, lifecycle | `case-task-lifecycle.js`, task prioritizer, application DB stores |
| Governance | Operator identity, delegation, capability and mutation guards | `auth-authority.js`, `mutation-guard.js` |
| Registries and leases | CAS, idempotency, case/job/work-item records and dispatch leases | case/job/work-item registries and dispatch lease store |
| Project writer leases | Project-scoped, worktree-bound file/task mutation leases | projectWriterLeases store and projectWriterLease guard |
| Model/provider | Model catalogue, client, budgets, fallbacks, provider quota and model allowlists | model registry/client/budget/fallback, providerQuota, swarmAuthorization |
| Quota pacing | Pool-level pacing, call admission, quota ring and supervisor ledger | burn-rate pacer, overnight supervisor, quota ring |
| Segment scheduler | 24-hour/4-segment planning and shadow measurement | segment scheduler, telemetry adapter, observer |
| Agent orchestration | Parent/worker/reviewer agent-run protocol | swarmRunner, agentBus, agentProtocol |
| Dispatch execution | Session-pool planning and bounded queue execution | session-pool-dispatcher, dispatch-executor, job-queue |
| Relay supervision | Sibling relay, round-robin promotion, overnight supervision | swarm-relay and swarm-overnight wrappers |
| Planning/review | Plan binding, sandboxed alternatives, independent review | plan-binding, case-sandbox, parent-offload gateway |
| Verification/delivery | Replan/rebuild transitions, findings, publish gate | delivery-pipeline and findings/outcome adapters |
| Observability/reconciliation | Health, telemetry, state reconciliation, tracking | health-rollup, host telemetry, tracking-reconcile |
| Context continuity | Handoffs, compaction, translation and knowledge continuity | session-handoff, session-compactor, CIR registry |
| Workspace portability | Bootstrap, backup, portable packaging and relocation | swarm-bootstrap, portable-pack, backup, relocate |
| Workspace federation | Repository federation, subtree contracts and verification | workspace-federation, workspace-subtree, workspace-verify |

## Runners are deliberately distinct

- `scripts/ai-swarm.mjs`: agent-run orchestration (Parent assigns; workers and reviewer exchange authenticated messages).
- `scripts/swarm-run.mjs`: gated session-pool dispatch pipeline.
- `scripts/swarm-relay.mjs`: quota-aware sibling relay and parent promotion.
- `scripts/swarm-queue-run.mjs`: one bounded queue job per tick.
- `scripts/swarm-overnight.mjs`: unattended supervisor around bounded work.
- `scripts/swarm-segment-scheduler.mjs`: pure schedule planner; it is not a dispatcher.
- `scripts/swarm-segment-shadow-observer.mjs`: read-only observational validation; it is not a scheduler or executor.

These entrypoints share governance, quota, lease, telemetry, and result contracts where appropriate. They must not be collapsed into a single runner because their lifecycle, concurrency, timeout, and persistence semantics differ.

## Role semantics

- **Parent:** owns task assignment, escalation, and authorization decisions.
- **Planner:** produces a revision- and HEAD-bound plan; does not grant authority.
- **Sibling/Worker/Builder:** executes an assigned, authorized task in its isolated worktree/session.
- **Reviewer:** independently reviews plans/results; cannot approve its own work.
- **Verifier:** runs deterministic acceptance checks and records evidence.
- **Discoverer/Classifier/Consolidator/Recorder:** pipeline capabilities, not new persisted agent roles by default.

A role label is not an authorization credential. Authorization remains mechanical in the governance engine.

## State-store boundaries

1. `apps/api/data/workspace.sqlite` owns application projects, formal tasks/cases, agent runs and agent records.
2. `$SWARM_STATE_DIR/queue/active` owns bounded dispatch task/job queue files.
3. `$SWARM_STATE_DIR/queue/cases/cases.sqlite` owns the dispatch-side SP-009 case registry.
4. `$SWARM_STATE_DIR` also contains leases, quota ledgers, ring state, reports, shadow observations and other operational records.
5. Provider/model quota accounting remains in its existing model-budget and provider quota stores.
6. Project writer lease state is in `workspace.sqlite`; it fences registered repository/worktree file writes and is not interchangeable with dispatch/session leases.
7. `authorityPolicy.js` is a compatibility-only pure A0/A1/A2 permission-reference evaluator with no production source consumers found in this audit. `auth-authority.js` is the active operator/delegation authority engine; `swarmAuthorization.js` is a model allowlist constraint. These have different semantics and are not interchangeable.

No implicit mirroring or dual-write is permitted. A cross-store bridge must define stable IDs, provenance, idempotency, transaction/compensation behavior, and a reconciliation policy before it is enabled.

## Mandatory shared invariants

- Read-only discovery and planning by default.
- Git commands run with per-invocation, exact-repository `safe.directory` scoping; never weaken global/system Git trust.
- Explicit authorization before registration, mutation, execution, or publication.
- Fail-closed handling of missing/corrupt authority, malformed plans, and ambiguous review verdicts.
- Current lease/generation and CAS checks for shared-state writes.
- Stable idempotency keys for retries; no duplicate execution after uncertain acknowledgements.
- Plan binding to the current task revision and repository HEAD before build.
- Resource, quota, cooldown, and pool availability are eligibility gates, not guessed performance signals.
- Reviewer/verifier independence; builder cannot self-approve.
- Provenance and observed-vs-inferred distinction in telemetry and reconciliation.
- No secrets in logs, reports, task capsules, or agent handoffs.

## Implementation staged in this change

- Added a pure, immutable engine catalogue with canonical ownership, entrypoints, state-store declarations, authority, modes, dependencies, and boundary descriptions.
- Added a validator for unique IDs, unique module ownership, valid dependencies, acyclic dependencies, safe paths, and existing source/entrypoint files.
- Added a read-only `scripts/engine-audit.mjs` CLI and automated contract tests.
- Added `gitSafe.js` and routed workspace Git subprocess call sites through exact-repository `safe.directory` scoping; no global/system Git configuration is changed.
- Standardized local llama and overnight supervisor resource gates on `resolveGateConfig({ env: process.env })`; their tests isolate host-load variation instead of depending on ambient CPU load.
- Preserved distinct authority, project-writer lease, dispatch lease, provider quota, and pool pacing domains.
- No existing runner, task, case, registry, queue, quota, or provider configuration was migrated or deleted.

## Verification

- `npm run lint`: PASS.
- `npm test`: PASS — API 1,034/1,034; web 54/54; Python 83/83; workspace federation 9 checks; remote-control 14/14.
- Root-run targeted Git/lease/dispatch checks: 99/99 PASS.
- Engine catalog: 21 engines / 91 owned modules / zero validation issues.
- No commits, pushes, live dispatch, provider probes, queue registration, or production configuration changes.

## Remaining consolidation phases

1. **Contract adapters:** normalize discovery evidence, candidate/task/case identities, execution requests, result envelopes and telemetry across runners.
2. **Registry bridge:** one Parent-reviewed, idempotent registration boundary between application tasks/cases and dispatch records; no implicit dual-write.
3. **Execution adapter:** route each runner through shared auth, lease, resource, quota and plan-binding checks without changing its execution semantics.
4. **Result reconciliation:** one provenance-aware result/evidence envelope and explicit state-transition map.
5. **Retirement:** only after parity tests, deprecate redundant wrappers; do not remove specialized runners merely for cosmetic uniformity.

## Safety status

This baseline does not activate discovery auto-registration, queue dispatch, provider probing, segment-based live scheduling, publishing, or any automatic agent role creation. No commits or pushes were made.

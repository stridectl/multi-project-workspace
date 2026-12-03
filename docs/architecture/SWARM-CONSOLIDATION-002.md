# SWARM-CONSOLIDATION-002 — Shared Contracts and Registry Bridge

Status: contract implementation complete; bridge remains read-only / not connected.
Mode: local code and tests only; no registry writes, registrations, queue changes, leases, or dispatch.

## Authority map

| Concern | Current owner | Durable identity | Boundary |
|---|---|---|---|
| Application task | apps/api/src/db/tasks.js | SQLite tasks.id, project, status, parent_task_id, agent_run_id, updated_at | Authoritative application work record |
| Governed decision case | apps/api/src/db/cases.js | SQLite cases.case_id, project_id, status, version; options, evidence, discussion, decision, promotion and events | Decision authority only; does not grant execution authority |
| Case findings projection | apps/api/src/toolchain/dispatch/case-registry.js | state-root cases.sqlite / case_registry_records | Sandbox findings/projection; promotion delegates to governed db/cases.js |
| Agent run | agentBus.js, agentProtocol.js, db/agentRuns.js | Run ID, agent IDs, messages, state, events | Coordination; not task or dispatch queue |
| Dispatch job | dispatch/job-registry.js | jobId, taskId, plan, queue state, authorization ref | Authorized task admission into dispatch |
| Scheduled work-item | dispatch/work-item-registry.js | workItemId, jobId, taskId, slot/run/session refs | Slot-bound scheduling/execution representation |
| Plan | dispatch/plan-binding.js | swarm-build-plan/v1, workItemId, monotonic planRevision, baseHeadSha | Read-only planning artifact; build verifies binding |
| Execution | execution-request-adapter.js, dispatch-executor.js | session-pool-dispatch/v1.1 plan and execution record | Existing dispatch gates and authorization apply |

## Case-store distinction

There are two active SQLite-backed case-related stores, plus a migrated compatibility table in the application database; they are not interchangeable:
- db/cases.js owns governed decision cases in the application DB (cases, case_options, case_evidence, case_discussion, case_promotions, case_events).
- dispatch/case-registry.js opens a state-root cases.sqlite and stores sandbox findings/projection records in its case_registry_records table. Its promotion authority points to db/cases.js and it refuses promotion without a supplied governed promoter. migrations.js also creates a case_registry_records table in the application database, but no current source consumer was found for that migrated table during this inspection; do not infer that it is synchronized with the state-root file.

The findings projection must not silently become a competing decision authority. The bridge must not auto-copy, overwrite, merge or promote between these stores. This naming collision is a reconciliation item, not permission to collapse the tables.

## Roles and identity

| Label | Meaning | Responsibility |
|---|---|---|
| operator | Human governance actor | Explicit authorization and decisions |
| parent | One primary agent in an agent run | Decomposes/assigns work, receives worker results, coordinates review |
| worker | Agent-run subordinate | Executes assigned work and reports only to parent |
| reviewer | Optional parent-side agent | Independent verdict to parent; not worker-addressable |
| planner | Dispatch planning role / CLI mode | Produces read-only plan; not an agentProtocol role |
| sibling | External CLI/backend identity | Tool adapter and provenance identity, not broker role |
| discoverer | Producer function/role label | Emits evidence; no implied authority |

agentProtocol.js allows parent/reviewer/worker; exactly one parent, at most one reviewer and six workers. The reviewer is parent-side and worker-to-worker delivery is prohibited. Planner is a separate dispatch role; sibling is a CLI response identity.

## Canonical contracts

apps/api/src/toolchain/dispatch/work-contracts.js is pure and side-effect-free:
- work-reference/v1: typed identity and authoritative store.
- discovery-evidence/v1: source, producer provenance, timestamps and hash/trust status; evidence grants no authority.
- swarm-plan-envelope/v1: wraps existing swarm-build-plan/v1 monotonic revision and base-HEAD binding; read-only.
- execution-request/v1: binds one scheduled work-item to exact plan revision and operator/parent authorization reference.
- execution-result/v1: outcome, attempt, producer, artifacts and evidence.
- review-verdict/v1: separate reviewer decision; not execution authorization.

The module provides read-only projections for task, governed case, job and scheduled work-item, plus deterministic SHA-256 fingerprinting. No database writes or model calls. Validators check envelope shape and declared hash status; they do not independently verify evidence bytes or resolve authorization references. Existing source-store verification and dispatch authorization gates remain mandatory.

## Bridge invariants

1. Source-store ownership is explicit and one-to-one by record kind.
2. Case decisions and evidence findings are not dispatch authorization.
3. Task-to-job admission remains governed by registry-lattice.js and requires authorizationRef.
4. Job-to-work-item scheduling remains governed by registry-lattice.js, requires authorizationRef and a slot.
5. Execution binds exact work-item ID, plan ID/revision and base HEAD.
6. Planner is read-only and cannot authorize execution.
7. Worker/sibling result and reviewer verdict are distinct.
8. Idempotency fingerprints are integrity aids, not authority tokens.
9. Unknown IDs, mismatched stores, stale revisions and missing provenance fail closed.
10. No cross-store write until reconciliation, rollback, provenance and duplicate-delivery tests pass.

## Deferred / not authorized

No automatic promotion/demotion; no writes between governed cases and findings projection; no task/job/work-item transitions; no dispatch, agent registration, quota mutation, lease acquisition, provider probe, configuration change or DB migration. A later bridge must first reconcile read-only snapshots and prove rollback/idempotency.

## Read-only bridge preview

The exported previewRegistryBridge function accepts caller-supplied snapshots of tasks, governed cases, jobs and scheduled work-items. It identifies parent-task, case-promotion-task, job-task and work-item-job links, and reports duplicate/missing identities and orphan references. The result is deterministic and fingerprinted. It always reports mode=dry-run and writesPlanned=0. It does not open databases, acquire locks, or infer that an unresolved reference should be repaired automatically.

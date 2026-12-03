# SWARM-CONSOLIDATION-003 — Live Registry Reconciliation

Status: read-only reconciliation completed; no source-store changes.
Report: docs/checkpoints/SWARM-CONSOLIDATION-003-RECONCILIATION.md and .json.
Re-run: npm run registry:reconcile; append -- --write-report to persist a new checkpoint.

## Authoritative store boundaries

| Domain | Store | Observed records | Authority |
|---|---|---:|---|
| Application tasks | Configured application SQLite database, tasks | 353 | Canonical task board |
| Governed decisions | Application SQLite database, cases/case_options/case_promotions | 24 cases; 0 promotions | Decision and promotion authority |
| Sandbox findings | SWARM_STATE_DIR/queue/cases/cases.sqlite, case_registry_records | 29 | Findings projection only; not decision authority |
| Dispatch jobs | SWARM_STATE_DIR/registries/jobs | 0; directory absent | Admission to dispatch |
| Scheduled work-items | SWARM_STATE_DIR/registries/work-items | 0; directory absent | Slot-bound execution representation |
| Swarm queue | SWARM_STATE_DIR/queue/active and queue/archive | 9 active; 22 archived | Separate control queue; not application tasks or job registry |
| Agent broker | Application SQLite database, agent_runs/agent_agents | 20 runs; 79 agents | Parent/reviewer/worker coordination |

The application DB contains an additional case_registry_records table created by migrations, but it has zero rows. The active findings data is in the portable state-root queue/cases/cases.sqlite. The two tables must not be merged based on matching table names.

## Role model

The persisted agent-broker roles are exactly parent, reviewer and worker:
- Each run has exactly one parent.
- A run may have at most one reviewer.
- A run may have at most six workers.
- Workers report to the logical parent; reviewer verdicts go to the parent. Worker-to-worker delivery is prohibited.

Other labels are different identity domains:
- Planner is a dispatch planning role/mode, not an agent-broker role.
- Sibling identifies an external CLI/backend, not an agent-broker role.
- Discoverer is an evidence-producer role/function, not an agent-broker role.

The live snapshot has 20 runs and 79 agent records: 20 parent, 13 reviewer and 46 worker. All 20 runs pass the persisted parent/reviewer reference checks and role cardinality checks. Eleven runs have no application task link; this is not automatically an orphan because agent runs may be standalone. Three runs were in running state at capture time.

## Reconciliation findings

1. Twenty governed cases have a selected option whose governance mode is standard_task_promotion, but case_promotions contains zero rows. One selected case explicitly uses no_task_required. Three closed cases have no selected option. The 20 cases are review candidates, not automatic task-creation instructions. Check task provenance and historical decisions before any repair.
2. The governed case store contains 24 IDs; the findings projection contains 29. Seven IDs overlap, 17 are governed-only, and 22 are findings-only. These differences may reflect distinct lifecycles or legacy records; do not infer deletion, promotion or equivalence from IDs alone.
3. The application DB findings-projection table is empty. It is not a synchronized mirror of the state-root findings DB.
4. The canonical job and work-item registry directories are absent and contain no records. This does not make the separate queue control records jobs/work-items.
5. The active queue has 9 records (2 parked, 4 done, 1 queued, 2 review_plan); archive has 22 (14 done, 8 parked). Their string task IDs do not match numeric application task IDs. Embedded job attempts and queue maps remain part of the queue-record schema, not job-registry records.
6. Application tasks have no parent_task_id links in this snapshot. This is distinct from agent-run parent roles.
7. Task 144 has an opaque origin_job_id value (swarm-plan-v1:project-wide-fenced-writer-lease:task-144). It needs semantic resolution against plan/execution provenance; it is not assumed to be a jobId.
8. No broken agent-run task references, orphan agent records, duplicate identities or parent/reviewer/worker cardinality violations were found by the live preview.

## Read-only hardening

- Added scripts/registry-reconciliation-preview.mjs and npm run registry:reconcile.
- Application and findings SQLite connections use readOnly mode and PRAGMA query_only.
- Registry snapshots read only existing JSON files; absent registry directories are not created.
- The case findings read APIs now open SQLite read-only and do not create a missing table as a side effect.
- The report is deterministic and fingerprinted. It writes report artifacts only when explicitly run with --write-report.
- The report does not perform cross-store repair or infer execution authority.

## Next recommended phase

SWARM-CONSOLIDATION-004 — Case Promotion Evidence Reconciliation:
- Build a read-only candidate matrix for the 20 selected standard_task_promotion cases.
- Search task history/provenance and case promotion evidence without matching by title alone.
- Classify each case as matched task, task likely exists but link is missing, task not found, or evidence insufficient.
- Separately reconcile the 17 governed-only and 22 findings-only case IDs.
- Require explicit operator review before any promotion ledger repair, case status change, task creation, migration or cross-store write.

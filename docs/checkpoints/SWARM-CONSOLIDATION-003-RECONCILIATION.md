# SWARM-CONSOLIDATION-003 — Live Registry Reconciliation

Captured: 2026-12-01T14:10:04.657Z
Mode: read-only-snapshot · Registry writes performed: 0
Fingerprint: 80181e04cbafb86fcee9e0e6387b82bdd92d76fcbff8eaa9179aa33b68971468

## Snapshot counts

| Store | Records |
|---|---:|
| Application tasks | 353 |
| Governed cases | 24 |
| Governed case promotions | 0 |
| Selected cases requiring task promotion | 20 |
| Selected cases with no task required | 1 |
| Selected cases without promotion record | 20 |
| Application DB findings projection | 0 |
| State-root findings cases | 29 |
| Dispatch jobs | 0 |
| Scheduled work-items | 0 |
| Active swarm queue records | 9 |
| Archived swarm queue records | 22 |

## Case identity crosswalk

- Shared IDs: **7**
- Governed-only IDs: **17**
- Findings-only IDs: **22**
- Governed-only: AUTH-C-308, STRIDE-C-001, STRIDE-C-002, SWARM-C-001, SWARM-C-002, SWARM-C-003, SWARM-C-004, SWARM-C-005, SWARM-C-006, SWARM-C-007, SWARM-C-008, SWARM-C-009, SWARM-C-010, WFL-C-309, WFL-C-313, WFL-C-325, WFL-C-326
- Findings-only: CAB-C-001, case-auth001-resume, case-compaction-lossy-gap, case-disctodo1-parked, case-fastest-free-reviewer, case-lightning-activation-403, case-mc-206-lock-scope, case-opencode-nvidia, case-queue-run-allow-publish, case-recover-opencode-cloudflare, case-recover-opencode-groq, case-recover-opencode-vercel, case-recover-opencode-xai, case-sc68-placeholder, case-split-brain-enforcement, case-swarm-lease-lifecycle, case-timeout-artifact-harvest, case-wf001-trustbundle, disc-extroot-2f7a65171f, disc-extroot-c8794b0ce0, disc-extroot-db81b93dbb, disc-extroot-e8d05c799f

## Task and queue boundaries

- Tasks with parent links: 0
- Closed cases without selected option: 3
- Task statuses: {"done":310,"blocked":30,"closed":1,"todo":12}
- Active queue states: {"parked":2,"done":4,"queued":1,"review_plan":2}
- Archived queue states: {"done":14,"parked":8}
- Active queue embedded job attempts: 27
- Active queue embedded entries: 27
- Active queue IDs matching application task IDs: 0
- Archived queue IDs matching application task IDs: 0

## Agent-run roles

- Agent runs: 20 ({"completed":6,"failed":9,"running":3,"cancelled":2})
- Agent records: 79 ({"worker":46,"parent":20,"reviewer":13})
- Runs without an application task link: 11
- Parent/reviewer/worker invariant violations: 0
- Planner, sibling and discoverer are not persisted agent-broker roles in this registry; they belong to planning, backend identity and evidence-producer layers respectively.

## Reconciliation findings

- INFO · active_queue_uses_separate_task_id_namespace
- INFO · application_db_case_projection_empty
- INFO · archive_queue_uses_separate_task_id_namespace
- INFO · job_registry_directory_absent
- INFO · no_governed_case_promotions_recorded
- INFO · work_item_registry_directory_absent
- REVIEW · findings_record_without_governed_case — CAB-C-001
- REVIEW · findings_record_without_governed_case — case-auth001-resume
- REVIEW · findings_record_without_governed_case — case-compaction-lossy-gap
- REVIEW · findings_record_without_governed_case — case-disctodo1-parked
- REVIEW · findings_record_without_governed_case — case-fastest-free-reviewer
- REVIEW · findings_record_without_governed_case — case-lightning-activation-403
- REVIEW · findings_record_without_governed_case — case-mc-206-lock-scope
- REVIEW · findings_record_without_governed_case — case-opencode-nvidia
- REVIEW · findings_record_without_governed_case — case-queue-run-allow-publish
- REVIEW · findings_record_without_governed_case — case-recover-opencode-cloudflare
- REVIEW · findings_record_without_governed_case — case-recover-opencode-groq
- REVIEW · findings_record_without_governed_case — case-recover-opencode-vercel
- REVIEW · findings_record_without_governed_case — case-recover-opencode-xai
- REVIEW · findings_record_without_governed_case — case-sc68-placeholder
- REVIEW · findings_record_without_governed_case — case-split-brain-enforcement
- REVIEW · findings_record_without_governed_case — case-swarm-lease-lifecycle
- REVIEW · findings_record_without_governed_case — case-timeout-artifact-harvest
- REVIEW · findings_record_without_governed_case — case-wf001-trustbundle
- REVIEW · findings_record_without_governed_case — disc-extroot-2f7a65171f
- REVIEW · findings_record_without_governed_case — disc-extroot-c8794b0ce0
- REVIEW · findings_record_without_governed_case — disc-extroot-db81b93dbb
- REVIEW · findings_record_without_governed_case — disc-extroot-e8d05c799f
- REVIEW · governed_case_without_findings_projection — AUTH-C-308
- REVIEW · governed_case_without_findings_projection — STRIDE-C-001
- REVIEW · governed_case_without_findings_projection — STRIDE-C-002
- REVIEW · governed_case_without_findings_projection — SWARM-C-001
- REVIEW · governed_case_without_findings_projection — SWARM-C-002
- REVIEW · governed_case_without_findings_projection — SWARM-C-003
- REVIEW · governed_case_without_findings_projection — SWARM-C-004
- REVIEW · governed_case_without_findings_projection — SWARM-C-005
- REVIEW · governed_case_without_findings_projection — SWARM-C-006
- REVIEW · governed_case_without_findings_projection — SWARM-C-007
- REVIEW · governed_case_without_findings_projection — SWARM-C-008
- REVIEW · governed_case_without_findings_projection — SWARM-C-009
- REVIEW · governed_case_without_findings_projection — SWARM-C-010
- REVIEW · governed_case_without_findings_projection — WFL-C-309
- REVIEW · governed_case_without_findings_projection — WFL-C-313
- REVIEW · governed_case_without_findings_projection — WFL-C-325
- REVIEW · governed_case_without_findings_projection — WFL-C-326
- REVIEW · selected_case_without_promotion_record — AETH-C-316
- REVIEW · selected_case_without_promotion_record — AUTH-C-308
- REVIEW · selected_case_without_promotion_record — CACHE-C-314
- REVIEW · selected_case_without_promotion_record — MEAS-C-311
- REVIEW · selected_case_without_promotion_record — MEAS-C-312
- REVIEW · selected_case_without_promotion_record — SCHED-C-321
- REVIEW · selected_case_without_promotion_record — SESS-C-315
- REVIEW · selected_case_without_promotion_record — STRIDE-C-001
- REVIEW · selected_case_without_promotion_record — STRIDE-C-002
- REVIEW · selected_case_without_promotion_record — SWARM-C-001
- REVIEW · selected_case_without_promotion_record — SWARM-C-002
- REVIEW · selected_case_without_promotion_record — SWARM-C-003
- REVIEW · selected_case_without_promotion_record — SWARM-C-004
- REVIEW · selected_case_without_promotion_record — SWARM-C-005
- REVIEW · selected_case_without_promotion_record — SWARM-C-006
- REVIEW · selected_case_without_promotion_record — SWARM-C-007
- REVIEW · selected_case_without_promotion_record — SWARM-C-008
- REVIEW · selected_case_without_promotion_record — SWARM-C-009
- REVIEW · selected_case_without_promotion_record — SWARM-C-010
- REVIEW · selected_case_without_promotion_record — WFL-C-309
- REVIEW · task_origin_job_reference_requires_semantic_resolution — task 144 — swarm-plan-v1:project-wide-fenced-writer-lease:task-144

## Authority and safety

- Application tasks and governed cases were read from the application SQLite database in read-only mode.
- Sandbox findings were read from the state-root queue/cases/cases.sqlite in read-only mode.
- Job and work-item registries were read from the canonical state-root registry directories.
- Active/archive swarm queue JSON files were inventoried as a separate queue identity domain, not coerced into application tasks or dispatch jobs.
- No records were inserted, updated, deleted, promoted, demoted, scheduled, or dispatched.
- Identity-only differences are review findings, not automatic merge instructions.

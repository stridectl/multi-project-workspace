# SWARM-CONSOLIDATION-004 — Case Promotion Evidence Reconciliation

Captured: 2026-12-01T14:27:51.563Z
Mode: read-only-evidence-reconciliation · Writes performed: 0

## Summary

| Classification | Cases |
|---|---:|
| evidence_insufficient | 1 |
| matched_task | 11 |
| no_task_required | 5 |
| task_likely_exists_but_link_missing | 3 |

- Selected standard-promotion cases: 20
- Cases with task links: 11
- Cases without task links: 9
- Promotion ledger rows: 0
- Task/case project-label mismatches: 6
- Task links created after case decision: 5
- Task links created after case closure: 5
- Task links predating case creation: 7
- Governance-mode mismatches (administrative action selected as task promotion): 5

## Case matrix

| Case | Selected option | Classification | Task links | Commit evidence | Notes |
|---|---|---|---|---|---|
| AETH-C-316 | resume | matched_task | #316 done | — | Task #316 is the matching board work item and is done. The case decision limits scope to read-only/recovery verification; its evidence says no remaining in-scope work was identified. Task #316 is labelled project multi-project-workspace while the case project is aether-foundation; preserve the cross-project scope explicitly. |
| AUTH-C-308 | opt-1 | task_likely_exists_but_link_missing | — | mpw:19648fde7bf1 (remote) | The case cites #151 as the task used to live-prove the unblock path, but #151 is the affected AUTH-001 task, not a dedicated implementation task for this case. Commit 19648fc is implementation evidence for AUTH-C-308. Do not treat target task #151 as the implementation task link. A dedicated case work-item association is absent. |
| CACHE-C-314 | implemented | matched_task | #312 done<br>#313 done | mpw:1177828e1c6e (remote) | The primary implementation and telemetry follow-up are both represented by completed tasks. Task #313 follow-up was created after case closure; it is follow-up work, not a promotion record for the selected implementation. |
| MEAS-C-311 | opt-1 | matched_task | #309 done<br>#318 done | mpw:4df4bf6118da (remote)<br>mpw:250443e31416 (remote) | The fix task and later measurement backfill task are complete. The task project label workspace differs from case project curl-ai-bridge. Tasks #309 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence. Task #309 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association. |
| MEAS-C-312 | opt-1 | matched_task | #310 done<br>#318 done | mpw:2359b59a421d (remote) | The fix task and later measurement backfill task are complete. The task project label workspace differs from case project curl-ai-bridge. Tasks #310 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence. Task #310 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association. |
| SCHED-C-321 | mutation-scheduler | matched_task | #321 done<br>#322 done | mpw:b48786425de7 (remote)<br>mpw:8765850d230e (remote)<br>mpw:79146ac0a113 (remote) | Tasks #321 and #322 implement the selected scheduler increments. #319 is the prerequisite orchestrator lease and #323 supplies live priority differentiation; all are done. |
| SESS-C-315 | session-reuse | matched_task | #314 done | mpw:be99a2f02413 (remote) | Task #314 implements opt-in per-sibling session reuse and is done. |
| STRIDE-C-001 | sequential-326-then-327 | matched_task | #326 done<br>#327 done | stridectl:4f9d02624434 (remote)<br>stridectl:6167333c6b7d (remote) | Both sequential implementation tasks are complete. |
| STRIDE-C-002 | adapter-contract-and-doctor | task_likely_exists_but_link_missing | — | stridectl:8205740e4e40 (remote) | The selected Stage 1 adapter-contract/doctor implementation exists as StrideCtl commit 8205740 and is present on origin/main, but no matching task row was found. Task #328 is a later M03 verification-plan task, not the Stage 1 implementation task. The case decision timestamp precedes commit 8205740 by approximately 2m46s; preserve this chronology discrepancy for provenance review. No dedicated Stage 1 implementation task row was found. |
| SWARM-C-001 | generalize-bootstrap | matched_task | #217 done | mpw:33366fe133db (remote) | The selected generalize-bootstrap work was already represented by task #217, completed on 2026-11-25 before this case was decided on 2026-11-29. This is a retrospective/redundant decision record, not missing work. |
| SWARM-C-002 | push-mpw-master | no_task_required | — | mpw:e23783fa04a0 (remote) | The selected action is pushing an already-created commit e23783f to origin/master. The commit is an ancestor of origin/master; this is repository synchronization, not a new engineering task. Selected option remains standard_task_promotion even though the action is administrative. |
| SWARM-C-003 | lease-cas-queue-writes | matched_task | #216 done | mpw:04a92e9dbe5a (remote) | The selected lease/CAS slice was already implemented by task #216 and commit 04a92e9 on 2026-11-25, completed before the case was decided on 2026-11-29. The later b57e972 commit is separate lock-corruption/lease-loss hardening. This case selected work that was already complete; do not create a duplicate task or replay the change. |
| SWARM-C-004 | push-mpw-b57e972 | no_task_required | — | mpw:b57e97240faf (remote) | The selected action is pushing commit b57e972 to origin/master. The commit is an ancestor of origin/master; no new engineering task is required. Selected option remains standard_task_promotion even though the action is administrative. |
| SWARM-C-005 | unify-case-homes | matched_task | #231 done<br>#235 done | mpw:88aa390df6cb (remote)<br>mpw:e3b89f6c0e75 (remote)<br>mpw:38b5dfdfb2b7 (remote) | The two directly matching case-home tasks were already complete before this case was decided. Commit 38b5dfd adds subsequent finalized/orphan guards. The live architecture treats db/cases.js as promotion authority and the state-root case-registry database as a findings projection; do not merge these stores by table name. |
| SWARM-C-006 | push-mpw-38b5dfd | no_task_required | — | mpw:38b5dfdfb2b7 (remote) | The selected action is pushing commit 38b5dfd to origin/master. The commit is an ancestor of origin/master; no new engineering task is required. Selected option remains standard_task_promotion even though the action is administrative. |
| SWARM-C-007 | work-item-collision | task_likely_exists_but_link_missing | — | mpw:957fde218e44 (remote) | Commit 957fde2 makes createCaseOrTask canonical, retains createWorkItem only as a compatibility alias, and adds a test explicitly named SWARM-C-007. Task #208 is the earlier registry-lattice foundation, not a dedicated task for this later naming-collision resolution. Task #208 is context/predecessor evidence only; no dedicated task row for the SWARM-C-007 refinement was found. |
| SWARM-C-008 | push-both-repos | no_task_required | — | mpw:ed97a0e2be43 (remote)<br>stridectl:98ac6727ee63 (remote) | The selected action pushes root commit ed97a0e and StrideCtl commit 98ac672. Both are ancestors of their respective origin branches. The additional Dropbox sync claim was not independently verified. Git synchronization is verified; Dropbox synchronization remains unverified. Selected option remains standard_task_promotion even though the action is administrative. |
| SWARM-C-009 | start-m03-build | evidence_insufficient | — | stridectl:581718dd2179 (remote) | The M03 verifier implementation exists as commit 581718d on origin/main. Task #328 is only a planning task for STRIDECTL-M03-ADAPTER-VERIFY. The selected sequence also required a flock -n cron guard, but no such entry was found in the sunilkr user crontab and no tracked repository guard was found. M03 build is present, but no dedicated implementation task row was found. The flock -n cron guard is not evidenced; the current user crontab contains only the Dropbox keepalive entry. System-wide scheduler state was not exhaustively inspected. |
| SWARM-C-010 | push-stridectl-581718d | no_task_required | — | stridectl:581718dd2179 (remote) | The selected action is pushing StrideCtl commit 581718d to origin/main. The commit is an ancestor of origin/main; no new engineering task is required. Selected option remains standard_task_promotion even though the action is administrative. |
| WFL-C-309 | scan-first | matched_task | #308 done | mpw:abd916eabcca (remote)<br>mpw:e0ccf16af52d (remote) | Task #308 is the matching workflow implementation task and is done. Its project label is workspace while the case project is curl-ai-bridge. Task #308 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association. |

## Promotion-ledger interpretation

case_promotions records tasks created through the governed case-promotion transaction; it is not a generic case-to-existing-task association table.

- Existing-task backfill allowed: false
- Source invariant: case_promotion_existing_task_id_rejected.
- Recommendation: Do not backfill pre-existing task matches into case_promotions. If durable association is required, design a separate provenance-bearing case_task_links relation.

## Review flags

### AETH-C-316
- Task #316 is labelled project multi-project-workspace while the case project is aether-foundation; preserve the cross-project scope explicitly.
- Task project labels differ from case project: #316

### AUTH-C-308
- Do not treat target task #151 as the implementation task link. A dedicated case work-item association is absent.

### CACHE-C-314
- Task #313 follow-up was created after case closure; it is follow-up work, not a promotion record for the selected implementation.

### MEAS-C-311
- Tasks #309 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence.
- Task #309 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.
- Task project labels differ from case project: #309, #318

### MEAS-C-312
- Tasks #310 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence.
- Task #310 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.
- Task project labels differ from case project: #310, #318

### STRIDE-C-002
- The case decision timestamp precedes commit 8205740 by approximately 2m46s; preserve this chronology discrepancy for provenance review.
- No dedicated Stage 1 implementation task row was found.

### SWARM-C-002
- Selected option remains standard_task_promotion even though the action is administrative.
- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.

### SWARM-C-003
- This case selected work that was already complete; do not create a duplicate task or replay the change.

### SWARM-C-004
- Selected option remains standard_task_promotion even though the action is administrative.
- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.

### SWARM-C-005
- The live architecture treats db/cases.js as promotion authority and the state-root case-registry database as a findings projection; do not merge these stores by table name.

### SWARM-C-006
- Selected option remains standard_task_promotion even though the action is administrative.
- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.

### SWARM-C-007
- Task #208 is context/predecessor evidence only; no dedicated task row for the SWARM-C-007 refinement was found.

### SWARM-C-008
- Git synchronization is verified; Dropbox synchronization remains unverified.
- Selected option remains standard_task_promotion even though the action is administrative.
- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.

### SWARM-C-009
- M03 build is present, but no dedicated implementation task row was found.
- The flock -n cron guard is not evidenced; the current user crontab contains only the Dropbox keepalive entry. System-wide scheduler state was not exhaustively inspected.

### SWARM-C-010
- Selected option remains standard_task_promotion even though the action is administrative.
- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.

### WFL-C-309
- Task #308 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.
- Task project labels differ from case project: #308

## Safety and next step

- Application SQLite was opened read-only; repository history checks use local Git object/ref reads only.
- No task, case, promotion, registry, queue, cron, or repository state was changed.
- Task links in this report are evidence associations, not execution authority.
- Resolve evidence-insufficient cases and review project-label mismatches before designing a separate case-to-task association contract.

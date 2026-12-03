# SWARM-CONSOLIDATION-004 — Case Promotion Evidence Reconciliation

Status: read-only reconciliation completed.
Report: docs/checkpoints/SWARM-CONSOLIDATION-004-CASE-PROMOTION-EVIDENCE.md and .json.
Re-run: npm run cases:reconcile; append -- --write-report to persist a new checkpoint.

## Scope and result

The pass inspected all 20 closed cases whose selected option declares standard_task_promotion. It correlated case decisions, event/evidence records, task rows, task creation chronology, task project labels, and local/remote Git ancestry across multi-project-workspace and stridectl.

| Classification | Cases | Meaning |
|---|---:|---|
| matched_task | 11 | One or more completed task rows are strongly associated with the selected case work. |
| task_likely_exists_but_link_missing | 3 | Implementation evidence exists, but no dedicated task row/association was found. |
| no_task_required | 5 | The selected action is repository synchronization, not new engineering work. |
| evidence_insufficient | 1 | M03 code is present, but the selected sequence also requires an unverified flock cron guard. |
| task_not_found | 0 | No case was placed here because each unmatched case had either commit evidence or a more specific unresolved disposition. |

The 11 matched cases are AETH-C-316, CACHE-C-314, MEAS-C-311, MEAS-C-312, SCHED-C-321, SESS-C-315, STRIDE-C-001, SWARM-C-001, SWARM-C-003, SWARM-C-005 and WFL-C-309. All linked task rows are done.

The three cases needing a task association review are AUTH-C-308, STRIDE-C-002 and SWARM-C-007. Their implementation evidence is present in Git, and each referenced commit is an ancestor of its origin branch.

The five no-task-required cases are SWARM-C-002, SWARM-C-004, SWARM-C-006, SWARM-C-008 and SWARM-C-010. Their selected actions are pushes/synchronization. All 27 configured commit references resolve locally and are ancestors of the corresponding origin branches. Dropbox synchronization in SWARM-C-008 was not independently verified.

## Important reconciliation findings

1. All 20 selected standard-promotion cases have zero case_promotions records.
2. This is not a reason to insert synthetic promotion rows. The governed promoter in apps/api/src/db/cases.js creates new task rows transactionally and explicitly rejects an existing task ID with case_promotion_existing_task_id_rejected. The promotion ledger is not a general-purpose case-to-existing-task relation.
3. Seven linked task rows predate their case records. Five task links were created after the corresponding case had already closed. The latter include MEAS-C-311 task #309, MEAS-C-312 task #310, CACHE-C-314 follow-up task #313 and the shared MEAS backfill task #318 (which links to both MEAS cases). These are retrospective task associations, not proof that the governed promotion path ran.
4. SWARM-C-001 already had completed task #217 before the case was decided. SWARM-C-003 already had completed task #216 and commit 04a92e9 before its case was decided. SWARM-C-005 already had completed case-home tasks #231 and #235. These are stale/retrospective selections, not missing work to replay.
5. Four cases contain six task links whose task.project label differs from the case project: AETH-C-316, MEAS-C-311, MEAS-C-312 and WFL-C-309. Preserve the mismatch as evidence; do not silently rewrite project ownership.
6. Five administrative push cases still have selected options marked standard_task_promotion. Their finalized records must not be rewritten automatically. Future option creation should use no_task_required for administrative synchronization.
7. Thirteen cases lack decision_authorization_ref. The same twelve cases have neither case_events nor case_evidence records: STRIDE-C-001/002 and SWARM-C-001 through SWARM-C-010. Treat those as historical provenance gaps, not permission to fabricate authorization or events.
8. STRIDE-C-002 decision time precedes commit 8205740 by about 2m46s. Keep the chronology discrepancy visible.
9. SWARM-C-009 has M03 implementation commit 581718d and task #328 is only a planning task. The selected sequence also includes a flock -n cron guard. The sunilkr user crontab contains only a Dropbox keepalive; no flock guard was found in tracked repository files. System-wide scheduler state was not exhaustively inspected.
10. SWARM-C-008 Git pushes are verified, but its Dropbox sync claim remains unverified.

## Correct authority model

- cases / case_options / case_events / case_evidence: governed decision and provenance authority.
- case_promotions: append-only record of tasks created through the governed case-promotion transaction.
- tasks: canonical task board.
- state-root case_registry_records: sandbox/findings projection, not a second decision authority.
- Existing task matches in this report: evidence associations only; they do not grant execution authority or rewrite historical provenance.

If durable case-to-task association is required, design a separate provenance-bearing case_task_links relation. It should record relation type, evidence reference, actor, timestamp, idempotency key and integrity hash; it must not impersonate a promotion record or grant execution authority.

## Safety and next phase

- Application SQLite was opened read-only.
- Git checks only inspected local objects and existing origin refs.
- No task, case, promotion, registry, queue, cron, repository, or Dropbox state was changed.
- No promotion rows were backfilled.
- No tasks were created or dispatched.

Recommended next phase: SWARM-CONSOLIDATION-005 — Case/Task Association Contract and Read-Only Bridge Design. Define identity, evidence, idempotency, audit, project-boundary and rollback contracts for associating pre-existing tasks with governed cases. Keep all adapters read-only until operator review and contract tests are complete.

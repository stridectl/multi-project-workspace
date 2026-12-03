# SWARM-CONSOLIDATION-005 — Bidirectional Case/Task Lifecycle

## Decision

The workspace supports two distinct, auditable lifecycle directions:

- **Case to task:** a decided case may be promoted through the existing governed promoteCase operation. That operation remains the sole authority for creating tasks from case decisions and writing case_promotions.
- **Task to case:** an existing task may be demoted by creating a new case that captures the task's decision question and references the source task. The source task is preserved; its status, activity, worktree and AI-run history are not rewritten or deleted.

Demotion is not a rollback of task execution. It is a return to decision governance. The new case starts in open and must independently pass through the normal case lifecycle. It does not inherit an authorization that the source task never had.

## Association ledger

Migration adds two append-only tables:

- case_task_links: immutable association/conversion claim, including direction, relation type, contemporaneous/retrospective provenance, project snapshots, case version, selected option, original decision authorization (nullable), separate recording authorization (required), evidence references and SHA-256 anchors, actor, timestamp and idempotency key.
- case_task_link_events: immutable lifecycle events (asserted, confirmed, disputed, revoked, superseded) with actor, role, authorization, idempotency, payload and event hash-chain fields.

The tables deliberately do not replace case_promotions. Existing task matches must never be inserted as governed promotion records.

## Direction and relation values

Direction values: case_to_task and task_to_case.

Relation values:

- implementation
- prerequisite
- follow_up
- planning
- supporting
- parent_task
- child_task
- context_only
- task_demoted_to_case

Project equality is a v1 invariant. Cross-project conversions are rejected by the transactional writer.

## Writer contract

The transactional lifecycle writer is exposed through the database facade:

- `promoteCase(input)` remains the only case-to-task creator. It now writes one `case_task_links` record and initial `asserted` event per promoted task inside the same SQLite transaction as task creation, `case_promotions`, case event and status update.
- `demoteTaskToCase(input)` requires an existing task, a new case ID, exact matching project, explicit title and problem statement, operator actor, recording authorization reference and idempotency key. It creates a new `open` case plus a retrospective `task_to_case` link and initial event atomically.
- CLI entry point: `node scripts/case-registry.mjs demote-task <task_id> --case-id ID --project P --title T --actor A --role operator --authorization-ref REF --idempotency-key KEY < problem-statement.txt`. The problem statement is mandatory stdin; it is never silently copied from the task description.
- Repeating an identical task-to-case request returns the original case/link; reusing its key for different content fails with `case_task_link_idempotency_conflict`.
- Promotion's original decision authorization and the conversion's recording authorization are stored separately. A task demotion does not invent a prior case decision authorization.
- SHA-256 anchors cover canonical request/evidence data and the initial event. Event records include previous-hash fields for future append-only chain extension.

## Reader surface

The database exposes read-only inspection methods:

- listCaseTaskLinks(caseId)
- listTaskCaseLinks(taskId)
- getCaseTaskLink(linkId)
- listCaseTaskLinkEvents(linkId)

No HTTP conversion route, automatic backfill, or execution capability is enabled in this phase.

## Safety invariants

1. The source record is preserved in both directions.
2. Task-to-case demotion creates a new case; it does not delete, complete, reopen, or otherwise mutate the source task.
3. Case-to-task promotion continues to use the existing governed promoter.
4. A link's recording authorization is distinct from the original case decision authorization.
5. Missing historical authorization remains missing; it is never synthesized.
6. Retrospective associations are explicitly marked.
7. Association records and their events are append-only.
8. Foreign keys restrict deletion of linked tasks and cases.
9. Idempotency keys are unique.
10. Association never grants execution authority, writer leases, queue admission or dispatch rights.

## Implementation status

- 005-A contract: complete.
- 005-B schema: implemented additively in the migration runner.
- 005-C read-only database adapter: implemented.
- Focused schema, migration and case-registry tests: passing.
- 005-D transactional association/conversion writer: implemented and covered by focused tests.
- 005-E CLI integration: `demote-task` is implemented and covered end-to-end; case promotion continues through the same CLI and now records association provenance. HTTP/UI conversion and link-inspection surfaces remain unimplemented.
- Live database migration, runtime restart, historical backfill, task/case mutations, queue/dispatch changes, commit and push: not performed.

The migration code is present but has not been applied to the user's live database by this phase. Tests use temporary databases.

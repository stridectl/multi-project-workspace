# SWARM-CONSOLIDATION-005 — Bidirectional Case/Task Lifecycle Checkpoint

**State:** implementation complete for the database lifecycle and CLI entry point; HTTP/UI integration remains out of scope.  
**Authority:** operator-authorized code changes only. No live lifecycle operation was run.

## Delivered

- Additive `case_task_links` and `case_task_link_events` schema with restrictive foreign keys, append-only triggers, unique idempotency keys, project snapshots, evidence/request SHA-256 anchors and event hash fields.
- Read-only association inspection adapter (`listCaseTaskLinks`, `listTaskCaseLinks`, `getCaseTaskLink`, `listCaseTaskLinkEvents`).
- Internal transactional writer that records an association and its initial `asserted` event using canonical JSON and SHA-256.
- Case-to-task promotion integration: existing governed `promoteCase` remains the sole task-creation authority. Promotion records, tasks, case status/event, links and initial link events share the same SQLite transaction.
- Task-to-case `demoteTaskToCase`: requires an existing task, new case ID, exact project match, explicit title/problem statement, operator actor, recording authorization and idempotency key. Creates a new `open` case and retrospective link in one transaction. The source task is unchanged.
- CLI `demote-task` command; the problem statement is mandatory stdin and is not inferred from the source task description.
- Engine catalog ownership updated to include `apps/api/src/db/caseTaskLinks.js` (21 engines, 95 owned modules).

## Safety and provenance decisions

- `case_promotions` remains exclusively the record of tasks created by the governed case-promotion operation. Existing task associations are not backfilled into it.
- Task-to-case demotion is a new decision record, not task rollback, deletion, completion, or status change.
- The source task's project must exactly equal the new case project; cross-project conversion fails closed in the writer and in a SQLite CHECK constraint.
- Original decision authorization and association-recording authorization are separate fields. Demotion never fabricates a historical decision authorization.
- Repeated identical demotion requests return the original case/link; conflicting reuse of an idempotency key fails.
- Failure injection tests prove that both conversion directions roll back their task/case, promotion, status, and provenance writes together.
- No execution authority, writer lease, queue admission, or dispatch capability is granted.

## Verification

- Focused case/task lifecycle and case-registry tests: 16 passed, 0 failed.
- Full workspace `npm test`: web 54 passed; API 1,060 passed; Python 83 passed; remote-control 14 passed; workspace-federation schema/authority checks passed.
- Workspace lint passed (`npm run lint`).
- Engine catalog audit passed: 21 engines / 95 owned modules.
- Test-file ESLint and `git diff --check` passed.

## Explicitly not performed

- No migration applied to the live workspace database; schema was exercised only through temporary test databases.
- No runtime/server restart.
- No historical association backfill or mutation of existing cases/tasks.
- No task status change, queue/lease/dispatch/registry operation.
- No commit, push, release, or cleanup of pre-existing dirty files.

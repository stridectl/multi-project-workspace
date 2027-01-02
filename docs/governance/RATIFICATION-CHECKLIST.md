# L3 Ratification Checklist (Draft, Unsigned)

**Status:** For operator signature. This checklist is policy ratification only. It is not L3 run authorization, not a board task, and not a commit. L3 remains held. No provider quota lookup/sync, dispatch, commit, push, or merge is authorized by this document.

**Reference:** `L3-GOVERNANCE-CONTRACT.md`, sha256 `b120392cb1389e97d650b2a1106625d8bcd805367d89f6dbddbda9c42472a745`, 173 lines. Candidate sign-off recorded 2027-01-01T03:23:52Z. Draft remains uncommitted/read-only.

**Operator:** ______________________________  **Role:** ______________________________
**Date/time (UTC):** ______________________________

## 1. Scope ratification

- [ ] Approve the scope as drafted: registered repositories/explicit worktree/repository scope listed in a run packet; disposable feature worktrees and fenced writes only; bounded, scoped mutation inside the authorized worktrees.
- [ ] Confirm exclusions: no main/production branch writes, pushes, merges, or releases; no dirty/non-disposable production worktree force reset; no new providers/models/key provisioning/secret access; no full L2 mega-branch merge into master; no live provider call without separate L3 authorization; no board API/CLI mutation beyond an explicitly authorized task workflow.
- [ ] List amendments/exclusions, if any:
  ```
  ____________________________________________________________
  ____________________________________________________________
  ```
- [ ] Confirm scope is conditional on a separate run packet and per-run authorization; scope ratification alone does not authorize execution.

## 2. Ceiling ratification

Candidate ceilings for approval or amendment:

- Hourly: no more than 2 runs / $0.30 aggregate.
- Nightly: no more than 3 runs / $0.45 aggregate.
- Session: $0.50 / 50,000 tokens, hard stop, no rollover.
- Run: $0.15 / 15,000 tokens, hard stop, no rollover.
- Retry: maximum 1 per run; all retries counted inside run/session ceilings.
- Time: 120 s / 300 s timeouts; no silent extension.
- Dispatch: `zero_auto_spawn`; no auto-spawn outside authorization.

- [ ] Approve the candidate ceilings as marked.
- [ ] Amend specific ceilings:
  ```
  Hourly: ______________________________________
  Nightly: ______________________________________
  Session: ______________________________________
  Run: __________________________________________
  ```
- [ ] Confirm hard stops, no automatic overrun/override, no rollover, and measured ledger/quota authority.

## 3. Quota/readiness status

- [ ] Acknowledge the recorded read-only snapshot: 46 ledger entries are the 5 h ending at the ledger max (2026-12-31T18:46:58Z), not the 5 h before the snapshot; labels are calibration/state, not authoritative remaining/reset; calibration is expired and some agy models are `[SYNC NEEDED]`.
- [ ] Acknowledge that authoritative remaining/reset requires a provider quota lookup or quota sync; neither was authorized or performed.
- [ ] Decide (explicit):
  - [ ] Hold; do not authorize a provider lookup/quota sync. L3 remains blocked until quota is measured or the operator accepts a separate documented risk path.
  - [ ] Authorize a separate read-only/no-spend provider lookup or quota sync for the named pools/models, with no dispatch.
- [ ] Confirm no live dispatch occurs while quota is unmeasured.

## 4. Bases and recorded decisions

- [ ] Verify bases/hashes: MPW master `90d5223` = origin/master; STR main `cf8857e` = origin/main; L2D assembly local `78c81c1` on `l2d-v2.2-assembled` from `ac24256`; `ac24256` preserved.
- [ ] Confirm full mega-branch decision: keep unmerged; `origin/work/l2g-patch-verify-mpw` -> `f589ed4`, 14 commits not in master, 65 files / 15,986 insertions, tip `f589ed4` 8/698; separate review/merge only if scheduled.
- [ ] Confirm L2D decision: keep local at `78c81c1`; MPW master `90d5223` and STR main `cf8857e` carry scoped L2d changes; assembly branch is patch artifacts; no push/merge.
- [ ] Confirm no L2D push/merge to main/production and no full mega-branch merge.

## 5. Verification/gates

- [ ] Clean-base results as reported: MPW 8/8 Node, 2/2 Python, CI self-check exit 0; STR typecheck exit 0, adapter 7/7, 356 + 11 = 367; merged STR 363/363 + 11/11.
- [ ] L2D artifacts: MPW 8/698; STR 10/270/10; combined 18/968/10; per-component apply checks on stated clean bases.
- [ ] Confirm no L3 live provider calls; no key values read/logged; no production writes; no commit/push/merge; L3 held.

## 6. Open items/limitations

- [ ] Quota remaining/reset is not authoritative; no provider lookup/quota sync was performed.
- [ ] Full mega-branch and final L2D push/merge decisions are recorded as keep-unmerged/keep-local; no action.
- [ ] No L3 board/task was created; if required, a separate task/authorization workflow must be authorized after ratification.
- [ ] This checklist does not create an L3 execution permit.

## 7. Operator signature

- [ ] I ratify the scope and the ceilings marked above, with amendments/exceptions listed.
- [ ] I do **not** ratify items left unmarked or amended outside this checklist.
- [ ] I understand this is policy ratification only, not L3 run authorization.
- [ ] Provider quota lookup/quota sync: [ ] not authorized  [ ] authorized separately as read-only/no-spend for named pools/models (no dispatch).

**Operator signature:** ______________________________  **Date/time (UTC):** ______________________________

**Reviewer note:** ______________________  **Date/time (UTC):** ______________________________

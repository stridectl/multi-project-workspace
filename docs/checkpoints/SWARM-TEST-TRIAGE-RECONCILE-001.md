# SWARM-TEST-TRIAGE-RECONCILE-001

- Task: reconcile the 2026-12-09 quarantined recovered test suites one at a time
  against current `multi-project-workspace` behavior; promote only fully passing suites.
- Date: 2026-12-10
- Final verification base: `15ba227` (master, synced with `origin/master`). Initial
  triage ran at `482cd9c`; the intervening `15ba227` touches only
  `scripts/swarm-queue-run.mjs` and does not affect these suites.
- Re-verified 2026-12-11 at `6ceaca9` (master, synced with `origin/master`): the
  dispositions below are unchanged. See "Re-verification at `6ceaca9`".
- Handoff: `~/.local/state/curl-ai-bridge/handoffs/codex-2026-12-09-worktree-followup.md`
- Quarantine: `~/.local/state/curl-ai-bridge/active/overnight/quarantine/2026-12-09-recovered-tests/`

## Method

- Each quarantine file was staged into `tests/_triage-<name>.test.mjs` because the
  suites derive the repo root from their own directory; staging under any name in
  `tests/` restores correct path resolution. Each suite ran alone with
  `node --test tests/_triage-<name>.test.mjs`, then the temp copy was removed.
- Every suite that shares a name with a live test was diffed against the live file
  and the live file was run separately (via `node --test`).
- No live test was overwritten, no production code changed, and no quarantine
  file was deleted or modified.
- Temp copies were removed; `git status` is clean.

## Results at final base `15ba227`

| Quarantine suite | Quarantine run | Live counterpart | Live run | Disposition |
| --- | --- | --- | --- | --- |
| `remote-control-sources.test.mjs` | 0 pass / 1 fail (file fails to load) | `tests/remote-control-sources.test.mjs` (`a3a64cb`) | 31 pass / 0 fail | Superseded by reconciled live suite |
| `swarm-preflight.test.mjs` | 43 pass / 2 fail | `tests/swarm-preflight.test.mjs` (`3748b8d`) | 45 pass / 0 fail | Superseded by reconciled live suite |
| `swarm-lease.test.mjs` | 7 pass / 15 fail | `tests/swarm-lease.test.mjs` (`54c6068`) | 22 pass / 0 fail | Superseded by reconciled live suite |
| `swarm-health-summary.test.mjs` | 53 pass / 25 fail | `tests/swarm-health-summary.test.mjs` (`809218f`) | 78 pass / 0 fail | Superseded by reconciled live suite |
| `swarm-health-summary-deliver.test.mjs` | 0 pass / 1 fail (file fails to load) | `tests/swarm-health-summary-deliver.test.mjs` (`f99d852`) | 83 pass / 0 fail | Superseded by reconciled live suite |
| `swarm-overnight-recovered.test.mjs` | 75 pass / 13 fail | `tests/swarm-overnight-supervisor.test.mjs` (`475d6b2`) | 91 pass / 0 fail | Superseded; live suite is a strict test-name superset |
| `case-promotion-evidence-reconcile.test.mjs` | 10 pass / 15 fail | none (live coverage: `tests/case-promotion-evidence.test.mjs` + `tests/case-promotion-evidence-cli.test.mjs`) | 8 pass / 0 fail combined | Retained in quarantine; stale contract |

The five name-matching quarantine copies are the pre-reconciliation snapshots; the
reconciled live files pass fully and remain the promoted artifacts. The two
quarantine files with no direct live counterpart are retired in place below.

## Re-verification at `6ceaca9` (2026-12-11)

Every suite was re-run alone at the current head; counts match the table above and
nothing was changed in `tests/` or production code.

| Suite | Run | Result |
| --- | --- | --- |
| `tests/swarm-preflight.test.mjs` | live | 45 pass / 0 fail |
| `tests/remote-control-sources.test.mjs` | live | 31 pass / 0 fail |
| `tests/swarm-lease.test.mjs` | live | 22 pass / 0 fail |
| `tests/swarm-health-summary.test.mjs` | live | 78 pass / 0 fail |
| `tests/swarm-health-summary-deliver.test.mjs` | live | 83 pass / 0 fail |
| `tests/swarm-overnight-supervisor.test.mjs` | live | 91 pass / 0 fail |
| `tests/case-promotion-evidence.test.mjs` + `-cli` | live | 5 + 3 pass / 0 fail |
| quarantine `remote-control-sources` | staged `_triage-*` | 0 pass / 1 load failure (`readFileSync` from `node:fs/promises`) |
| quarantine `swarm-preflight` | staged `_triage-*` | 43 pass / 2 fail |
| quarantine `swarm-lease` | staged `_triage-*` | 7 pass / 15 fail |
| quarantine `swarm-health-summary` | staged `_triage-*` | 53 pass / 25 fail |
| quarantine `swarm-health-summary-deliver` | staged `_triage-*` | 0 pass / 1 file failure (missing `DEFAULT_NOTIFY_SEND_BIN` import, removed `mock.reset()`) |
| quarantine `swarm-overnight-recovered` | staged `_triage-*` | 75 pass / 13 fail; all 88 test names are present in the 91-name live supervisor suite |
| quarantine `case-promotion-evidence-reconcile` | staged `_triage-*` | 10 pass / 15 fail; 14 `case_assessment_missing:TEST-C-001`, 1 production-`commitMap` assumption |

Staged copies were removed after each run; `git status` is clean.

## Precise failure causes (retained in quarantine)

### `case-promotion-evidence-reconcile.test.mjs` — 10 pass / 15 fail

- 14 of 15 failures share one root cause: `Error: case_assessment_missing:TEST-C-001`
  raised at `apps/api/src/toolchain/dispatch/case-promotion-evidence.js:14` through
  `scripts/case-promotion-evidence-reconcile.mjs:93`. The suite seeds its own SQLite
  fixture (`TEST-C-001`..`TEST-C-004`) and expects the CLI subprocess, selected only by
  `DATABASE_PATH`, to auto-derive assessments. The current contract takes an explicit
  `assessmentMap` and intentionally rejects any selected case without one; this is
  asserted by the live CLI test (`case_assessment_missing:TEST-C-999`).
- The remaining failure (`reports localPresent=true for commits that exist in temp repo`)
  additionally assumes the script's hardcoded production `commitMap` is injectable and
  would match commits generated inside a temporary test repo. It is not injectable.
- Superseded by the reconciled contract tests committed in `564277d`:
  `tests/case-promotion-evidence.test.mjs` (report building/sorting/summaries/markdown)
  and `tests/case-promotion-evidence-cli.test.mjs` (dependency-injected `main`, report
  writing, and rejection of unassessed cases), 8/8 passing.
- Not reconciled: doing so would duplicate the live coverage or require changing the
  production assessment contract, which the plan forbids without a proven regression.

### `swarm-overnight-recovered.test.mjs` — 75 pass / 13 fail

- 10 failures in `resolveTaskQuotaPool` come from a stale helper at line 789,
  `const task = (pinned = null) => ({ taskId: 'T1', pinned })`. Tests call
  `task({ pinned: { quotaPool: 'A' } })`, which double-wraps the pin, so
  `task.pinned.quotaPool` is `undefined` and the function correctly takes the
  auto round-robin branch (`decision: 'auto_round_robin'`) instead of the pinned,
  blocked, or deferred branches the tests expect. The live suite uses
  `pinned: value?.pinned ?? value`.
- 1 failure in the pool ledger (`records the lease fence...`): `recordPoolCall` is
  called without `nowMs`, so it records wall-clock now, while the assertion counts with
  the fixed `NOW = 2026-03-01T12:00:00Z` and a 5-hour window, yielding `0 !== 1`. The
  live suite passes `nowMs: NOW`.
- 1 failure in `writeOvernightReport`: the test expects a nested target
  (`join(dir, 'nested', 'overnight-report.json')`); current behavior always writes
  `join(stateDir, 'overnight-report.json')` and ignores nested input paths. The live
  suite asserts current behavior.
- 1 CLI failure (`dry run on an empty queue...`): the expected `selfImprove` shape
  `{ enabled, staleArchived, lessonsRecorded }` is stale; current output also returns
  `errors: []`, added when child-failure evidence was retained (`0ee1bc5`, `475d6b2`).
- `tests/swarm-overnight-supervisor.test.mjs` contains every test name from the
  recovered suite plus three additional cases (bounded failure reason, evidence-bearing
  lessons, dry-run lesson/malformed-registry behavior), and passes 91/91.

## Cause summaries for the five superseded snapshots

- `remote-control-sources`: fails to load with
  `SyntaxError: The requested module 'node:fs/promises' does not provide an export named 'readFileSync'`;
  the live copy imports from `node:fs` and fixes the `gh`-availability assertion.
- `swarm-preflight`: stale `translatePhrases`/`scanCodebaseMatches` signatures (2 failures);
  live copy uses the current 3-argument translation contract.
- `swarm-lease`: quarantine writes lock files directly under the raw state dir while the
  CLI resolves the legacy state layout, so lock discovery/reclaim/status fail (15 failures);
  live copy resolves `statePaths(...).quotaLedgerDir` and pins `SWARM_STATE_LAYOUT=legacy`.
- `swarm-health-summary`: classification and parsing expectations drifted (e.g. expected
  `CRITICAL`, current `UNKNOWN`; stale status-line and lock/symlink handling), 25 failures;
  live copy matches the current script.
- `swarm-health-summary-deliver`: fails to load/execute because it calls the removed
  `mockExec.mock.reset()` API and omits the `DEFAULT_NOTIFY_SEND_BIN` import; live copy
  uses `mock.resetCalls()` and current notify/dropbox argument shapes.

## Final state

- Promoted artifacts: the five reconciled live suites at their existing paths; the
  overnight coverage at `tests/swarm-overnight-supervisor.test.mjs`; the case-promotion
  contract at `tests/case-promotion-evidence{,-cli}.test.mjs`.
- Retained in quarantine for provenance: all seven original recovered files, unchanged.
- `master` remains clean and synced with `origin/master`; no production behavior change.

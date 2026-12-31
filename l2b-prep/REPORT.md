# L2b-prep Report — Contract Alignment & Dry-Run Gate

Status: L2b-prep complete for the authorized scope. Mock-only schema/gate closure; zero live provider calls, zero real spend, zero production writes. L2b dry-run remains held. Board #525.

Base: `1d44b69` (`work/l2a-cross-repo`), isolated worktree `unified-workspace-l2b-prep`, branch `work/l2b-prep`, commit recorded in board #525 / worktree HEAD after commit.

## What was done

Closed all 8 findings from `l2a/contract-diff.md` in prototype manifest/workflow/policy-gate/report definitions:

- Added `l2b-prep/manifest.json`, `l2b-prep/workflow/cross-repo.json`, `l2b-prep/workflow/dry-run.json`, `l2b-prep/parameters.json`, `l2b-prep/CLOSURE-MATRIX.md`, and `l2b-prep/tests/test_l2b_prep.py`.
- Extended `prototype/schema/manifest.schema.json` with `report_schema`, policy placeholders, and mock provider/keystore/quota fields; extended `prototype/schema/workflow.schema.json` with approval/lease/worktree/console/dry-run fields; added `prototype/schema/run-report.schema.v2.json` with telemetry/audit/rollback/demotion/authorization/lease/worktree requirements.
- Added `prototype/simulator/l2b_gates.py` and wired it into `prototype/simulator/harness.py`: preflight, approval/case-task guards, JSON project leases, base HEAD pinning, heartbeat/expiry/status/allowlist/binding checks, permitted write roots, console/ai-guard/ask-first, worktree integration evidence, provider budget/token/quota/zero-auto-spawn/keystore checks, audit JSONL/provenance, report v2, dry-run/no-write, and low-cap blocking before writes.
- L2b-prep is mock-only. The committed manifest baseline keeps `billing_allowed: false`, mock cost/tokens at zero, and zero_auto_spawn true. The low-cap test uses a temporary mock manifest with a synthetic cost/cap to exercise the ceiling; it does not call a live provider or spend real money.

## Closure matrix

`l2b-prep/CLOSURE-MATRIX.md` maps F1-F8 from `l2a/contract-diff.md` to schema fields, gate checks, test assertions, and residual production/control-plane work. All 8 have prototype schema/gate definitions and mock-only tests.

## Test results (actual)

Commands (with `/home/sunilkr/Code/.venv/bin/python`):
```sh
cd multi-project-workspace-worktrees/unified-workspace-l2b-prep
python -m unittest discover -s prototype/tests -v
python -m unittest discover -s l2a/tests -v
python -m unittest discover -s l2b-prep/tests -v
```

| Suite | Result | Time |
| --- | --- | --- |
| L1 regression | 5/5 OK | 0.883s |
| L2a regression | 7/7 OK | 1.320s |
| L2b-prep gates | 11/11 OK | 1.032s |
| Combined | 23/23 OK | — |

L2b-prep coverage includes:
- happy path: report v2, zero telemetry, 4 provider calls, audit events, lease/worktree evidence, 3/3 commits, clean status, push/remote_merge false, local merge only;
- dry-run/no-write: `disposition: dry_run`, no commits (1/1), clean status, dry-run implement/integrate/measure-skip events, report v2;
- low spend cap: `spend_cap_exceeded` before write, no commits, `provider_budget_check` audit, report v2;
- lease expiry: `lease_expired`, no commits, report v2;
- worktree allowlist violation: `worktree_allowlist_violation`, no commits, report v2;
- write root/missing approval/console action denied: preflight `GateError` codes `write_root_violation`, `approval_required`, `console_action_denied`;
- runtime/zero-auto-spawn/keystore preflight: `invalid_contract`;
- case/task authority true: `invalid_contract`;
- base HEAD stale lease: `base_head_mismatch` direct gate unit;
- report v2 missing telemetry: schema rejection.

## L2b parameters (proposed baseline, not authorization)

`l2b-prep/parameters.json` records: dry-run/no-write first; separate explicit grant for worktree writes; pushes/merges prohibited; session $0.50 / 50,000 tokens; run $0.15 / 15,000 tokens; max 1 retry (2 attempts); 120s step / 300s run; zero_auto_spawn true. The L2b-prep manifest uses the same caps. The L2b dry-run is not authorized and was not run against a live provider.

## Limitations

- This closes prototype schema/gate definitions; production runtime/control-plane wiring (authorization service, lease service, runtime profile compiler, spawner/keystore/quota integration, audit sink, rollback/demotion execution) remains separate.
- No live provider, real quota/spend, keystore read, production worktree, production write, push, or merge. The mock cap test uses synthetic mock cost/cap, not live spend.
- The L2b-prep report v2 is a schema/gate evidence format, not production audit compliance.
- L2b dry-run remains held pending explicit review/grant after this closure.

## Closure

Board #525 closes with the L2b-prep commit, 23/23 tests, the closure matrix, and limitations. No production changes, merges, pushes, provider calls, or spend. L2b dry-run held.

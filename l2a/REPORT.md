# L2a Summary — Cross-Repo Deterministic Validation (co-cli + stridectl)

Status: L2a complete for the authorized scope. Zero live provider calls, zero spend, zero production writes. L2b not started. Board #524.

Date: 2026-12-31
Authorization boundary: L2a only; synthetic/isolated worktrees; co-cli + stridectl as synthetic fixtures; read-only contract diff first; no production repo/plan/database/service/cron/provider changes; no pushes/merges.

Artifacts:
- L2a worktree: `multi-project-workspace-worktrees/unified-workspace-l2a`
- Branch: `work/l2a-cross-repo`; base prototype: `a58e2cb`
- Contract diff: `l2a/contract-diff.md` (read-only; detailed findings/line refs)
- L2a manifest: `l2a/manifest.json`; workflow: `l2a/workflow/cross-repo.json`; tests: `l2a/tests/test_l2a.py`
- Harness changes: `prototype/simulator/harness.py`; L1 workflow branch field: `prototype/workflow/pilot.json`
- L2a runner: `run-l2a.sh`

## Read-only contract diff summary

The detailed diff is in `l2a/contract-diff.md`. Key gaps identified against MPW, stridectl, co-cli, and `.swarm-policy`:

- Authorization/permission/mutation/reversibility: prototype implements without authorizationRef/permissionClass/mutationClass/reversibility/policyVersion; MPW task/work-item/authorization/delegation schemas and `.swarm-policy`/`co-cli`/`stridectl` policy/ask-first/firewall/Stage 1 boundary define these. Lease/case association never imply authorization.
- Lease: MPW project-wide fenced writer lease/allowlist/binding/fencing/heartbeat/expiry/status vs prototype run-scope/per-repo simulation lease. The L2a `lease_repos` is a deterministic guard, not a production writer lease.
- Case/task: MPW case authority is decision-only and `grants_execution_authority: false`; prototype has no case/task/association fields.
- Provider/quota/spend/zero auto-spawn/keystore/billing: prototype has only a non-real mock provider; stridectl README/quota policy, MPW work-item quota/evidence refs, and `.swarm-policy` execution holds define production semantics. No live provider/spend/quota/keystore is represented.
- Worktree/integration: `.swarm-policy` requires global read/isolated write/explicit integration, per-worktree allowlist/base HEAD/status/evidence, and separate commit/push/merge; prototype uses synthetic git worktrees but lacks production allowlist/HEAD/status/evidence/integration gates.
- Console: co-cli ask-first/ai-guard/permitted write roots/governed CLI actions are absent from the prototype.
- Runtime profiles/spawner/keystore/quota/policy: stridectl contract/README/workspace.yaml/quota policy are absent from the prototype.
- Report/audit: MPW work-item evidence/decision/conflict/quota refs and execution ledger lease/fencing/status vs prototype report's execution/verification/disposition/synthetic/real/limitations; no audit/provenance/quota/rollback/demotion/policy version.

Duplicates/ownership: the plan's ownership map remains authoritative; the prototype is an adapter/simulation, not a duplicate production implementation. No production or plan files were modified by the diff.

## L2a simulation

Synthetic pair: `co-cli` and `stridectl` repositories in the isolated worktree, with backend/runtime fixture files. No production worktrees were checked out or written. The workflow has a cross-repo dependency (`stridectl-plan`/`stridectl-implement` depend on `co-cli-implement`), and the stridectl implement acquires leases for both repos (`lease_repos: ["co-cli", "stridectl"]`). Implement branches are derived from idempotency keys; a partial worktree is cleaned before retry. The harness report includes scope: target pair, `live_provider: false`, `production_writes: false`, and `lease_scope: "run-scope simulation"`.

L1 regression: the existing L1 suite still passes after the harness extension (branch-per-key, multi-lease, partial retry cleanup, cross-repo review/integrate, report scope).

## Verification matrix (actual runs)

Commands (recorded with `/home/sunilkr/Code/.venv/bin/python`):
```sh
cd multi-project-workspace-worktrees/unified-workspace-l2a
/home/sunilkr/Code/.venv/bin/python -m unittest discover -s prototype/tests -v
/home/sunilkr/Code/.venv/bin/python -m unittest discover -s l2a/tests -v
```

| Suite | Result | Time |
| --- | --- | --- |
| L1 regression | 5/5 OK | 0.994s |
| L2a cross-repo | 7/7 OK | 1.834s |
| Combined | 12/12 OK | — |

L2a scenario evidence:
| Scenario | Expected | Actual | Result |
| --- | --- | --- | --- |
| `test_cross_repo_happy_path` | success/passed/completed; both markers; 3/3 commits (initial+implement+merge) | same; report scope target pair, live_provider false, production_writes false, run-scope lease | pass |
| `test_cross_repo_lease_conflict` | blocked/pending/open; co-cli 3 commits, stridectl 1; stridectl implement blocked | same; error `lease_conflict` | pass |
| `test_missing_dependency` | blocked/pending/open; co-cli plan blocked; stridectl 1 commit | same; error `plan_blocked` | pass |
| `test_partial_failure_retry` | first failed/partial with no commit; retry succeeds; no duplicate; final 3/3 | first failed/partial, counts 1/1; retry success, final 3/3 | pass |
| `test_idempotent_rerun` | success; commit counts unchanged; implement replay true | same; replay true | pass |
| `test_kill_switch_abort` | blocked/pending/open; 1/1 commits; `kill_switch_active` | same | pass |
| `test_relocation` | success after copied run dir; counts unchanged | same; success | pass |

The L2a happy report includes `scope.target_pair = ["co-cli","stridectl"]`, `scope.live_provider = false`, `scope.production_writes = false`, `scope.lease_scope = "run-scope simulation"`, and `level = L2a-mock-multi-repo`.

L2a commit: recorded in board #524 / worktree HEAD after commit. The L2a report is part of the isolated worktree commit.

## Limitations

- Synthetic fixtures/worktrees and a fake provider; no live provider, quota, spend, keystore, overnight, or production execution.
- The run lease is a run-scope execution guard, not a production project-wide fenced writer lease, authorization, role-lock, or role-lock replacement.
- L2a is deterministic mock multi-repo validation; L2 live/multi-repo production and L3 live/overnight are not evaluated.
- The contract diff identifies gaps but does not modify production contracts or implement canonical production schemas.
- No production worktrees, repos, databases, services, cron jobs, or plan files were changed; no merges/pushes.
- Full cross-OS portability and rollback/demotion under real load are not evaluated.
- The L2a harness is not the production control plane; the prototype/L2a worktree is isolated.

## L2b hold

No L2b was started. L2b requires explicit budget/retry caps and a decision on the contract gaps above. Do not infer live-provider readiness from L2a. Next steps for review: inspect `l2a/contract-diff.md` for schema gaps, then set exact L2b token/spend ceiling, max retries, per-run time/quota caps, and whether dry-run/no-write or writes/merges are in scope (pushes/merges remain separate).

## Closure

Board #524 closed with this worktree commit, test evidence, and limitations. No production changes, merges, pushes, provider calls, or spend. L2b remains held pending explicit caps/approval.

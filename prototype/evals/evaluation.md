# L0/L1 Evaluation — Unified Workspace Prototype

Status: L0 contract/mock and L1 single synthetic repository/local only. L2 multi-repo/worktrees and L3 live/overnight are not evaluated. This is a prototype, not the production control plane.

Scope: T1 control-plane core synthesis; no production changes, merges, pushes, deployments, policy activation, or provider spend.

## Commands and results

Test suite (L0 contract/mock + L1 happy/idempotency/faults/portability):

```sh
cd prototype
/home/sunilkr/Code/.venv/bin/python -m unittest discover -s tests -v
```

Observed: `Ran 5 tests ... OK` (5/5; includes happy path, idempotent rerun, six fault-injection cases, invalid-contract cases, and the copied-tree/temporary-HOME portability smoke).

Harness execution matrix (`/tmp/proto-eval/<fault>/run-report.json`):

| Fault | CLI exit | Execution | Verification | Disposition | Steps |
| --- | ---: | --- | --- | --- | ---: |
| none | 0 | succeeded | passed | completed | 7 |
| missing_dependency | 1 | blocked | pending | open | 2 |
| lease_conflict | 1 | blocked | pending | open | 3 |
| kill_switch | 1 | blocked | pending | open | 3 |
| review_reject | 1 | failed | failed | open | 4 |
| partial_failure | 1 | failed | failed | open | 3 |
| test_fail | 1 | failed | failed | open | 6 |

Idempotency: a second run with the same run dir/run id succeeded, `implement` returned `idempotent_replay: true`, and the fake repository commit count stayed at 3/3.

Portability: `test_portability_copied_tree_temp_home` passes; the copied prototype is run with a temporary `HOME` and alternate cwd, and the harness exits 0 with a successful report.

Invalid contracts: duplicate repository id, absolute `path_hint`, and workflow dependency cycle each raise `ContractError`; the suite does not treat a missing/vacuous case as a pass.

## Evidence

- Manifest SHA-256: `5d314327076b0d7f2abe9c4602773b4716d4e58d57207e7373479224aa3e2172`
- Workflow SHA-256: `2bb1eb7bca5e71ef8c211d75bc962ec09d949e3581682fda48e6f06c1740be69`
- Happy-path report: `/tmp/proto-eval/none/run-report.json` (synthetic; `real_provider: false`).
- Test command path: `/home/sunilkr/Code/.venv/bin/python -m unittest discover -s tests -v`.
- Prototype: isolated worktree `multi-project-workspace-worktrees/unified-workspace-prototype`, branch `work/unified-workspace-prototype`.
- Production repositories/services/databases/cron/providers: unchanged.

## Synthetic vs real

All results are synthetic. The fake provider is non-real; repositories/worktrees are temporary git fixtures; no quota, spend, overnight execution, or live production provider was used. A passing mock proves the contract/harness, not production capability.

## Limitations

- L0/L1 only; no L2 multi-repo/worktree cross-contract evaluation and no L3 live/overnight evaluation.
- The run lease is a run-scope execution guard, not a production role-lock or authorization grant.
- The portability smoke covers copied-tree/cwd/HOME for the prototype, not full cross-OS production portability.
- The prototype does not modify or replace the MPW/agents/entry/co-cli/curl/stridectl contracts.

## Next

1. L2: two or more repositories/worktrees with cross-repo contracts, explicit budget, and evidence.
2. L3: live/overnight only with explicit authorization, quota/spend guards, rollback/demotion, and progressive trust.
3. Production integration: reconcile the prototype manifest/workflow/report contracts with the canonical MPW/agents/entry/co-cli/curl/stridectl designs before any production use.
4. Formal role-lock for direct burn/relay paths remains a separate design; this prototype does not claim it.

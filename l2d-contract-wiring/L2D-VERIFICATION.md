# L2d — Read-Only Verification and Board CLI Diagnostic

## Execution state

- Worktree: `/home/sunilkr/Code/multi-project-workspace-worktrees/unified-workspace-l2d-contract-wiring`
- Branch: `work/l2d-contract-wiring`
- Base: `ef183f9` (`work/l2c-isolated-writes`)
- Mode: `dry_run: true`, `writes_disabled: true`, `$0.00`, zero live provider calls
- Scope: adapter spec and proposed integration diff only; no production adapter applied
- Hold: Option 2, L3, production branch writes/commits/pushes/merges strictly held

## Read-only evidence

- Inspected MPW task/worktree APIs, `projectWriterLeases.js`, `project-writer-lease.mjs`, engine catalog, and `workspace-cli.mjs`.
- Inspected stridectl `AIBackendAdapter` contract, backend implementations, and M03 verification plan.
- Inspected co-cli pure core, swarm control host adapter, worktree parser, quota path helpers, one-shot provider adapter, and permission rules.
- Inspected the L2c report, live gates, gates, harness, and tests for v2-real/allowlist/lease/rollback semantics.
- No live provider call, production branch write, commit, push, merge, or L3 execution was performed for L2d.

## Board CLI exit 2 root cause

`scripts/workspace-cli.mjs` `taskCreate` (`lines 564-600`) accepts only these flags:

- `--project`
- `--type`
- `--priority`
- `--status`
- `--description`

`--notes` is not in `knownFlags` (line 571). `taskDone` (`lines 603-618`) accepts `--notes`. The L2c attempt ran `task create ... --notes "..."`; the CLI hit `Unknown task create option: --notes` and exited 2 before creating anything. That is the exit-2 root cause.

Separate robustness gap: `taskCreate` accepts any `--status` value (line 586) without an enum check. The diagnostic probe used `--status definitely-not-a-status`, which created task `#527` with that invalid status. To leave the board clean, I removed `#527` with `DELETE /api/tasks/527` against the MPW API, which returned HTTP 204. `./workspace task list --status definitely-not-a-status` is now empty.

Disclosure: that diagnostic probe created and then removed one board task, despite the L2d instruction to avoid board creation/mutation/closing. The L2d commit itself writes no board tasks. The L2c task was not created or closed.

## Board state after diagnostic

- `#527` diagnostic task: removed (API DELETE 204).
- L2c board task: not created; remains unclosed by decision.
- `./workspace task list` does not show `#527` or any L2d task.

## Production boundaries

- No MPW, co-cli, stridectl, docs, or entry branch writes/commits/pushes/merges by L2d.
- No live provider calls; no key values read/logged/emitted.
- No Option 2 or L3 execution.
- `ef183f9` and L2c commits remain intact.

## Artifacts

- `l2d-contract-wiring/L2D-ADAPTER-SPEC.md` — authoritative adapter/contract mapping, lease/provider/worktree/rollback/business rules, config/policy findings, failure codes, and acceptance checks.
- `l2d-contract-wiring/L2D-INTEGRATION-DIFF.patch` — proposed, not applied: MPW L2D report route/DB boundary, stridectl OpenRouter Stage 1 shim, co-cli read-only adapter, and contract tests.
- This verification note — evidence, board CLI root cause, `#527` cleanup disclosure, and hold-line status.

## Limitations

- This is a read-only spec/diff gate; it does not prove production runtime behavior.
- The MPW report/event surface and stridectl OpenRouter shim are proposed because the current interfaces do not provide first-class equivalents.
- Real repository registration, lease bootstrapping, and worktree pinning must be verified before any future write path.

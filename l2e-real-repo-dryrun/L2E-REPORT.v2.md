# L2e Real-Repo Disposable Worktree Dry-Run Report v2 (sanitized)

- Run ID: `l2e-real-20261231T211358Z`
- Level: `L2e-real-repo-dry-run`
- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)
- HTTP status: `200`
- Telemetry: 4 calls, 101 prompt / 292 completion / 393 total tokens, $0.0
- Audit: 31 events / 4 `provider_call` / 4 `provider_attempt`
- Caps: $0.5 session / $0.15 run / 50000 session / 15000 run tokens; max 1 retry; 120s step / 300s run; zero_auto_spawn true
- Safety: dry_run true, writes_disabled true, production_writes false, changed_paths [], before/after clean, push/remote_merge/local_merge false
- Real repos: co-cli @c21b051, stridectl @8268066; disposable worktrees removed
- Workspace/policy parsing: stridectl/workspace.yaml parsed; co-cli workspace.yaml absent; .swarm-policy WORKSPACE-POLICY.md/defaults.json read
- Cleanup: disposable worktrees removed; production status lines {"multi-project-workspace": 0, "co-cli": 0, "stridectl": 1, "docs": 0, "entry": 0}; stridectl pre-existing untracked .aider.chat.history.md not a new change
- Limitations: no board CLI/API, no production writes/pushes/merges, no L3; OpenRouter free pricing treated as $0.00

The full machine-readable report is `L2E-REPORT.v2.json`.

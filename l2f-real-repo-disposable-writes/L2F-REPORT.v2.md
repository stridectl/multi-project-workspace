# L2f Real-Repo Disposable Worktree Write & Rollback Report v2 (sanitized)

- Run ID: `l2f-real-20261231T213300Z`
- Level: `L2f-real-repo-disposable-writes`
- Execution/verification/disposition: `succeeded` / `passed` / `completed`
- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)
- HTTP status: `200`
- Telemetry: 4 calls, 101 prompt / 300 completion / 401 total tokens, $0.0, 10966.796636 ms
- Audit: 27 events / 4 `provider_call` / 4 `provider_attempt`
- Caps: $0.5 session / $0.15 run / 50000 session / 15000 run tokens; max 1 retry; 120s step / 300s run; zero_auto_spawn true
- Safety: dry_run false, writes_disabled false inside disposable worktrees, production_writes false, changed_paths ["docs/marker.txt", "runtime/marker.txt"], before/after clean, push/remote_merge/local_merge false
- Real repos: co-cli @c21b051, stridectl @8268066
- Writes: [{"repo_id": "co-cli", "step": "co-cli-implement", "type": "implement", "changed_paths": ["docs/marker.txt"], "commit": "833b75a", "branch": "prototype-implement-fcbc84a68206"}, {"repo_id": "co-cli", "step": "co-cli-integrate", "type": "integrate", "changed_paths": [], "commit": true, "branch": null}, {"repo_id": "stridectl", "step": "stridectl-implement", "type": "implement", "changed_paths": ["runtime/marker.txt"], "commit": "7befd87", "branch": "prototype-implement-8b59e56d5287"}, {"repo_id": "stridectl", "step": "stridectl-integrate", "type": "integrate", "changed_paths": [], "commit": true, "branch": null}]
- Rollback: [{"repo_id": "co-cli", "base_HEAD": "c21b051", "pre_rollback_head": "49b6db3", "dirty_before": false, "clean_after": true, "markers_before": ["docs/marker.txt"], "markers_absent_after": true, "marker_paths_removed": ["docs/marker.txt"], "implement_worktree_removed": true, "implement_branch_removed": true, "audit_event": {"event": "l2f_rollback", "repo_id": "co-cli", "base_HEAD": "c21b051", "pre_rollback_head": "49b6db3", "dirty_before": false, "clean_after": true, "markers_before": ["docs/marker.txt"], "markers_absent_after": true, "marker_paths_removed": ["docs/marker.txt"], "implement_worktree_removed": true, "implement_branch_removed": true, "audit_path": "/home/sunilkr/.local/state/curl-ai-bridge/l2f/real-run/.audit/events.jsonl"}}, {"repo_id": "stridectl", "base_HEAD": "8268066", "pre_rollback_head": "5c3a9d3", "dirty_before": false, "clean_after": true, "markers_before": ["runtime/marker.txt"], "markers_absent_after": true, "marker_paths_removed": ["runtime/marker.txt"], "implement_worktree_removed": true, "implement_branch_removed": true, "audit_event": {"event": "l2f_rollback", "repo_id": "stridectl", "base_HEAD": "8268066", "pre_rollback_head": "5c3a9d3", "dirty_before": false, "clean_after": true, "markers_before": ["runtime/marker.txt"], "markers_absent_after": true, "marker_paths_removed": ["runtime/marker.txt"], "implement_worktree_removed": true, "implement_branch_removed": true, "audit_path": "/home/sunilkr/.local/state/curl-ai-bridge/l2f/real-run/.audit/events.jsonl"}}]
- Cleanup: targets 2, implement worktrees 2, branches 2, total disposable worktrees 4; production status lines {"multi-project-workspace": 0, "co-cli": 0, "stridectl": 1, "docs": 0, "entry": 0}; production_untouched=True
- Negative probe: {"attempted_path": "outside/marker.txt", "error": "worktree_allowlist_violation", "no_write": true, "verified": true}
- Workspace/policy parsing: stridectl/workspace.yaml parsed; co-cli workspace.yaml absent; .swarm-policy WORKSPACE-POLICY.md/defaults.json read
- Limitations: no production writes/pushes/remote merges/board CLI/API, no L3; disposable worktrees removed; stridectl pre-existing untracked .aider.chat.history.md not a new change.

The full machine-readable report is `L2F-REPORT.v2.json`.

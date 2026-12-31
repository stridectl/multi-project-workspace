# L2c Isolated Synthetic Worktree Writes Report v2 (sanitized)

- Run ID: `l2c-real-20261231-2`
- Level: `L2c-isolated-writes`
- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)
- HTTP status: `200`
- Telemetry: 4 calls, 101 prompt / 317 completion / 418 total tokens, $0.00, 10870.955944 ms
- Audit: 4 `provider_call` / 4 `provider_attempt` events, 1:1 with telemetry.calls
- Write roots: `["docs", "runtime"]`; isolation: `isolated-synthetic`; `synthetic_worktrees: true`
- Changed paths: `["docs/marker.txt", "runtime/marker.txt"]`
- Safety: `dry_run: false`, `writes_disabled: false`, `production_writes: false`, `local_merge: true`, `push: false`, `remote_merge: false`
- Worktree before/after: clean; base_HEAD `c784c42`
- Gate tests: happy path 4/4 metered, negative `worktree_allowlist_violation`, rollback-to-base_HEAD — 3 passed
- Commits: `93331d7` intact; this commit archives the verified L2c run
- Limitations: OpenRouter free pricing treated as $0.00; no production repo writes; L3 held

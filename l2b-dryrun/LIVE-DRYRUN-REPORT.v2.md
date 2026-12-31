# L2b Live Dry-Run Report v2 (sanitized)

- Run ID: `l2b-live-20261231T195249Z`
- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)
- HTTP status: `200`
- Recorded telemetry: 2 calls, 123 prompt + 85 completion = 208 total tokens, $0.00, 3501.686573 ms
- Caps: $0.50 session / $0.15 run / 50,000 session / 15,000 run; max 1 retry; 120s step / 300s run; zero_auto_spawn true
- Safety: dry_run true, writes_disabled true, production_writes false, worktree before/after clean, changed_paths [], push/remote_merge/local_merge false
- Audit: 29 events; 4 provider attempts (2 plan, 2 review); recorded provider_call count 2; both review attempts returned HTTP 200 but their telemetry is not counted in telemetry.calls
- Keystore: read-only 0600 lookup; key_present true; no key value recorded
- Commits: `33a57b5` and `dda9f53` intact; this commit archives the sanitized report
- Limitations: OpenRouter free pricing treated as $0.00; review telemetry is not counted; no target-repo writes; L3 held

The full machine-readable report is `LIVE-DRYRUN-REPORT.v2.json`.

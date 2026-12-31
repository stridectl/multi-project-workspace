# L2b Live Dry-Run Report v2 (sanitized)

- Run ID: `l2b-live-20261231T195754Z`
- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)
- HTTP status: `200`
- Telemetry: 4 calls, 86 prompt / 330 completion / 416 total tokens, $0.00, 13887.321234 ms
- Audit: 31 events / 4 `provider_call` / 4 `provider_attempt`; `telemetry.calls == len(provider_call_events)` (4)
- Caps: $0.50 session / $0.15 run / 50,000 session / 15,000 run; max 1 retry; 120s step / 300s run; zero_auto_spawn true
- Safety: dry_run true, writes_disabled true, production_writes false, worktree before/after clean, changed_paths [], push/remote_merge/local_merge false
- Keystore: read-only 0600 lookup; key_present true; no key value recorded
- Commits: `33a57b5`, `dda9f53`, and `df5dbc9` intact; this commit archives the fixed 4-call report
- Limitations: OpenRouter free pricing treated as $0.00; no target-repo writes; L3 held

The full machine-readable report is `LIVE-DRYRUN-REPORT.v2.json`.

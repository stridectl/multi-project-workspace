# L2b Dry-Run Blocked Report v2

Status: BLOCKED / fail-closed. No live provider call was attempted. L2b live execution remains held.

Base: `925acb2` (`work/l2b-prep`)
Worktree: `unified-workspace-l2b-dryrun` (`work/l2b-dry-run`)
Report JSON: `l2b-dryrun/BLOCKED-REPORT.v2.json` (schema-valid against `prototype/schema/run-report.schema.v2.json`)
Report Markdown: `l2b-dryrun/BLOCKED-REPORT.v2.md`

## Evidence

- Keystore: `~/.stridectl/keys.json` is absent.
- Provider keys: `openai`, `anthropic`, `gemini`, `openrouter`, and `groq` are all unset per `stridectl keys list`.
- Live provider call: none.
- Telemetry: 0 tokens, $0.00 USD, 0 calls, 0 ms latency.
- Quota: fail_closed, blocked by `keystore_unavailable`.
- Billing: not allowed; no provider usage or cost data exists.
- Writes: `dry_run: true`, `writes_disabled: true`; zero file diffs, commits, pushes, or merges.
- Git status: clean before evidence generation and clean after the evidence commit; no L3 execution.
- Caps recorded: $0.50 / 50,000 tokens session; $0.15 / 15,000 tokens run; max 1 retry (2 attempts); 120s per step; 300s per run; zero_auto_spawn true.

## Hashes

- Manifest: `1952af9b268f0adcd369fe076fba2d84e5b09bad0c5909a8b6b31ff497b21db6`
- Workflow: `f20cab6386b341d570fceaff6409ab035233835cadffdd8d5f9bca5c28c0adae`
- Report JSON: `eab20dc78458b85a5002947d8203b6ac9b19e8864415288054b578158586c626`

## Limitations

This is a blocked fail-closed artifact, not successful live-provider telemetry. The report schema v2 is the mock/no-call schema; a successful live-provider report would require a separate real-provider schema/gate. No key value is recorded or logged.

## Operator action / re-run condition

Provision a single low-cost provider key out-of-band via `stridectl keys set <provider>` so `~/.stridectl/keys.json` exists with restrictive permissions (0600). Keep all L2b caps unchanged. After keystore verification, re-run the L2b dry-run gate; do not enable writes, commits, merges, or L3 without a separate explicit authorization.

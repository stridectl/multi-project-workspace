# December 2026 Swarm Cadence Plan (`PLAN-2026-12`)

- **Monthly Tier (Weekend Review):** `vibe` (`mistral-vibe`), `copilot` (`github-copilot`), `codex` (`openai-codex`)
- **Weekly Tier (Daily Review, 2 AGY Pools):** `agy-gemini`, `agy-claude-gpt`
- **Daily Tier (Hourly Review, 6 OpenCode Pools):** `opencode-console-opencode`, `opencode-console-google`, `opencode-console-groq`, `opencode-console-nvidia`, `opencode-console-openrouter`, `opencode-console-vercel`
- **Light / Other Tasks:** `cline-free` (`cline`), `colab-gpu` (`colab`), `kaggle-gpu` / `kaggle-tpu` / `kaggle-ai-models` (`kaggle`), `cloudflare-workers-ai`, `nous-hermes-free`, `kilo-gateway`, `local-llama-cpp`

## Week 1 (Dec 1-6): Swarm Reliability & Sibling Routing Hardening (`PLAN-2026-12-W1` -> `agy-gemini`)
- `PLAN-2026-12-W1-D1` (2026-12-01, `opencode-console-opencode`, hourly review): Validate resolveSiblingCli across live queue runs
- `PLAN-2026-12-W1-D2` (2026-12-02, `opencode-console-google`, hourly review): Verify remote-control-poll.mjs 24h dry-run logs before enabling overnight hook
- `PLAN-2026-12-W1-D3` (2026-12-03, `opencode-console-groq`, hourly review): Verify copilot readOnly enforcement & quoted bin overrides in relay
- `PLAN-2026-12-W1-D4` (2026-12-04, `opencode-console-nvidia`, hourly review): Sync /SwarmTracking handoff revisions cleanly
- `PLAN-2026-12-W1-D5` (2026-12-05, `opencode-console-openrouter`, hourly review): Weekend review prep & test gate
- `PLAN-2026-12-W1-D6` (2026-12-06, `opencode-console-vercel`, hourly review): Weekend monthly-tier review (vibe + copilot + codex)

## Week 2 (Dec 7-13): CIR-001 End-to-End Integration & Telemetry (`PLAN-2026-12-W2` -> `agy-claude-gpt`)
- `PLAN-2026-12-W2-D1` (2026-12-07, `opencode-console-google`, hourly review): Wire CIR-001 projection & replay checks into swarm-relay
- `PLAN-2026-12-W2-D2` (2026-12-08, `opencode-console-groq`, hourly review): Audit remaining stall_killed / legacy_exit_failure root causes in live runs
- `PLAN-2026-12-W2-D3` (2026-12-09, `opencode-console-nvidia`, hourly review): Verify progressive-loop historical vs recent failure splitting
- `PLAN-2026-12-W2-D4` (2026-12-10, `opencode-console-openrouter`, hourly review): Harden overnight circuit-breaker & resource-gate recovery
- `PLAN-2026-12-W2-D5` (2026-12-11, `opencode-console-vercel`, hourly review): Run full JS + Python test suites & lint
- `PLAN-2026-12-W2-D6` (2026-12-12, `opencode-console-opencode`, hourly review): Weekend review prep & regression check
- `PLAN-2026-12-W2-D7` (2026-12-13, `opencode-console-google`, hourly review): Weekend monthly-tier review (vibe + copilot + codex)

## Week 3 (Dec 14-20): Cross-Repo Governance & Consolidation (`PLAN-2026-12-W3` -> `agy-gemini`)
- `PLAN-2026-12-W3-D1` (2026-12-14, `opencode-console-groq`, hourly review): Resolve external-root case disc-extroot-0045e9896f (multi-parent-runtime)
- `PLAN-2026-12-W3-D2` (2026-12-15, `opencode-console-nvidia`, hourly review): Resolve external-root case disc-extroot-1baa2abed5 (stridectl)
- `PLAN-2026-12-W3-D3` (2026-12-16, `opencode-console-openrouter`, hourly review): Push curl-ai-bridge (35a4f1b) & sync workspace-schema.mjs
- `PLAN-2026-12-W3-D4` (2026-12-17, `opencode-console-vercel`, hourly review): Clean up untracked stridectl/plan-M03-ADAPTER-VERIFY.md
- `PLAN-2026-12-W3-D5` (2026-12-18, `opencode-console-opencode`, hourly review): Audit cross-repo CI & schema parity
- `PLAN-2026-12-W3-D6` (2026-12-19, `opencode-console-google`, hourly review): Weekend review prep & case-registry check
- `PLAN-2026-12-W3-D7` (2026-12-20, `opencode-console-groq`, hourly review): Weekend monthly-tier review (vibe + copilot + codex)

## Week 4 (Dec 21-31): Release Readiness & Year-End Hygiene (`PLAN-2026-12-W4` -> `agy-claude-gpt`)
- `PLAN-2026-12-W4-D1` (2026-12-21, `opencode-console-nvidia`, hourly review): Run stridectl v0.3.0 release-gate verification (npm_published: false)
- `PLAN-2026-12-W4-D2` (2026-12-22, `opencode-console-openrouter`, hourly review): Run full multi-project-workspace npm test & Python 83/83 suite
- `PLAN-2026-12-W4-D3` (2026-12-23, `opencode-console-vercel`, hourly review): Prune old backups & verify staged disk cleanup on sunilkr-H81
- `PLAN-2026-12-W4-D4` (2026-12-24, `opencode-console-opencode`, hourly review): Verify SQLite PRAGMA integrity_check across all state DBs
- `PLAN-2026-12-W4-D5` (2026-12-25, `opencode-console-google`, hourly review): Draft January 2027 cadence baseline
- `PLAN-2026-12-W4-D6` (2026-12-26, `opencode-console-groq`, hourly review): Weekend review prep & release checklist
- `PLAN-2026-12-W4-D7` (2026-12-27, `opencode-console-nvidia`, hourly review): Weekend monthly-tier review (vibe + copilot + codex) & Dec 28-31 wrap-up

## Review Pipeline & Self-Improvement
- **Every Review (Weekend / Daily / Hourly / Light):** `discover` -> `register` (tasks/cases tracking) -> `plan` -> `build` -> `review` -> `self_improve`.
- **Self-Improving Workflow (`workflows/cadence-review-cycle.json`):** Runs `discover --apply` -> `case-solve --sandbox` -> `schedule --simulate` -> `queue` -> `measure --apply` -> `improve --apply` -> `lessons --apply`.

## Failover Lanes & 1-Hour Rotation
- **Rotation Policy:** `3,600,000 ms` (1 hour) max continuous slice per pool for prompt-cache affinity; quota-unavailable pools are skipped until reset.
- **Lane 1 (Daily, OpenCode 6-Pool Ring):** `opencode-console-opencode` -> `opencode-console-groq` -> `opencode-console-nvidia` -> `opencode-console-openrouter` -> `opencode-console-google` -> `opencode-vercel-ai-gateway` -> `opencode-console-opencode` (with verified intra-pool exception `opencode/deepseek-v4.1-flash-free` -> `opencode/big-pickle`).
- **Lane 2 ($0 / Light Ring):** `cline-free` -> `nous-hermes-free` -> `kilo-gateway` -> `gemini-api-key` -> `cloudflare-workers-ai` -> `cline-free`.
- **Lane 3 (Weekly, AGY Ring):** `agy-gemini` -> `agy-claude-gpt` -> `agy-gemini`.
- **Lane 4 (Monthly Ring):** `mistral-vibe` -> `codex-exec` (`openai-codex`) -> `github-copilot` -> `mistral-vibe`.

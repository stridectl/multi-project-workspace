# AI Backends, Quotas & Remote Boundaries

The workspace manages local GGUF models (`llama-server`), headless CLI providers (`opencode`, `agy`, `gemini-api`), cloud notebooks (Colab 3B, Kaggle 3B), and generic OpenAI-compatible serverless slots behind one registry, resource monitor, and persistent quota ledger.

---

## Model Registry & Starting Local Models

```sh
./workspace local-ai        # start installed 0.5B and 1.5B models within memory limits
./workspace local-ai 0.5b   # start only Qwen2.5-Coder 0.5B (default :8080)
./workspace local-ai 1.5b   # start only Qwen2.5-Coder 1.5B (default :8081)
```

Defaults & overrides:
- Models load from `LOCAL_AI_MODEL_DIR` (`~/.local/share/llama.cpp/models` by default) via `llama-server` on `PATH` (or `LLAMA_SERVER`).
- Default context/threads: `LOCAL_AI_CONTEXT=1024`, `LOCAL_AI_THREADS=2`.
- Default endpoints/ports: `LOCAL_AI_URL` / `LOCAL_AI_0_5B_PORT`, `LOCAL_AI_1_5B_URL` / `LOCAL_AI_1_5B_PORT`.
- Endpoints bind to loopback (`127.0.0.1`) by default.
- Both `local-0.5b` and `local-1.5b` are tagged `resourceGated: true` as on-demand `llama-server` (`llama.cpp`) endpoints (not background Ollama daemons); `./workspace ai doctor` reports them as `[info]` (`on-demand, not running`) when idle and `[ok]` when running.

---

## Local Hardware Resource Gates & Scheduling

Local generation starts only when all monitored host resources are within limits:

1. **Adaptive CPU load threshold**: Starts at `LOCAL_AI_MAX_LOAD` (`1.0`), steps down by `0.1` after 10s of sustained overload, recovers by `0.05` after 30s below threshold (`0.15` hysteresis), clamped to `[LOCAL_AI_MIN_LOAD=0.5, LOCAL_AI_MAX_LOAD=1.0]`.
2. **Available RAM**: `LOCAL_AI_MIN_AVAILABLE_MEMORY_MB` (`1024` MiB for `local-0.5b`, `1792` MiB for `local-1.5b` via `LOCAL_AI_1_5B_MIN_AVAILABLE_MEMORY_MB`), read from Linux `MemAvailable` or OS free memory on macOS/Windows.
3. **Physical disk activity**: At most `LOCAL_AI_MAX_DISK_BUSY_PERCENT` (`30%`) averaged over a minimum 5s `/proc/diskstats` window on Linux.
4. **Post-turn cooldown & timeout**: Shared `LOCAL_AI_TURN_COOLDOWN_MS` (`15000` ms) and `LOCAL_AI_TIMEOUT_MS` (`120000` ms). Generation is refused rather than started unguarded if resource monitoring fails.

Among ready candidates, automatic selection prefers healthy models with fewer failures, lower billing rank, higher headroom, and explicit priority.

---

## CLI & Serverless Backends

### OpenCode & Antigravity Headless CLIs

- **`opencode` / `agy` / `gemini-api`**: Set `OPENCODE_AI_MODEL` (e.g. `opencode/beam-free` or `console-openrouter/openrouter/free`), `AGY_AI_MODEL`, or `GEMINI_API_MODEL` (`gemini-3.8-flash`), and keep auto-select off (`*_AUTO_SELECT=false`) to avoid unintended spend. Prompt cache keys isolate `(effectiveCliModel, agent, effort)` across swaps.
- **Google OAuth (`agy`) vs. Keyring GCP Project API Key (`gemini-api` / `opencode@console-google`)**:
  - **Account-scoped OAuth (`agy`)**: Ties to your Google consumer/Pro subscription across the 3 pools below (`5-hour` session + `7-day` weekly rolling buckets). Usage on `agy` never touches AI Studio / GCP API key limits.
  - **Keyring-Only Gemini API CLI (`gemini-api`, `gemini-api:gcp-project`)**: Calls `gemini-api generate <prompt> --model <model> --stream=false --output-format json` with `GEMINI_API_KEY` stripped from child process environments and zero `--api-key` flags so credentials resolve strictly from the system keyring (`gemini-api whoami` must report `--api-key [keyring]`, verified by `./workspace ai doctor`). Swarm concurrency serializes per GCP project (`gemini-api:gcp-project`, running concurrently alongside `agy:gemini` and `opencode:*`), while SQLite tracks per-model `gemini-api@<model>` RPM/TPM/RPD and `429` ledgers (`GEMINI_API_MAX_REQUESTS_PER_DAY`, `GEMINI_API_MAX_REQUESTS_PER_MINUTE`, `GEMINI_API_MAX_TOKENS_PER_MINUTE`) resetting at midnight **US Pacific Time** (`GEMINI_API_TIMEZONE=America/Los_Angeles`, ~12:30 PM / 1:30 PM IST). The default Free-tier rotation roster is `gemini-3.8-flash`, `gemini-2.5-flash`, `gemini-3.5-flash-lite`, and `gemma-4-31b-it`; `gemini-4-argon` is blocked on `gemini-api` (keep it on Pro `agy` or the opt-in Prepay lane below), and `403 FREE_TIER_VERIFICATION_REQUIRED` surfaces as an explicit diagnostic (`status = 403, code = 'free_tier_verification_required'`).
  - **Opt-In Prepay Tier-1 Escalation (`gemini-api-paid`, `gemini-api-paid:gcp-project`)**: Dormant unless `GEMINI_API_PAID_*` is configured (`hasExplicitGeminiApiPaidConfig`). Because `gemini-api` (`~/.local/bin/gemini-api`) reads `~/.config/gemini-api/config.yaml` from `$HOME` and uses a single OS keyring entry, configure your prepay project in an isolated directory (`HOME=/path/to/paid-home gemini-api configure --no-keyring --user-project <prepay-project>`) and set `GEMINI_API_PAID_CONFIG_HOME=/path/to/paid-home` (`GEMINI_API_PAID_NO_KEYRING` defaults to `true` when `CONFIG_HOME` is set so `HOME` + `--no-keyring` prevents falling back to or overwriting your Free OS keyring). Unlike Free `gemini-api`, `gemini-api-paid` permits `gemini-4-argon` and defaults to Tier 2 (`escalationOnly: true`), so routine swarms exclude it unless `--allow-paid`, `--gemini-api-paid-models`, `--models`, or `GEMINI_API_PAID_ALLOW_SWARM_ESCALATION=true` is requested. Local SQLite (`ai_quota`) enforces depleting `pool` circuit breakers (`GEMINI_API_PAID_MAX_USD` or `GEMINI_API_PAID_PREPAY_BALANCE_USD * GEMINI_API_PAID_SAFETY_RATIO` defaulting to `0.8`, plus optional `GEMINI_API_PAID_MAX_TOKENS`) counting input, output, and thought tokens before GCP billing lag catches up; reconcile or reset after a top-up via `./workspace ai quota sync --reset-paid-pool` (or `--paid-usd-spent` / `--paid-tokens-used`).
  - **Project-scoped API Key (`opencode@console-google`)**: When explicitly configured, swarm concurrency serializes across all `console-google/*` models under one **GCP project** domain (`opencode:console-google`), independent of any `agy` OAuth quota, while SQLite tracks per-model `opencode@console-google/<model>` RPM/TPM/RPD (`OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY`, `OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_MINUTE`, `OPENCODE_AI_GOOGLE_MAX_TOKENS_PER_MINUTE`) and `429` buckets independently—so a `429` or RPD cap on `gemini-3.8-flash` fails over cleanly to Flash/Flash-Lite/Gemma siblings (`gemini-3.5-flash-lite`, `gemma-4-31b-it`) in the same project. Daily RPD and learned `429` caps reset at midnight **US Pacific Time** (`OPENCODE_AI_GOOGLE_TIMEZONE=America/Los_Angeles`). Restrict API keys to the Generative Language / Gemini API, and run any second API-key runner in a separate GCP project to avoid shared project `429` collisions.
- **Antigravity (`agy`) 3 Weekly + 5-Hour Session Quota Pools**: Antigravity splits capacity across three shared pools (`agyQuotaPoolForScope`), combining weekly caps with renewable 5-hour session windows (`AGY_AI_SESSION_HOURS=5`):
  1. **`agy@gemini`** — Gemini 3.x / 2.5 Flash & Pro / Hydrogen models (`AGY_AI_GEMINI_MAX_REQUESTS_PER_5H`, `AGY_AI_GEMINI_MAX_TOKENS_PER_5H`, `AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK`, `AGY_AI_GEMINI_MAX_TOKENS_PER_WEEK`).
  2. **`agy@claude-gpt`** — Claude Sonnet/Opus (`claude-opus-5-5-medium`, `claude-sonnet-5-5-medium`) and GPT/O-series models (`AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H`, `AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_5H`, `AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK`, `AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_WEEK`).
  3. **`agy@gemini-4-argon`** — Gemini 4 Argon reasoning models (`AGY_AI_ARGON_MAX_REQUESTS_PER_5H`, `AGY_AI_ARGON_MAX_TOKENS_PER_5H`, `AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK`, `AGY_AI_ARGON_MAX_TOKENS_PER_WEEK`).
  Models inside the same pool share one persisted 5h/weekly bucket and `429` cooldown, while parallel swarm workers can run across all 3 AGY pools (`agy:gemini`, `agy:claude-gpt`, `agy:gemini-4-argon`) concurrently without domain collisions (`AGY_AI_MODELS` / `--agy-models`).
- **Model rotation (`scripts/rotate-model.mjs`)**: Supports `--backend opencode` (rotates across the 4+1 OpenCode providers), `--backend agy` (rotates across the 3 AGY pools in round-robin order including `claude-opus-5-5-medium`, or pin one via `--pool gemini|claude-gpt|gemini-4-argon`), and `--backend gemini-api` (rotates across the Free-tier `gemini-api` roster and updates `GEMINI_API_MODEL`).
- **Quota telemetry CLI (`./workspace ai quota`)**: Inspect calibrated per-pool 5h/weekly remaining headroom (`status`), check for expired or stale calibrations (`audit`), view arbitrage & rotation recommendations (`recommend`), or sync live Antigravity `Models & Quota` percentages and reset timers into SQLite (`sync --gemini-weekly ... --gemini-weekly-reset ... --gemini-5h ...`).
- **Discovery cache**: `GET /api/models/opencode` (`?refresh=1`) runs `opencode models` with a TTL cache (`OPENCODE_AI_DISCOVERY_TIMEOUT_MS=15000`, `OPENCODE_AI_DISCOVERY_TTL_MS=600000`, persisted to `OPENCODE_AI_ROSTER_CACHE_FILE` / `apps/api/data/opencode-roster-cache.json`) for offline resilience; Antigravity model discovery uses `AGY_AI_DISCOVERY_TIMEOUT_MS=15000`, `AGY_AI_DISCOVERY_TTL_MS=600000`, and `AGY_AI_ROSTER_CACHE_FILE` (`apps/api/data/agy-roster-cache.json`).

### Ollama & Serverless Slots (`OLLAMA_AI_*` / `SERVERLESS_AI_SLOTS` / `SERVERLESS_AI_URL`)

- **Ollama (`OLLAMA_AI_URL` / `OLLAMA_AI_MODEL`)**: Configure an Ollama endpoint via `OLLAMA_AI_URL` (e.g. `https://ollama.com/api`), `OLLAMA_AI_MODEL`, optional `OLLAMA_API_KEY`, `OLLAMA_AI_AUTO_SELECT=false`, `OLLAMA_AI_TIMEOUT_MS=120000`, `OLLAMA_AI_MAX_REQUESTS_PER_DAY=20`, and `OLLAMA_AI_BILLING`.

- Configure one slot via `SERVERLESS_AI_URL`, `SERVERLESS_AI_MODEL`, `SERVERLESS_AI_API_KEY`, `SERVERLESS_AI_TIMEOUT_MS`, `SERVERLESS_AI_MAX_REQUESTS_PER_DAY`, `SERVERLESS_AI_AUTO_SELECT`, `SERVERLESS_AI_SUPPORTS_JSON_MODE`, `SERVERLESS_AI_CHAT_PATH` (`/v1/chat/completions`), and `SERVERLESS_AI_HEALTH_PATH` (`/v1/models`).
- Configure multiple independent slots via `SERVERLESS_AI_SLOTS` (JSON array with `id`, `url`, `apiModel`, `apiKeyEnv`, `limits`, `billing`, `priority`, `autoSelect`, `supportsJsonMode`, etc.). HTTP `429` responses preserve upstream `Retry-After` delays.

---

## Quota Profiles, Swarm Pool Scheduling & Fallback

- **Daily, 5-Hour, Compute-Second & Weekly caps**: Set `COLAB_AI_MAX_REQUESTS_PER_DAY`, `COLAB_AI_MAX_COMPUTE_SECONDS_PER_SESSION`, `COLAB_AI_MAX_COMPUTE_SECONDS_PER_DAY`, `KAGGLE_AI_MAX_REQUESTS_PER_DAY`, `KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_WEEK`, `KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_DAY`, `OPENCODE_AI_MAX_REQUESTS_PER_DAY`, `AGY_AI_MAX_REQUESTS_PER_5H`, `AGY_AI_MAX_REQUESTS_PER_WEEK`, and per-pool 5-hour/weekly limits (`AGY_AI_GEMINI_MAX_REQUESTS_PER_5H`, `AGY_AI_GEMINI_MAX_TOKENS_PER_5H`, `AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK`, `AGY_AI_GEMINI_MAX_TOKENS_PER_WEEK`, `AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H`, `AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_5H`, `AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK`, `AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_WEEK`, `AGY_AI_ARGON_MAX_REQUESTS_PER_5H`, `AGY_AI_ARGON_MAX_TOKENS_PER_5H`, `AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK`, `AGY_AI_ARGON_MAX_TOKENS_PER_WEEK`, etc.; persisted in SQLite `ai_quota`).
- **Universal Prompt Cache & Audit**: Control cross-backend prompt caching with `AI_PROMPT_CACHE`, `AI_PROMPT_CACHE_TTL_MS`, and `AI_PROMPT_CACHE_MAX_ENTRIES`, and write structured request/response audit logs via `AI_AUDIT_DIR` (or `AGY_AI_AUDIT_DIR` / `COLAB_AI_AUDIT_DIR`).
### Swarm pool scheduling

The quota-aware relay (`scripts/swarm-relay.mjs`, `scripts/swarm-overnight.mjs`, and `scripts/swarm-quota-ring.mjs`) schedules at the **provider-pool level**, not by individual model alias and not by monthly/weekly quota tier:

- **Availability-first admission:** every registered pool in the selected roster can take a turn when its provider is available, its actual quota/budget admission passes, the task role is supported, and it is not in backoff. Real provider limits, `429` cooldowns, billing circuit breakers, and explicit paid-lane restrictions still apply.
- **Distinct-pool round-robin:** the next turn starts after the last selected pool. Multiple model aliases mapped to the same quota pool count as one scheduling slot, so aliases cannot crowd out other pools.
- **60-second default handoff:** `POOL_HANDOFF_DELAY_MS` is the relay default and `SWARM_POOL_HANDOFF_MS` overrides it. The relay inserts this delay after the previous child exits and before the next pool turn begins. It is an idle pause, not an active execution slice or a minimum task runtime.
- **Soft window and graceful ceiling:** the default `300s` (`5-minute`) soft window is advisory, not the hard process timeout for a single child. The `MAX_POOL_TURN_MS = 15 minutes` deadline requests `SIGTERM`; if the process group does not exit within five seconds, the runner sends `SIGKILL`. This is an absolute ceiling, not a target or required runtime.
- **Recovery re-entry:** quota/provider observations are refreshed before each turn. A pool skipped for temporary unavailability or cooldown can rejoin once refreshed admission permits it.
- **Failure handling:** a failed pool is put into backoff and yields to the next normal round-robin turn. The relay does not create an inline cross-pool fallback chain for that failure; eligible same-pool/model retry behavior remains separate.
- **Restart continuity:** the last selected pool is persisted with relay ring state and supplied to the next selection so rotation can continue after a relay restart.
- **Overnight runner:** `scripts/swarm-overnight.mjs` uses the last pool from prior ticks and the configured tick interval / `SWARM_POOL_HANDOFF_MS` for its handoff cadence; its task timeout is independently bounded by the runner's configured execution limits.

This policy removes synthetic monthly/weekly **scheduler priority tiers**. It does not erase quota-window metadata or limits: monthly, weekly, daily, session, request, token, and billing limits remain enforced as admission constraints. Nor does it redefine the separate `agentBus` per-provider concurrency gate.

### Generic API fallback (separate from relay rotation)
- **Rich profiles (`AI_QUOTA_PROFILES`)**: JSON object keyed by model id mapping to limiter arrays (`unit`: `requests | tokens | compute_seconds | usd_micros`, `limit`, `window`: `second | minute | hour | session | day | week | month | none`, `reset`: `rolling | fixed | pool`, optional `timezone`, `windowMs` / `hours`).
- **Billing categories**: `free`, `payg`, `subscription` (`AI_BILLING_CATEGORIES` or per-backend `*_AI_BILLING`). Ordering metadata only — never bypasses quotas. HTTP `402` trips a `billing-cooldown` circuit breaker (6h default).
- **Observation & Reservations**: Pre-dispatch `modelBudget.reserve` prevents concurrent over-spend; `observe429` records `observed-requests`, `observed-429`, and `observed-cooldown` rows across restarts; silent zero-usage responses incur conservative token estimates.
- **Fallback chain (`AI_FALLBACK_CHAIN`)**: This is a separate generic API request-routing feature, not the swarm relay's pool-turn scheduler. It uses a `>`-separated fallback order (e.g. `opencode>agy>colab-3b>local-1.5b>local-0.5b`) triggered only on `429`, `503`, `504`, or `gpu_unavailable` (set `AI_FALLBACK_ALLOW_SESSIONS=true` to allow failover on session-bound calls).

---

## Colab & Kaggle Backends

### Colab 3B

- Uses reusable session `COLAB_AI_SESSION` (`workspace-qwen`), checking `colab status` before bootstrapping `scripts/colab_model_server.py`.
- `COLAB_AI_REQUIRE_GPU=true` fails fast (`503`, `code: "gpu_unavailable"`) on CPU runtimes; `COLAB_AI_GPUS` (default `T4`) controls capacity fallback order.
- Set `COLAB_AI_AUDIT_DIR` (`0600` JSON audit files) to log CLI requests/responses. Release idle GPU sessions afterward:

```sh
./workspace colab status
./workspace colab stop [session]
```

- An interactive notebook lives at [../notebooks/colab-qwen-coder-free-tier.ipynb](../notebooks/colab-qwen-coder-free-tier.ipynb) with optional Drive checkpointing ([../scripts/colab_checkpoint.py](../scripts/colab_checkpoint.py)) and Kaggle dataset publishing ([../scripts/colab_publish_kaggle.py](../scripts/colab_publish_kaggle.py)).

### Kaggle 3B Batch Runner

- Explicit finite private kernel submission via [../scripts/kaggle_run.py](../scripts/kaggle_run.py) (`KAGGLE_AI_TIMEOUT_MS`, `KAGGLE_AI_POLL_INTERVAL_SECONDS=30`, manifests in `KAGGLE_AI_MANIFEST_DIR`).
- Override `KAGGLE_AI_KERNEL_ID` (`--kernel-id`) and `KAGGLE_AI_DATASET_HANDLE` (`--dataset-handle`) via `.env` or CLI flags so any account can submit its own Kaggle kernel and private model dataset without modifying tracked files.
- Notebook templates live at [../notebooks/kaggle-qwen-coder.ipynb](../notebooks/kaggle-qwen-coder.ipynb) and [../notebooks/kaggle-prepare-qwen-dataset.ipynb](../notebooks/kaggle-prepare-qwen-dataset.ipynb).
- Cleanup is best-effort (`KAGGLE_AI_CANCEL_FALLBACK=delete` deletes the private kernel if queued cancellation is unsupported).

### Remote Execution Boundaries

- **Interactive Colab is human-driven.** Do not add unattended polling daemons or Drive/Kaggle Dataset request-response mailboxes.
- **Automated remote work is finite Kaggle batch** or an explicitly compliant endpoint (`COLAB_AI_URL` / paid plan / Enterprise / self-managed host).

---

## Diagnostics (`./workspace ai doctor`)

Run `./workspace ai doctor` before debugging AI issues:
- `--strict`: exit non-zero when errors are found.
- `--json`: machine-readable output.
- `--offline` / `--no-probe`: skip endpoint and CLI probes while validating Node, SQLite writability, quota profiles, serverless slots, and safety flags.

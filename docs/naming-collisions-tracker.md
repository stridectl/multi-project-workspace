# Naming-collisions tracker (progressive program)

Living registry for naming-collision discovery→fix cycles. Mental models:
MM-NAMING-AXES (current-state taxonomy) + MM-NAMING-SYSTEM (target format:
separate native axis names, labeled flat form, noname classification) in
`~/.local/state/curl-ai-bridge/active/mental-models/`. Full audit evidence:
`~/Code/tmp/opencode/naming-collisions-2026-12-16.md` (local scratch summary).

Status key: DONE (merged+pushed) · DISPOSITIONED (deliberate keep, documented) ·
DEFERRED (larger cycle scoped) · OPEN.

## Done

| Item | Commit(s) |
|---|---|
| Pool canonicalization at source (agents router/scheduler/subscriptions/evergreen/probe) | agents bf027ad, 5db9446, 89fccae |
| Boundary normalization (swarm status, agents-page LEGACY, recent_ticks, translation targets, co-cli swarm_control, entry/swarm counters) | agents d17161d; mpw 911e3e9, a4cb009, 2544c97; co-cli e0772f3 |
| Env contract v3 bindings + v4 default flip; pin honoring (dashboardState, agents) | mpw e4241ff→95fe0b6, f159b50, 9043c01; agents 485e976, 79c5144, d8251ca |
| Env .env.local precedence; provider-key aliases declared; WORKSPACE_ENV_KEY declared | mpw d2c2247, 9425cb0 |
| Kill-switch unification (agents checks, sdk gate, entry display) | agents 62cedc7; mpw a86c7aa; entry 1aa495f |
| Dispatcher: pinnedQuotaPoolOf explicit-only, quotaPoolOf axis-clean, labeled compositeKey + dual-read, labeled routingKey, gateway widening closed | mpw 63b7e3b, 77b9df3, 571a973 |
| Quota-ring/relay tuple-aware canonicalization; mapTargetToPool exact-ified | mpw 9e19d85 |
| Limit-layer misses visible (_misses); per-pool aggregator; evergreen truthful cli/model stamp | agents 62c63f8 |
| Status vocab: priority unified consumer-side, exit_0 not ok, board queries todo, session fallbacks, promoted/wishlist gates, TICK_FAILURE_STATUSES single-source, tick status:ok, warn/warning alias | mpw 9ce5dbf; entry 9c53174; agents e88052e |
| Identity keys: lease-store normalization, jobId charset, schedule entityKind/entityId, poolUsage composite match, evergreen pool-scoped paths, pool-state injective filenames, stridectl sessionId validation, co-cli hashed session keys + model: cooldown keys, entry lock in state dir | mpw 6e2adeb; agents 51a3bdb; stridectl 7c1ae08; co-cli d34df81; entry afc0a80 |
| Native/byok: dead native_models_only deleted, nous exact-match, BYOK pool-wide cooling, stridectl AuthStatus.source provenance, BackendId single-source, installer guard un-shadowed | agents 7991d14; mpw fc2613c (readiness); co-cli ba17a68; stridectl bb27d50, 68b9ebd |
| Curl bridge: provider axis registry-grammar (cli_profile separate), fallback recording | curl-ai-bridge 07ea429 |
| Host/ports: ~/.local/bin/env→path-prepend.sh, co-cli.sh→co-cli-launch, bridge 8090, co-cli frontend 5174 + backend PORT env, systemd sources in entry/systemd, .swarm-policy committed (local, no remote) | host ops; curl f42c537; co-cli a674eb1; entry 88a86a1; .swarm-policy b4ca2a8 |
| Live-state migrations: sessions registry axes/pools (×2 copies), evergreen cooldown keys, pool-state canonical keys, pi-free.json retired, scheduler-state script filtering by reader | state backups *.bak-naming*-20261216 |
| Agents state-path resolver (20 files) | agents 2327b99 |

## Dispositioned (deliberate keeps)

| Item | Disposition |
|---|---|
| modelBudget ledger ids (agy@gemini, opencode@console-google/<model>, gemini-api:gcp-project) | Subsystem-native persisted keys; external joins bridged (quota-ring mapTargetToPool). MM-NAMING-SYSTEM invariant. |
| Distinct-binding legacy pool names (opencode-vercel-ai-gateway, opencode-console-google, cline-free, kilo-gateway, graphn-ai, local-llama-cpp) | Distinct quotas/bindings; never merge into canonicals they don't bind to (#317). |
| Co-cli chat pools (opencode-zen, vercel-mcp, openrouter-byok) | Native chat model-selection names, not swarm quota pools. |
| Stridectl ProviderId keystore vocabulary (gemini/openrouter/...) | BYOK-keystore namespace, distinct from workspace provider axis. |
| Conserve classification | Deliberately retired; budgets always conserve=false (tests assert). Parameter retained for compat. |
| Central-store historic cli/model rows | Writers fixed; history is analytics record, true values unrecoverable. Left intact. |
| Live routingPolicy kept-legacy refs (kilo-gateway→migrated, agy-argon, opencode-console-google) | Visible non-canonical by design until those bindings get canonicals. |

## Deferred (scoped larger cycles)

| Item | Scope needed |
|---|---|
| Queue kind-prefix guard | DONE via swarm w3: assertQueueNativeTask rejects disc- taskIds on write (queue_task_id_kind_collision), discover sync maps disc- candidates to discovery registry; existing disc-* files readable. Full filename namespacing (58-file migration) still deferred. |
| Central-store composite PK (cli, session_id) | DONE: PK (session_id, cli) + in-place migration in init_db + labeled FTS keys (agents 4145233); live DB migrated with 706 rows preserved. Interim guard superseded by coexistence semantics. |
| Systemd drift gate | DONE: check-systemd-units exits 1 on drift as a self-check step (warn-only retired after drift-free baseline). |
| Per-cli session TTL wiring | DONE via swarm w1: CLI_TTL_MS table in session-health.js (curl/noname rest+remote-execution 1h, default 7d). |
| Provider env-key semantic convergence | GEMINI_API_KEY strip semantics (mpw keyring-only), OPENCODE_AI_API_KEY readers (core_tick hand-parse), bridge GEMINI_MODEL naming. Aliases declared; semantics per consumer remain. |
| Agents hardcoded state paths beyond migrated constants | orch_cli/registry_view own resolvers already honor DIR/ROOT; remaining sites are function-local defaults covered by pool_state resolver. |
| Systemd installed-vs-repo diff in CI | Warn-only check added (check-systemd-units); failing gate needs a drift-free baseline decision first. |
| Branch-prose convention | `<repo>:<branch>` in handoffs/docs by convention; same-SHA alias pruning needs explicit go-ahead per cluster. |

## Forward plan (pre-registered 2026-12-16, board #473)

No further naming implementation until its phase below is activated. Per-phase
gate (all phases): board task in_progress -> isolated worktree (swarm worker,
disjoint allowlist, no worker push) -> center diff review vs allowlist ->
repo gate (mpw `CI=true ./workspace self-check` exit 0 before push; agents
unittest discover + pytest evergreen; stridectl `npm test` + typecheck;
curl-bridge `node scripts/test-all.mjs`) -> FF-merge + push -> tracker row
updated + board done with SHA. Persisted-key/state migrations require a
`.bak-naming-*` backup and dual-read or reader-canonicalization first.
Entry poll (`swarm-tick-notify`) is frozen until Boundary-4 flip is verified.

| Phase | Scope | Repos | Key risk / gate |
|---|---|---|---|
| 0. Flip verification | 17:37 flip outcome, first execute ticks, self-heal checks (scheduler-state script entry gone, snapshot keys canonical) | entry, mpw | Automation outcome; abort report-only path stays intact |
| 1. Final discovery sweep (read-only) | Un-audited classes: JSON/SQLite field names (`quotaPool`/`pool`/`pool_id`, `status`/`state`), CLI flags/subcommands parity, log/event prefixes, state-tree directory naming, duplicate `/api/swarm/*` doors (4100 vs 4097), model-string parsing divergences (stridectl adapters) | all | Deliverable is a collision table only; no code |
| 2. Queue filename namespacing | Kind-disjoint queue filenames: inventory live files by kind, choose subdirs vs enforced prefixes, dual-read migration with backup, reader sweep (readQueue, discover sync, queue-run, dashboards) | mpw + live state | Off-peak; rollback = backups; equivalence = same task set before/after |
| 3. Provider env-key semantics | Per-consumer decision table (mpw keyring strip stays; stridectl keystore names stay BYOK; bridge GEMINI_MODEL alias read); code only where read-side aliasing is safe | mpw, stridectl, curl-bridge, co-cli | No persisted-key renames; contract aliases already declared |
| 4. Systemd completeness | Promote installed swarm-overnight/health units + drop-ins into entry/systemd; retire/reconcile mpw docs/systemd drafts | entry, mpw | check-systemd-units covers every installed swarm unit |
| 5. Field/flag convergence | From Phase 1 findings: canonical field names at producers (pool, status), dual-read at consumers, CLI flag parity (`--pool`/`--quota-pool`/`--gateway`) | all | One schema/format at a time; goldens updated deliberately |
| 6. Conventions & prune | `<repo>:<branch>` prose convention in AGENTS.md; same-SHA alias branch prune per cluster with explicit list; new-dispatch worktree home frozen to `<repo>/.worktrees/` | workspace docs | Branch deletion needs per-cluster go-ahead; no remote deletes |
| 7. Close-out | Full gates all repos; tracker rows all DONE/DISPOSITIONED; MM-NAMING-AXES marked superseded-by-SYSTEM; #466 closure proposal | workspace | Lifecycle-closure six gates evidenced per phase above |

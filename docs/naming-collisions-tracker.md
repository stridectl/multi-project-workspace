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

## Expanded sweep (~/Code beyond the 6 repos, board #474, 2026-12-16)

Rule (MM-NAMING-SYSTEM): progressive/gradual only — dual-read (canonical +
legacy accepted) + writers emit canonical; retire legacy spellings only after
readers-verified completion; persisted keys migrate with `.bak-naming-*`
backups + rollback. No big-bang renames.

### Dotdir configs (auditor ses_d8231bc6, verified by center)

| # | Collision | Severity | Backward-compatible fix |
|---|---|---|---|
| D1 | Dispatch skill prose: retired `pi-free`, invented `free-cli-opencode`, `llama-local`, direct `codex exec -s danger-full-access -C ~/Code` bypassing `codex-worktree` | LIVE (instruction) | Docs-only prose fix to canonical bindings + governed launcher (zero code risk) |
| D2 | `swarm-cli.sh` wakeup watches `~/.hermes/findings` (nonexistent, silent skip); real findings live in `Code/.hermes/findings` | LIVE | Dual-watch both trees, label hits by tree (`hermes[Code]`); retire HOME expectation only after a producer exists |
| D3 | `Code/.codex/` README-only dir registered by codex-adapter as workspace `kind:'config'` (false verified) | LIVE | Adapter reports `kind:'docs'` unless `config.toml` present; README header "not CODEX_HOME" |
| D4 | `.opencode` agent ids defined twice (json block + md frontmatter), divergent permission sets; `explore`/`general`/`swarm-*` = 3 names, 1 role | LIVE | Add json-only allows to md files, verify resolved dump, delete json `agents` block (md sole source); drift-check until removal |
| D5 | `*/.hermes/*` deny globs block legitimate `Code/.hermes/{findings,plans}` reads | LIVE | Narrow: allow-read Code findings/plans before broad deny |
| D6 | co-cli split-brain: backend CONFIG_DIR `Code/.co-cli` vs sessions hardcoded `~/.co-cli` | LIVE | Dual-read sessions (workspace first, home fallback read-only), write workspace only, backup first |
| D7 | `.swarm-policy` launchers not on PATH; toolchain manifest probes retired `co-cli.sh`, omits `opencode` | DEFINED | PATH symlinks (additive); manifest `cli:` alias field; dual-probe one cycle then retire baseline manifest |

Verified clean: no model/provider/plugin keys in `Code/.opencode`; single
`SKILL.md` workspace-wide; `Code/.codex/` has no config keys.

### Stray worktrees + session leaks (auditor ses_d8231bc6-3, read-only census)

| Item | Evidence | Disposition |
|---|---|---|
| `wt-linked-worktree-hooks-20261212` (mpw) | clean, patch-equivalent merged (`1110641`), `git cherry -` | governed `worktree remove` + branch delete (separate approval) |
| `agents-pr-scheduler-…-20261212` | clean, all 4 commits cherry `-`, equivalents on main; remote branch live | same + remote branch delete (governed) |
| `mpw-wish-protocol-doc` | clean, UNIQUE 25-line docs commit `ec8b7f1`, never pushed | cherry-pick onto master first, then remove — never delete as-is |
| hermes store | 351 sessions; 122 across 111 dead `implementer-*` cwds; auto-archive/prune coded but OFF (config unset) | `hermes sessions archive` dead ids (reversible); optionally enable `auto_archive` (governed config change) |
| opencode store | 399 sessions, 0 archived; 1 dead daily-burn session + 3 dead `worktree` rows; 353 sessions rooted at `/home` (launch-cwd cause) | delete the 1 dead session via own CLI; fix launchers to pass worktree cwd; no bulk delete |
| pi store | 52 files; 2 dead daily-burn dirs (1 file each) | archive-move to backup tar (no pi delete CLI) |
| agy store | 229 conversations; ~16 dead-cwd | `agy conversations clean` scoped to dead URIs |
| codex store | 30 rollouts persist; launcher lacks `--ephemeral` | add `--ephemeral` to governed launcher (policy edit); retention decision separate |
| central self-validation copy | 105 rows, old single-column PK schema, retired `pi-free` clis | re-schema to `(session_id, cli)` or retire copy; dual-read `core-<cli>-*` ids until readers-verified |
| swarm registry | 7 empty `sessionId` (name = de-facto key); dead opencode/codex pins | axis-qualified `{cli, sessionId}` dual-read; classify empties `noname:…`; drop dead pins after export |
| Cross-store id shapes | bare `ses_*`, `local-*`, bare UUIDs ambiguous without `cli` field (C1-C3) | writers emit labeled `cli=<v>\|session=<v>`; readers dual-read legacy until readback-verified, then retire |

### Expanded phases (activate in order, each with the standard gate)

| Phase | Scope | Compatibility rule |
|---|---|---|
| E1. Instruction/docs (zero-risk) | Skill prose D1, README headers D3, tracker rows — DONE 2026-12-16 (skill canonicalized + governed codex launcher; `Code/.codex/README` + new `Code/.hermes/README` disambiguation headers) | Prose only; no behavior change |
| E2. Dual-read code paths | D2 dual-watch, D3 adapter honesty, D6 co-cli sessions, D7 manifest aliases | Legacy input accepted; canonical preferred; legacy visible in output |
| E3. Single-source config | D4 agent dedup, D5 permission narrowing | Resolved-dump equivalence before/after |
| E4. Governed cleanup | Stray worktrees (patch-equivalent first, unique docs cherry-picked), dead session residue via each tool's own CLI | Archive-before-delete; backups; per-tool CLI only |
| E5. Identity migration | Labeled session composites, central selfval re-schema, swarm registry tuple ids, codex `--ephemeral` | Dual-read → readback verify → retire legacy spellings |
| E6. Archive/root disposition | Per-area dispositions below (archive auditor ses_d8231bc7, complete) | Frozen stays frozen; nothing revived without dual-read review |

### Archive / root areas (live / frozen / scratch)

| Area | Class | Disposition |
|---|---|---|
| `archive/curl-ai-bridge-migration-backups/bd39ee85-…/` | Frozen but LIVE-READ by installed `swarm-overnight` + `swarm-health-summary` units (`SWARM_MIGRATION_*_ROOT`) | Leave frozen; retire systemd pointers only after migration verified + Phase 4 installs units from `entry/systemd/`. Never edit snapshot contents (pre-canonical pool spellings are historical evidence; v4 dual-read aliases cover replay) |
| Rest of `archive/` (`.co-cli-backups`, `.co-cli`, `co-cli-sandbox`, quarantine, evidence) | Frozen | Leave frozen. Latent risk only via co-cli `backup_dir()` default → fix in live co-cli (E2): point default at actually-used `co-cli/.co-cli-backups`, dual-read both, then retire |
| `work/` vs `co-cli/work` | LIVE split-brain (systemd backend default `Code/work`+config; cron `COCLI_WORK_DIR=co-cli/work`) | E2: converge to one canonical home (`co-cli/work` favored by evidence), explicit env in unit, dual-read `active_folder` both configs, retire loser after verification |
| `p2p-folder-chat/` | Dormant standalone prototype, zero live refs, internally namespaced | Leave dormant; no migration. If integrated: keep `tier`→`group` naming |
| `docs/gemini-lessons.md` | Frozen export; live register authoritative (`AGENTS.md:169` pointer) | Leave frozen; regenerate on re-export, never hand-edit |
| `tmp/opencode/` | Active scratch by policy; no live-code readers | Promote cited evidence first (`naming-collisions-2026-12-16.md` cited by tracker, `boundary4-accept-record-2026-12-16.md`) to tracked docs, then prune cycle (`.bak` configs, crontab snapshots, unapplied `swarm-cli-canon.patch`) |
| `.scratchpad/self_validate_workers.py` | Scratch with live side effects; pattern `cli=model=pool` (textbook pre-MM defect) | Retire after extraction: land axis-clean version in agents tests, then delete scratchpad |
| Root `setup.py` | Obsolete co-cli V12.1 GENERATOR aimed at live `co-cli/` (regresses port 5174, non-standalone opencode) — latent HIGH | Retire: rename + DO-NOT-RUN banner or delete (highest-priority root file; no readers, dual-read N/A) |
| Root `vercel-projects.json` | Misnamed: captured API error, not a registry | Rename `vercel-projects.error-20261213.json` or delete |
| Root `package-lock.json` | Orphan (no root `package.json`) | Retire |
| Root `investigate.py`, `Code.code-workspace`, `.env.local` | Harmless scratch / empty placeholder in loader slot #2 | Leave frozen (lowest priority); `.env.local` removal optional |

Generic-word overlaps (`tier`/`quota`/`session`/`sandbox`/`archive` across
p2p/co-cli/scratchpad) are subsystem-native and sanctioned — no migration.

Entry poll remains frozen until Boundary-4 flip verified (Phase 0 above).

## CLI audit (2026-12-16, user-requested; live PATH census + 3 auditors)

### Toolchain manifest vs reality (.swarm-policy/toolchain, snapshot 2026-12-12)

Source of truth today is `toolchain-manifest-corrected.json` (47 tools,
verifier default `verify-tools.py:14`); baseline `toolchain-manifest.json`
(45 tools) differs only by filename + caveat wording, same
`manifest_version 1.0.0` — **C1 duality HIGH**. Current scripts cannot
reproduce the corrected manifest (C2: `co-cli-launch` entries not derivable
from probe lists; `build-manifest.py` discards `local_bin_entries`).

| Finding | Evidence | Fix (dual-read sequence) |
|---|---|---|
| `opencode` (core cli) absent from manifest + probes; `~/.opencode/bin` in only 1 of 4 PATH profiles → false missing | corrected passim; `inventory-tools.sh:10`; `path-profiles.json:94` | Add `opencode,opencode2,kiro-cli,ai-ask,co-cli-launch,vibe-acp,vibe-app-server,path-prepend.sh,env.fish` probes dual-cycle; capture under `interactive_login` profile or source `~/.bashrc` |
| No `cli` axis field in manifest or schema; tool name ≠ cli value would corrupt pool identity (`colab/kaggle→noname:cli:remote-execution`, `gemini-api→noname:cli:api-sdk`, 3 hermes wrappers→`hermes`) | schema `toolchain-manifest.schema.json:13,22`; v4 bindings | Additive optional `cli:` per tool from v4 `poolBindings`; old readers ignore unknown fields |
| Version drift: `vibe` 3.2.2→3.2.3, `@openai/codex` 0.177.0→0.177.4, `@openai/codex-linux-x64` lags its own package, host uv 0.13.14→0.13.15; 13 live tools unprobed (`codex,pi,hermes*,agy,copilot,fx*,git,llama*`) | corrected tool entries; live census | Regenerate (`.bak-naming-*` first) + `--version` probes; verifier report-only version compare for path tools as additive step |
| Retired `co-cli.sh` still probed (silent skip); `env.fish`/`path-prepend.sh` post-snapshot renames unrecorded | `inventory-tools.sh:10`, `inspect-wrappers.sh:10,30` | Dual-probe one cycle, then remove `co-cli.sh` probes after verify green |
| Duplicate version surfaces ×3 (`tools[]` / `npm_global_packages` / `uv_distributions` / `host{}`), unconstrained tool-name grammar, split verdicts (`codex` presence-only vs pkg version) | corrected:31-82,134-600; schema:8,13 | Schema tightening LAST as separate cycle (bump const + `$id`); no code consumer reads baseline filename — retirement safe once corrected-only reads evidenced |
| Two divergent inventories: TC manifest (only `verify-tools.py` reads it) vs mpw live discovery (`ai-cli-discovery.js` probes 15 incl missing claude/cline) | `verify-tools.py:14`; `apps/api/src/routes/tools.js:20-37` | TC stays host-inventory; mpw doctor remains live-scan authority; cross-link in docs, do not merge |

### Workspace CLI surfaces (swarm / workspace / stridectl / co-cli / entry)

Entrypoints: `swarm` → `entry/swarm` → `mpw/scripts/swarm-cli.sh` (~45 verbs;
`core|scale-gate` delegate to agents `core.py`); `./workspace` →
`scripts/workspace-cli.mjs` (no PATH binary; help is a subset of dispatch —
`self-check|bootstrap|ai quota|harvest|task create|done|list` hidden);
`stridectl` (+ alias `stride`, same dist) → Ink TUI default on bare run;
`co-cli` = THREE doors: `/usr/bin/co-cli` Tauri GUI (ignores `--help`, hangs
probes), `co-cli-launch` wrapper (backend :4097 + GUI, takes no flags),
backend HTTP :4097 (+ `co.py` web door :5174).

| # | Collision | Evidence | Fix (dual-read first) |
|---|---|---|---|
| W1 | `--pool` vs `--quota-pool` per subcommand; wrong spelling silently swallowed (`startsWith("--") continue`) | `swarm-cli.sh:329,341`; `swarm-queue-run.mjs:249`; `swarm-overnight.mjs:377` | Canonical `--quota-pool` everywhere; accept `--pool` legacy (quota-pool wins, stderr warn); fail-loud unknown flags in swarm children (pattern exists `workspace-cli.mjs:482`) |
| W2 | `--model` = model everywhere except `swarm remote` where it means lane; `--gateway` flag does not exist anywhere | `remote-gpu-cli.mjs:186,237` vs `local-llama-cli.mjs:96` | `remote`: `--lane` canonical, `--model` deprecated alias + warn; docs state no `--gateway` flag (axis is contract-only) |
| W3 | `--version` absent on swarm (exit 1) + workspace (exit 2); only stridectl has it | `swarm-cli.sh:798`; `workspace-cli.mjs:1256`; `stridectl/src/index.tsx:223` | Additive first-arg `--version` (contract schema + git sha / version const), exit 0 |
| W4 | `/api/swarm/*` implemented THREE times (:4100 canonical SDK, :4097 co-cli re-impl with CLI fallback + `/action` mutations, :3001 `swarmLive.js` duplicates) — same path, different payload/mutation per port | `swarm-sdk server.mjs:251-459`; `co_backend.py:627-692`; `swarmLive.js:119-187` | Phase A: :4097 read handlers thin-proxy to :4100 (keep `source` field); Phase B: dual-route `/action` + `/stop|/resume` until desktop migrates; document :3001-only routes |
| W5 | Verb overloads: `doctor` (swarm's mutates refs via `git fetch`!), `status` ×3 scopes, `run` ×3, `ask` ×2 flags sets, `session` ×4 stores, `env` + unreachable second `case 'env'` in workspace-cli | `swarm-cli.sh:495-549`; `workspace-cli.mjs:1009` vs `:1239` | Docs spelling table canonical; remove dead case after `workspace-env.mjs` parity check; help omissions fixed (`relocate|health`, hidden workspace verbs) |
| W6 | Mutation spellings mixed: `--execute` vs `--apply`/`--dry-run` vs `--simulate` vs immediate-mutate; wrong spelling silently stays dry-run | `swarm-lesson-sync.mjs:119-121`; `swarm-relay.mjs:1247` | Fail-loud unknown flags (W1 fix covers); canonical pairing table in docs |
| W7 | `co-cli --help` hangs agent probes in GUI loop; port docs drift 5173 vs code 5174; 3 version spellings | `/usr/bin/co-cli` probe; `co.py:46`; `co-cli/AGENTS.md:2` | `co-cli-launch --help` prints three-door map exit 0; docs port → code truth |
| W8 | Broken `ai-ask` PATH symlink (target missing); stray 11 MB `.new.tar.gz` in `~/.local/bin` | `ls -l ~/.local/bin/ai-ask`; relay uses `swarm-direct --provider ai-ask-*` internally | Delete/repair symlink (nothing resolves it); remove stray tarball |
| W9 | `swarm self-check` unknown (only `swarm core self-check` = agents scope ≠ `./workspace self-check` gate) | `workspace-cli.mjs:1124`; `core.py:693` | Verb alias `swarm self-check` → `core self-check`, documented scope |

Non-findings (keep subsystem-native, do NOT unify): stridectl `ProviderId`
keystore vocabulary, co-cli chat-pool names, `--provider` direct-endpoint set
in `swarm direct` (dual-read `--endpoint` alias only).

### Executor CLI invocation surfaces (mpw 5 builder surfaces + agents builders)

Corrections to the original brief: mpw location adapters register only 8 CLIs
(no pi/aider/fx adapter files; binary probing is separate in
`ai-cli-discovery.js`); agents `src/adapters/*.py` are mostly read-only
hygiene auditors — real invocation lives in `evergreen.py`/`pool_probe.py`/
`core.py`; mpw builders span `cli-commands.js` (legacy dispatcher),
`headless-cli-adapters.js` (not wired into dispatch), `swarm-relay.mjs`
`buildSiblingCommand`, `modelClient.js`, `session-handoff.js`. Same CLI,
opposite behavior by entrypoint is the systemic pattern (resume, model,
sandbox, standalone all diverge per builder).

| # | Divergence | Evidence | Fix (dual-read first) |
|---|---|---|---|
| X1 HIGH | opencode `--standalone` omitted by modelClient + stridectl builders → attaches to background/Desktop service, violates governed-launcher rule | `modelClient.js:1038`; `stridectl backends.ts:73-80` vs dispatcher `cli-commands.js:164` | Writers emit `run --standalone` canonical everywhere; placement dual-accept is free (global flag) |
| X2 HIGH | codex writable = bare `exec` in relay/evergreen/co-cli/stridectl → inherits machine `danger-full-access`; only pool_probe pins `-s read-only`; governed launcher forces `workspace-write` | `swarm-relay.mjs:939`; `codex-worktree:19` | Emit canonical `--sandbox workspace-write` (or launcher) for writable; bare accepted only behind explicit opt-in |
| X3 HIGH | cline dispatcher always `--yolo` (no read-only mode) vs relay `--plan` RO; cline binary ABSENT → mpw dispatch spawns ENOENT (k5 ring preset rostered) | `cli-commands.js:168`; `swarm-relay.mjs:937`; v4 routes cline pool→pi | Add readOnly to dispatcher cline (default `--plan`); binary-absent fail-closed already correct canonically |
| X4 HIGH | vibe relay write uses `--trust` (workdir trust ≠ tool approval) vs headless `--auto-approve` gated on verified sandbox | `swarm-relay.mjs:938`; `headless-cli-adapters.js:113-124` | Relay emits `--auto-approve` only with sandbox evidence (reuse headless gate); `--trust` additive |
| X5 HIGH | hermes relay inserts `--model` before `-z`; top-level help lists only `-m`; agents builders never pass model (config-side) | `swarm-relay.mjs:926,950`; `cli-commands.js:178` | Canonicalize writers to `-m`; bounded live probe to confirm `--model` dual-accept |
| X6 HIGH | fx evergreen emits bare `fx <prompt>` (interactive) vs `fx ask …` headless builder — TTY-skipped in unattended contexts | `evergreen.py:570,598-603`; `adapters/fx.py:36-57` | Evergreen emits `fx ask` shape via existing builder |
| X7 MED | Single letters mean different things per CLI: `-p` prompt (agy/vibe/copilot/pi) vs profile (codex); `-m` model vs message (aider); `-s` session/sandbox/skills/silent/stop | help-verified per CLI | Per-CLI validators only; prefer long forms in new writers; never cross-CLI pattern-copy |
| X8 MED | Resume availability differs per builder for same CLI (relay resumes only opencode; agents-core resumes agy only, silently drops hermes/opencode prev-id) | `swarm-relay.mjs:928`; `core.py:204-232` | Builders accept `resumeSessionId` + emit native flag; never silently drop |
| X9 MED | Ephemeral exists (`codex --ephemeral`, `pi --no-session`, `fx --no-save`) but ZERO programmatic builders emit it — probes pollute stores | skill prose only (`SKILL.md:51`) | Emit in probe/one-shot builders where supported (E5) |
| X10 MED | help-verify substring checks vs built argv mismatch (hermes spec `[--oneshot…]` vs built `[-z,-m]`; vibe `--prompt` vs `-p`; agy `--print` passes on `-p`) | `cli-commands.js:26-49,194-202` | Alias groups (`-p\|--print`, `-m\|--model`, `-s\|--session`) + assert built argv ⊆ help |
| X11 HIGH (avail) | `GEMINI_API_KEY` semantics: mpw strips→keyring vs co-cli env vs bridge requires vs stridectl keystore; `OPENCODE_API_KEY`≡`OPENCODE_AI_API_KEY` dual-read only in agents hand-parse; bridge `GEMINI_MODEL` vs mpw `GEMINI_API_MODEL` | `modelClient.js:184`; v4 `:148-153` (tracker Phase 3) | Per-consumer dual-read (keyring OR env when keyring configured); aliases already in contract |
| X12 MED | Child-env scoping ×5 models (mpw whitelist vs co-cli any-`*_API_KEY` vs stridectl full env vs relay passthrough) | `cli-commands.js:220-248`; `opencode_serve.py:27`; `backends.ts:506` | Converge on per-CLI allowlist with named passthrough; log env names during dual-run |

Dead names (referenced, binary absent or never invoked): `claude`/`gemini`
CLI binaries (adapter/probe/preset only, fail-closed everywhere — pool routes
to agy/pi), `cline` (above), `kilo` binary (no census entry; dispatcher/relay
reference it), `goose` (stridectl-only, throws), `hermes-acp`/`hermes-agent`/
`vibe-acp`/`vibe-app-server`/`fx.bin`/`llama`/`llama-serve` (present, zero
live-code invocations; `llama-serve-guarded` systemd-only), `kiro-cli`
(present, zero references), retired `co-cli.sh` probe. Present-but-unregistered
session stores: opencode (data dir mis-kinded `cache`), agy conversations,
copilot sessions; no location adapter for pi/aider/fx/kilo/gemini-api.

CLI audit complete (parts 1-3). Batch 1 fixes landed in `30b1c0e` (D2/D3/W1/W3);
X1-X12 + W2/W4-W9 + toolchain probe/retire sequence remain as phased dual-read
work under E2/E5. Entry poll remains frozen until Boundary-4 flip verified.

### CLI-audit fix batches landed 2026-12-16 (all pushed, gates green)

| Batch | SHA(s) | Content | Gate |
|---|---|---|---|
| mpw batch1 | `30b1c0e` | D2 wakeup dual-watch, D3 codex-adapter honesty, W3 `swarm --version`, W1 checkpoint `--quota-pool` dual-read | self-check 0 |
| mpw batch2 | `7453a10`, `407d067` | X1 modelClient `--standalone`; X2 relay codex `workspace-write` pin; X3 cline `--plan` default; X4 vibe `--auto-approve`; X5 hermes `-m`; X8 copilot `--model` emit; X10 help-verify alias groups | self-check 0 |
| agents | `0b88a02` | X6 fx `ask` shape (TTY skip dropped), X2 evergreen codex pin, X15 aider `--yes-always` | 2738 unittest + 22 pytest |
| stridectl | `a2dae9d` | X1 opencode backend `--standalone` | 344 tests + typecheck |
| co-cli | `d0d8e62` (checkpoint `b6caa91`) | D6 sessions dual-read: workspace `sessions_file()` primary, home fallback read-only, writes migrate; `~/.co-cli/sessions.json.bak-naming-20261216` taken; firewall grant+checkpoint flow followed; backend not restarted (GUI-owned; dual-reads on next start) | smoke 42 OK + ai-verify OK + /health |

Remaining CLI-audit work (phased, dual-read first): W2 `--lane` alias, W4
`/api/swarm/*` convergence, W5 dead `env` case + help omissions, W6 fail-loud
flags, W7 co-cli `--help` door map, W8 ai-ask symlink, X7 letter validators,
X9 ephemeral emission, X11 env-key per-consumer dual-read (Phase 3), X13-X25
residuals, toolchain dual-probe/regenerate/retire cycle, E3 agent dedup,
E4 governed stray/dead-session cleanup, E5 session-identity migration.

### Round 2 (2026-12-16, swarm-dispatched waves; all pushed unless noted)

| Item | SHA(s) | Notes |
|---|---|---|
| W2 `--lane` alias + W8 ai-ask symlink | mpw `4883c96` | `--model/-m` deprecated dual-read in `swarm remote`; broken `~/.local/bin/ai-ask` symlink unlinked |
| W1 wish-doc cherry-pick (w1) | mpw `6496207` | `ec8b7f1` preserved onto master (+25 lines); stray worktree+branch then removed |
| X25 session-store registration (w3) | mpw `3bc3f09` | opencode dual-emit cache+sessions; agy conversations; copilot sessions |
| W5 dead-env-case port (w5; hermes attempt lost to a worktree reset, redone by opencode) | mpw `5c03535` | set/get/encrypt ported to workspace-env.mjs (masking preserved); `env list --env` keeps former dead behavior reachable; help omissions + dup status fixed |
| X13+X24 relay resume/bare-fallback (w6) | mpw `0642c67` | native resume per sibling, unsupported warned, codex `exec resume` shape |
| Phase-2 queue namespacing Phase 1 (w9 + center goldens) | mpw `ea8c953`, `a0064cd`, `f36d7f8` (lane-artifact cleanup), `8e55504` | `task-<id>.json` dual-read + on-write migration; disc bare forever; **design: auditor option (b)** — Phase 2 live migration (quiesced, sha-manifest) + Phase 3 retire-legacy-read still pending |
| X16 model emission (w4; pi attempt aborted, redone by opencode) | agents `5bcbbb1` | aider pool_probe + pi/fx evergreen emit configured model; residual: pool_probe aider still `--yes` abbreviation |
| Axis-clean self-validation port (w2; pi aborted, redone by opencode) | agents `502a292` | `src/self_validation.py` + 17 tests; `.scratchpad/` deleted after merge |
| E5-agents composite decoders (w7; pi aborted, redone by opencode) | agents `5dd2b58` | `parse_session_key`/`normalize_session_key` dual-read; wired index_session + record_session_exit |
| Toolchain dual-probe + cli field (w8 hermes) | .swarm-policy `bc9b74f` + `e8b5d11` (LOCAL ONLY — repo has no remote) | probes incl opencode/kiro-cli/co-cli-launch (co-cli.sh kept dual); 18 additive `cli:` entries; schema optional |
| **CORRECTION: codex `--ephemeral` does not exist in codex-cli 0.177.4** | .swarm-policy `e8b5d11` | Executor-audit help claim was wrong (verified `codex exec --help` + `codex --help`: no flag). Launcher change reverted with explanatory comment; rollouts persist until a supporting version. Skill template's `codex exec --ephemeral` example is likewise broken on this version |
| X9 ephemeral probes (w12; codex attempt died on missing SUBQ_API_KEY in governed env, redispatched via agy) | pending | pi --no-session + fx --no-save (probes only); codex excluded per correction above |
| X11 env dual-read (w10 mpw, w11 bridge) | pending | gemini-api strip-only-when-keyring; OPENCODE_API_KEY alias; bridge GEMINI_API_MODEL alias |
| E4 center cleanups (user-approved) | — | Removed: mpw linked-hooks stray, wish stray, agents PR stray **+ remote pr branch deleted**; root `setup.py`→`co-cli-v12-generator.py.txt` (+banner), `vercel-projects.json`→`.error-20261213.json`, orphan `package-lock.json`; hermes: 126 dead-cwd sessions archived (per-exact-cwd, live workers excluded); opencode: 9 dead sessions deleted via CLI; pi: 5 dead dirs tarred (`tmp/opencode/pi-dead-sessions-20261216.tar.gz`) + removed; agy: 19 dead conversations deleted (11.2 MB) |

Worker reliability note (2026-12-16): pi workers aborted 3/3 (`This operation was aborted`, no output) — pi slices redispatched via opencode succeeded; hermes w5 lost commits to a worktree reset (redone via opencode); codex via governed launcher lacks SUBQ_API_KEY in this env. Prefer opencode/hermes pools for unattended slices until pi/codex paths are re-verified.

### Round 3 (2026-12-16 afternoon waves w10–w14 + center items)

| Item | SHA(s) | Notes |
|---|---|---|
| X11 mpw env dual-read (w10; worker staged, commit denied by its lane policy — center committed) | mpw `793d953` | GEMINI_API_KEY stripped only for isolated-config lanes; OPENCODE_API_KEY alias under canonical |
| X11 bridge GEMINI_API_MODEL alias (w11 hermes) | bridge `47157c9` | GEMINI_MODEL wins, alias fallback, fail-closed; doctor names supplying var without leaking values |
| X9 ephemeral probes (w12; codex died on SUBQ_API_KEY, redone via agy) | agents `4a89b00`+`8094474`+`a706a84` | pi --no-session, fx --no-save (resume wins); **worker-added LIVE_POOL_SPECS stripped at center review** (new live pools are a separate decision; builders kept) |
| E5 registry tuple identity, code side (w13) | mpw `ce8078a` | `registrySessionKey`/`findRegistrySession` tuple-prefer, bare fallback, empty ids never match; live JSON state migration NOT done (governed, pending) |
| W6-lite fail-loud flags (w14 hermes) | mpw `5b75f69` | relay/queue-run/overnight reject unknown flags exit 2 (`--help` first; queue-run strict only as main, lenient on import); verified live on all three |
| W7 co-cli door map (center, checkpoint `6541d1e`) | co-cli `5692bae` + host `~/.local/bin/co-cli-launch` | launcher `--help` exits 0 with three-door map (was: falls through to GUI-hang binary); docs port 5173→5174 truth |
| W4 verdict | co-cli `c06ba21` | Phase A verified already landed: all six read routes HTTP-first to :4100 with consistent `source` labels. **Phase B landed 2026-12-16**: dual-route `/stop|/resume` + desktop migration, `/action` shim retained (board #475) |
| Central selfval copy re-schema (center) | state `.bak-naming-20261216` | 105 rows preserved, composite PK + labeled FTS rebuilt; historical cli values untouched |
| Phase-2 live migration timing | decision 2026-12-16 | **Deferred to tomorrow off-peak** (user decision) — not flip night. Phase-1 dual-read code is live; on-write migration renames gradually meanwhile |

### Round 4 (2026-12-16 evening; naming-adjacent close-outs, all pushed)

| Item | SHA(s) | Notes |
|---|---|---|
| Unified cadence | entry `21be3a2` | one 5-min `swarm-cadence.timer` replaces the overlapping overnight (5 min via drop-in) + core-tick (15 min); core phased from last success; live switch 18:35 with unit backup |
| systemd units reconciliation | mpw `72122a2`, entry `73206f7`, agents `bf505bf`+`56bebd1` | `swarm core units-audit` (read-only); 10 in_sync / 0 drift / 2 documented drop-in overrides; DRAFT header = deployment marker; publication placeholders classified |
| Door-map / proxy audit + fixes | mpw `d7f0b96` audit, co-cli `131ed11` F1, mpw `9f531b4` F7, co-cli `bf59348` F4, mpw `621803c` F2 | F1 single backend origin (`VITE_COCLI_BACKEND_URL`); F7 `swarm next --json`; F4 port-owner shutdown + launcher versioned in `scripts/`; F2 `/swarm` proxied to :4100 |
| Stale board rows reconciled | board #333-#339, #340, #344, #345 | Verified delivered (module + dedicated suite; 35/35 and 13/13 green). No acceptance criteria were on record - reopen with specifics if behavior is missing |

Still remaining: Phase-2 live migration (tomorrow, quiesced) + Phase-3 retire-legacy-read; E3 `.opencode` agent dedup (supervised host config); swarm-registry live JSON tuple migration (governed state op; board #477 armed 2026-12-17 10:30); toolchain regenerate + baseline retire cycle; X7 letter-validator docs; X22 resolver single-source (low); central selfval copy re-schema (governed state); board #474 close-out after Phase-2/3.

# STRIDECTL-M03-ADAPTER-VERIFY — Implementation Plan

- **Queue task:** `STRIDECTL-M03-ADAPTER-VERIFY` (`P1`, `costTier: daily`, plan job `j1`)
- **Target repository:** `/home/sunilkr/Code/stridectl` (package `@stridectl/cli`, branch `main`)
- **Plan version:** `swarm-plan-v1`
- **Date:** `2026-11-29`
- **Pre-state anchors:**
  - `stridectl` `HEAD` = `98ac672` (`docs(community): STRIDECTL-MILESTONE-02 ...`), clean tree
  - `multi-project-workspace` `HEAD` = `588f177`, clean tree except pre-existing untracked `apps/api/data/agy-roster-cache.json`
- **Budget:** `$0.00` in default offline mode (no network, no inference). Live mode is explicitly opt-in and quota-gated.

## 1. Scope Definition (assumption made explicit)

The milestone is named only in the queue: `STRIDECTL-M03-ADAPTER-VERIFY` (cf. the `STRIDECTL-M03-PLAN` fixture in `apps/api/test/swarm-handoff-fixes.test.js`). There is no written M03 definition in either repo, so this plan defines it as:

> **M03 — Adapter Verification:** make the existing `AIBackendAdapter` conformance claims reproducible on demand and in CI, detect native-CLI contract drift, and replace the hand-written "7/7 offline tests PASS" compatibility matrix with machine-generated evidence.

Out of scope for this task: new backends (Aider/Claude Code/Gemini CLI), live inference benchmarking, npm publication, and fixing any drift that requires a product decision. Those are follow-up tasks produced by the report.

### Evidence gathered during planning (read-only, $0)

| Backend | Installed here | Version | Declared exec contract | Native CLI support observed |
|---|---|---|---|---|
| OpenCode | yes (`~/.opencode/bin/opencode`) | `v2.4.2` | `run --format json [--model m] <prompt>` | `opencode run --help` lists `--format choice (default, json)` and `--model`; contract **matches** |
| Codex | yes (`~/.nvm/.../bin/codex`) | `codex-cli 0.172.0` | `exec --json [--model m] <prompt>` | `codex exec --help` lists `--json` (JSONL) and `--model`; contract **matches** |
| Goose | **no** (not on `PATH`, no `~/.stridectl/bin/goose`) | — | `run --text <prompt>` | unverifiable locally; must be reported as `skip`, never silently `pass` |

This is exactly the failure mode the task exists to catch: the repo's matrix claims all three are verified, but one backend is absent and no command can re-prove the other two.

## 2. Problem

1. Adapter conformance lives inside one 640-line test file (`test/stridectl.test.mjs`) that mixes Stages 1–6. Contributors cannot run "is my adapter correct?" without reading the whole suite.
2. `docs/CO_CLI_ARCHITECTURE.md` asserts "Implemented & verified offline … 7/7 offline tests PASS" as prose. Nothing regenerates that claim, and the test count is already stale.
3. `buildExecArgs` is private to `BACKEND_SPECS`, so the argv contract (`run --format json`, `exec --json`, `run --text`) cannot be asserted independently of spawning.
4. `stridectl doctor --json` reports discovery + auth only; it does not report streaming/error/timeout/lifecycle conformance.
5. There is no drift detector: if a native CLI renames `--format json`, StrideCtl fails at runtime instead of at verification time.
6. There is no honest "not installed" state in the matrix; missing backends are indistinguishable from verified ones.

## 3. Proposed Design

Add a first-class, deterministic verification harness and CLI command.

### 3.1 `src/adapters/verify.ts` (new)

Pure, dependency-light module exporting:

```ts
export type VerifyMode = "offline" | "probe" | "smoke";
export type CheckStatus = "pass" | "fail" | "skip";

export interface AdapterCheck {
  id: string;                 // e.g. "exec_args", "stream_normalization"
  status: CheckStatus;
  detail: string;
  evidence?: Record<string, unknown>; // versions, argv, event types, codes — never secrets
}

export interface BackendVerification {
  backendId: BackendId;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  source: "sandbox" | "path" | "none";
  checks: AdapterCheck[];
  status: "pass" | "fail" | "skip";
}

export interface AdapterVerificationReport {
  schema: "adapter-verify-v1";
  generatedAt: string;
  stridectlVersion: string;
  mode: VerifyMode;
  backends: BackendVerification[];
  summary: { pass: number; fail: number; skip: number };
}

export async function verifyBackend(id, opts): Promise<BackendVerification>;
export async function verifyAllBackends(opts): Promise<AdapterVerificationReport>;
```

`opts`: `{ homeDir?, env?, mode?, timeoutMs?, backendIds?, now? }`.

### 3.2 Check set (offline, deterministic)

Each check runs for **every** backend using a generated shim binary in a temp `HOME`, so results do not depend on what is installed:

| # | Check id | Assertion |
|---|---|---|
| 1 | `contract` | adapter exposes `id`, `discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate` |
| 2 | `discovery` | `discover()` returns matching id, boolean `installed`, `source ∈ {sandbox,path,none}`, non-empty capability list; missing binary ⇒ `installed:false`, check `skip` not `fail` |
| 3 | `auth_delegation` | `delegated === true`; indicators are names only; output never contains `sk-`, `Bearer `, or a sentinel env value |
| 4 | `prepare` | profile paths are under `~/.stridectl/profiles/<ws>/<backend>/` and match the documented filename |
| 5 | `exec_args` | shim records argv; exact expected vector per backend (table-driven from `BACKEND_SPECS`) |
| 6 | `stream_normalization` | JSONL `text`/`tool_call`/`usage`/`error`/`done` + malformed line + split UTF-8 chunk ⇒ correct event types, no throw, terminal `done` |
| 7 | `error_taxonomy` | `401`→`auth_required`, `429`→`rate_limited`, timeout→`timeout`, SIGTERM→`cancelled`, ENOENT→`binary_missing` |
| 8 | `timeout_cancel` | hanging shim + `timeoutMs` emits `timeout` error; `terminate()` resolves and ends the stream |
| 9 | `lifecycle` | `stream()` on an unknown execution throws `execution_not_found:*`; second `terminate()` is a no-op |
| 10 | `secret_redaction` | a sentinel `OPENAI_API_KEY` never appears in report, events, or `doctor --json` |

### 3.3 Modes

- `offline` (default): checks 1–10 with generated shims. No network, no real binary execution. This is what CI runs.
- `probe` (`--live=probe`): additionally runs the **installed** binary with `--version` and `<subcommand> --help`, asserts the required flags exist, and records `contract_drift` if not. No inference, `$0`.
- `smoke` (`--live=smoke`): additionally runs one bounded prompt (`timeoutMs`, default 60s) per installed backend and saves sanitized JSONL under `docs/fixtures/live/<backend>-<version>.jsonl`. Requires `--live=smoke --yes` **and** `STRIDECTL_ALLOW_LIVE=1`; refused otherwise (exit `2`). Never enabled in CI.

Missing binaries never fail `offline`; they fail only `smoke` when explicitly requested for that backend.

### 3.4 CLI contract

```
stridectl adapter verify [options]

  --backend <id>        Restrict to opencode|codex|goose (repeatable / comma list)
  --json                Emit AdapterVerificationReport (schema adapter-verify-v1)
  --report <path>       Write the JSON report to a file (0600)
  --live[=probe|smoke]  Enable live probing (default: off)
  --yes                 Required confirmation for --live=smoke
  --timeout <ms>        Per-execution bound (default: 60000)
  --fixtures <dir>      Use external shim fixtures instead of generated ones
  -h, --help
```

Exit codes: `0` no failures (skips allowed), `1` any `fail`, `2` usage/blocked (live smoke without `--yes` + env).

Human output: one line per backend (`opencode  v2.4.2  pass 10/10`) and a final `summary: pass=N fail=0 skip=M`; `--json` is the machine contract.

### 3.5 Docs and CI become generated evidence

- `docs/CO_CLI_ARCHITECTURE.md`: replace the hand-written status column with a row per backend stating `verified by stridectl adapter verify (<mode>, <date>, <version>)` and point at the new doc. Do **not** claim `pass` for a `skip`.
- New `docs/ADAPTER_VERIFICATION.md`: what each check proves, how to run offline/probe/smoke, cost/quota rules, and how to add a backend.
- `.github/workflows/ci.yml`: after `npm run build`, run `node dist/index.js adapter verify --json` and fail the job if `summary.fail > 0`. No live mode in CI.

## 4. Exact File Allowlist

### `stridectl` (build target)

| Action | Path | Purpose |
|---|---|---|
| CREATE | `src/adapters/verify.ts` | harness, shim generation, report schema |
| MODIFY | `src/adapters/backends.ts` | export pure `buildBackendExecArgs(id, request)` and a `REQUIRED_CLI_FLAGS` probe table; no behavior change |
| MODIFY | `src/index.tsx` | register `adapter verify`, human view, version bump `0.3.0` → `0.4.0` |
| CREATE | `test/adapter-verify.test.mjs` | offline unit + CLI e2e + negative cases |
| CREATE | `docs/ADAPTER_VERIFICATION.md` | verification contract and runbook |
| MODIFY | `docs/CO_CLI_ARCHITECTURE.md` | evidence-based matrix |
| MODIFY | `CHANGELOG.md` | `0.4.0` entry |
| MODIFY | `ROADMAP.md` | move M03 to Completed / add follow-ups |
| MODIFY | `.github/workflows/ci.yml` | offline verify step |
| MODIFY | `package.json` | version `0.4.0` |

### `multi-project-workspace`

| Action | Path |
|---|---|
| CREATE | `docs/checkpoints/STRIDECTL-M03-ADAPTER-VERIFY-plan.md` (this file) |

Explicitly untouched: `src/adapters/contract.ts`, `src/adapters/errors.ts`, `src/runtime/*`, `src/team/*`, `test/stridectl.test.mjs`, `apps/api/data/workspace.sqlite`, and the `curl-ai-bridge` repository. A backend adapter that needs a contract change becomes its own task.

## 5. Test Matrix (`test/adapter-verify.test.mjs`)

1. **Offline conformance, all 3 backends** — `verifyAllBackends({mode:"offline"})` ⇒ `summary.fail === 0`, each backend has 10 checks, terminal status `pass`.
2. **argv contract** — shim writes `$@` to a file; assert exact vectors: opencode `run --format json …`, codex `exec --json …`, goose `run --text …`.
3. **JSONL normalization** — mixed valid/invalid lines and a UTF-8 split chunk ⇒ expected event sequence, no throw, final `done`.
4. **Error taxonomy** — 401/429/timeout/SIGTERM/ENOENT map to the documented codes.
5. **Timeout + terminate** — hanging shim ends within bound; `terminate()` idempotent.
6. **Missing binary** — empty `PATH`/`HOME` ⇒ `installed:false`, offline checks still `pass`/`skip`, `smoke` for that backend is `skip` (not `fail`).
7. **Drift detection** — shim exits `2` for `--json`; `probe` reports `contract_drift` and overall `fail` (exit `1`).
8. **Secret redaction** — sentinel key never appears in `--json` report or events.
9. **Live gate** — `adapter verify --live=smoke` without `--yes`/env exits `2` and spawns nothing.
10. **Report schema** — output round-trips through the zod schema and `--report` file is `0600`.

## 6. Verification (must pass before build is accepted)

```bash
cd /home/sunilkr/Code/stridectl
npm run typecheck                       # 0 errors
npm test                                # existing 7 tests + new suite
node dist/index.js adapter verify --json > /tmp/adapter-verify.json
node -e 'const r=require("/tmp/adapter-verify.json"); if(r.summary.fail) process.exit(1)'  # 0 fail
node dist/index.js adapter verify --live=probe --json   # real versions/flags, $0
node dist/index.js adapter verify --live=smoke          # exit 2, no spawn
npm pack --dry-run                      # dist only, no fixtures/secrets
```

Acceptance = all of the above green, `summary.fail === 0`, and the generated report is attached to the queue task result.

## 7. Build Sequence

1. Export `buildBackendExecArgs` + `REQUIRED_CLI_FLAGS` from `backends.ts`; `npm run typecheck`.
2. Implement `verify.ts` (shim generator, 10 checks, zod report schema).
3. Register `adapter verify` in `src/index.tsx` (human + `--json` + `--report`, exit codes).
4. Add `test/adapter-verify.test.mjs`; run targeted tests.
5. Run `--live=probe` against the installed OpenCode/Codex to record real versions; confirm goose is `skip`.
6. Update `docs/ADAPTER_VERIFICATION.md`, matrix, changelog, roadmap; bump `0.4.0`; add CI step.
7. Full verification (§6); attach report + SHAs to MPW task `#328` and mirror the plan path into the queue plan job result.
8. Publication remains a separate gated operator action.

## 8. Acceptance Criteria

- **AC-1** `stridectl adapter verify --json` exits `0` offline for all three backends, deterministically, with zero network calls.
- **AC-2** Report validates against `adapter-verify-v1` and includes per-check evidence (version, argv, event types, error codes) with no secret values.
- **AC-3** Live modes are impossible without explicit opt-in; `smoke` requires `--yes` **and** `STRIDECTL_ALLOW_LIVE=1`, and is absent from CI.
- **AC-4** Native-CLI contract drift is detected by `probe` and fails the command (negative test proves it).
- **AC-5** Missing backends are reported `skip`, never `pass`; the docs matrix stops claiming unverified support.
- **AC-6** Existing `test/stridectl.test.mjs` suite and typecheck still pass; CI gains a real verification gate.

## 9. Risks, Decisions, and Mitigations

- **D1 — live smoke cost.** Recommended default: ship `probe` only in M03; make `smoke` opt-in and file a separate quota-gated task. Rationale: M03 is `P1/daily`, and paid inference in CI violates the repo's "zero network or paid inference" release rule.
- **D2 — drift found during probe.** Recommended default: report it, do not silently patch `BACKEND_SPECS`; any fix becomes its own task with its own tests. (Local evidence shows no drift today for OpenCode/Codex; Goose is unverifiable.)
- **R1 — fixture drift.** Generated shims can encode the same wrong assumption as production code. Mitigation: `probe` asserts flags against the real binary; `smoke` captures real JSONL for shape checks.
- **R2 — schema churn.** Keeping report types in `verify.ts` avoids touching the adapter contract; the report is additive and versioned by `schema`.
- **R3 — secret leakage.** Sentinels + `--report` `0600` + existing Stage 6 audit; the harness never prints env values, only names.
- **R4 — Windows shims.** Generated shims are POSIX-only; on `win32`, offline execution checks `skip` with `platform_unsupported` and CI matrix stays Linux until a `.cmd` shim lands (tracked follow-up).

## 10. Follow-ups Produced by This Task (not implemented here)

1. Live smoke capture for all three backends, sanitized and committed as fixtures.
2. Fix any `contract_drift` found (e.g., Goose install/flag verification).
3. `stridectl adapter list` (capability matrix without execution).
4. Cross-platform shims (Windows) for the verification harness.
5. Extend `doctor --json` to embed the verification summary.

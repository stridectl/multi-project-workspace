# L2d — Read-Only Production Adapter & Contract Integration

Status: authorized read-only specification and proposed integration diff.
Execution mode: `dry_run: true`, `writes_disabled: true`, `$0.00`, zero live provider calls.
Hold line: Option 2, L3, production branch writes, commits, pushes, and merges are strictly held.
Base: `ef183f9` (`work/l2c-isolated-writes`).

## 1. Purpose

Map the verified L2c evidence (`unified-workspace-run-report/v2-real`, fenced writer leases, `l2b_live_gates.py`, `check_worktree_integration`, allowlist rejection, and rollback-to-`base_HEAD`) onto the real MPW, stridectl, and co-cli interfaces without applying it to production.

This document is the authoritative L2d specification. `L2D-INTEGRATION-DIFF.patch` is the proposed implementation diff. Neither is applied to a production branch by this L2d commit.

## 2. Evidence inspected (read-only)

### MPW

- `apps/api/src/routes/tasks.js` — task create/patch/delete and task worktree lifecycle.
- `docs/api-and-tracking.md` — task, worktree, repository, and API contract.
- `apps/api/src/db/projectWriterLeases.js` — project writer lease store: fencing generation, allowlist hash, binding hash, repository/worktree pins, idempotency, expiry, renew/release, append-only events.
- `scripts/project-writer-lease.mjs` — lease acquisition/status/reclaim CLI; planning gate and protected-path checks.
- `apps/api/src/routes/gitWorktrees.js` — worktree listing/scan.
- `apps/api/src/engineCatalog.js` — project-writer-lease ownership and boundary.
- `scripts/workspace-cli.mjs` — board CLI task/worktree commands and exit-code behavior.

### stridectl

- `src/adapters/contract.ts` — `AIBackendAdapter` six-method contract (`discover`, `checkAuthentication`, `prepare`, `execute`, `stream`, `terminate`), `AIRequest`, `AIExecution`, `AIEvent`, `BackendConfig`, `AuthStatus`, `WorkspaceRef`, `Stage1BoundaryError`.
- `src/adapters/backends.ts` — OpenCode/Codex/Goose adapter implementations and delegated-auth/path behavior.
- `plan-M03-ADAPTER-VERIFY.md` — M03 verification model, status/exit-code semantics, and read-only defaults.
- `workspace.yaml` — project/model/rules/MCP config; not a write allowlist or lease policy.

### co-cli

- `backend/swarm_core.py` — pure swarm core; provider/adapter boundary; worktree inventory parser re-export.
- `backend/swarm_control.py` — host steering/queue adapter; governed CLI/subcommand allowlisting; read-only status/worktree paths.
- `backend/session_inventory_core.py` — `git worktree list --porcelain` parsing and inventory counters.
- `backend/quota_evidence.py` — path containment and pool/quota read helpers.
- `backend/providers/oneshot.py` — generic one-shot CLI provider adapter.
- `AGENTS.md` — co-cli mutation/permission rules; L2d remains read-only.

### L2c

- `l2c-isolated-writes/L2C-REPORT.v2.json` and `.md` — 4/4 live calls, 418 tokens, `$0.00`, 10,870.955944 ms, changed paths, allowlist, before/after clean, local merge, no push/remote merge, production writes false.
- `prototype/simulator/l2b_live_gates.py` — preflight/caps/keystore/lease/report validation.
- `prototype/simulator/l2b_gates.py` — allowlist/write-root/lease/base-`HEAD` checks and `worktree_allowlist_violation`.
- `prototype/simulator/harness.py` — workflow/lease/report runner.
- `l2c-isolated-writes/tests/test_l2c.py` — happy path, negative allowlist, rollback tests.

## 3. Adapter contract layers

### 3.1 Report Adapter

Input: a sanitized `unified-workspace-run-report/v2-real` object.

Required validation before any production mapping:

1. `schema === "unified-workspace-run-report/v2-real"`.
2. For live evidence: `real_provider === true`; provider HTTP status 200; `telemetry.calls === provider_call audit events === provider_attempt audit events`; tokens/cost/latency 1:1.
3. `changed_paths` is a subset of the bound worktree allowlist (`docs`, `runtime` for L2c).
4. `worktree.isolation`, allowlist hash, `before_status`, `after_status`, `base_HEAD`, `local_merge`, `push`, `remote_merge`, and `production_writes` are present and consistent.
5. Idempotency key is derived from `run_id` + lease/generation + content hash; a prior identical key returns the prior result; a conflicting key fails closed.
6. Dry-run reports with no provider calls are accepted as planning evidence only and must not produce writes or provider telemetry.

Proposed MPW mapping:

| v2-real field | MPW target | Transformation |
|---|---|---|
| `run_id`, `level`, `execution`, `verification`, `disposition` | task planning/work state or `L2D` report row | canonical summary; no raw secret; no unbounded text |
| `provider`, `telemetry`, `audit` | task `work_completed`/`important_context` or L2D audit/event table | provider/model, calls, tokens, cost, latency, audit digest; no key values |
| `worktree.changed_paths` | `git_worktrees`/worktree pin + L2D audit | union of allowed paths; reject out-of-allowlist |
| `worktree.allowlist`, `allowlist_sha256`, `base_HEAD` | `project_writer_leases.allowlist_json`/`allowlist_sha256`/binding | bind lease to the exact report/worktree |
| `worktree.local_merge`, `push`, `remote_merge`, `production_writes` | L2D audit + task work state | assert `local_merge: true`, push/remote false, production false |
| `dry_run`, `writes_disabled`, `synthetic_worktrees` | L2D execution mode | dry-run never writes; write mode requires lease/authorization |
| `rollback`/`demotion`/limitations | L2D report/limitations | preserve; never silently drop |

Gap identified: the MPW task API currently has task planning/work-state fields and worktree lifecycle, but no first-class v2-real report/telemetry event endpoint. The proposed diff adds a narrow `L2D` report/event surface rather than overloading task text fields.

### 3.2 Lease Adapter

Target: MPW `project_writer_leases` / `project_writer_lease_events`, bound to the task/run/worktree.

Required lease fields:

- `lease_id`, `project_id`, `task_id`, `run_id`, `worker_id`, `owner_id`.
- `repositories`: registered repository IDs/roots/names; L2c synthetic fixtures map to registered MPW/co-cli/stridectl roots, not synthetic paths.
- `allowlist.files`: `{ repositoryId, path, operations: ["CREATE"|"MODIFY"|"DELETE"] }`.
- `allowlist.mutations`: only permitted mutation domains (currently `tasks`, `task_events` in the MPW implementation).
- `allowlist_sha256`, `binding_sha256`, `authorization_ref`, `fencing_generation`.
- `acquired_at`, `heartbeat_at`, `expires_at`, `status`, `idempotency_key`.

Adapter rules:

- Acquire only through the MPW writer-lease path; fail closed on missing planning gate, protected paths, invalid repository/worktree pin, duplicate/conflicting idempotency, stale generation, or active lease conflict.
- Re-assert the current lease before every mutation; renew before expiry; release/revoke on success, failure, or rollback.
- Verify the worktree pin: registered worktree, repository root, branch, HEAD, no symlink components, no worktree alias, registration freshness.
- Bind the report to the lease: allowlist hash, binding hash, base `HEAD`, and changed-path set must match.
- If the lease/allowlist/binding does not match the report, do not write; emit `worktree_allowlist_violation` or the corresponding lease error.

### 3.3 Provider Adapter

Target: stridectl `AIBackendAdapter` contract (`src/adapters/contract.ts`), with an OpenRouter/OpenCode/Codex/Goose adapter shim.

Six-method mapping:

| Method | L2d use | Constraint |
|---|---|---|
| `discover()` | provider/backend identity, install/source/version/capabilities | no provider sign-in; no secret values |
| `checkAuthentication()` | keystore/env/config presence and indicators | never read/echo key values; `~/.stridectl/keys.json` 0600 |
| `prepare(workspace)` | workspace/profile/lease/allowlist/path confinement | no writes; profile paths under allowed roots |
| `execute(request)` | future Stage 2 execution only | explicit authorization, lease, timeout, signal; no auto-spawn |
| `stream(execution)` | future Stage 2 event stream | map `text`/`tool`/`telemetry`/`error`/`done`; 1:1 telemetry/audit |
| `terminate(execution)` | future cancellation/cleanup | best-effort terminate; release/revoke lease; rollback on failure |

L2d dry-run must not call `execute`, `stream`, or `terminate`. `Stage1BoundaryError` is appropriate for any Stage 1-only request. The OpenRouter shim must expose provider health/telemetry without impersonating a native provider or extracting credentials. The stridectl M03 verifier remains non-executing by default; `--exercise` is outside L2d.

### 3.4 Worktree and Rollback Adapter

Target: MPW `/api/tasks/:id/worktree`, `git_worktrees`, and co-cli `parse_worktree_porcelain` / `swarm_control` read paths.

- Worktree creation/link: use the MPW task worktree API; register branch/path/HEAD/repo root; reject live duplicates, symlinks, aliases, and stale registrations.
- Dry-run: inventory only; no create/remove/merge/reset.
- Future write: create/use the pinned worktree, acquire lease, apply only allowlisted paths, commit locally, record `worktree_linked`, update task state, then release/renew.
- Rollback: reset/remove only the synthetic/disposable worktree or the task-owned worktree; verify `base_HEAD` and clean status; do not force-delete a dirty production worktree; record the rollback event and verify no marker/changed paths remain.
- co-cli mapping: `parse_worktree_porcelain` for branch/HEAD/dirty/locked/prunable; `path_within_root` for containment; `ALLOWED_ACTIONS` for allowed steering actions. Mutations remain governed CLI operations, not direct host writes.

### 3.5 Board/Diagnostic Adapter

The board CLI diagnostic is a separate concern. `task create` accepts `--project`, `--type`, `--priority`, `--status`, and `--description`; it does not accept `--notes`. `--notes` belongs to `task done`. The L2c attempt passed `--notes` to `task create`, producing exit 2. `task create` also accepts arbitrary `--status` values without an enum check; that is a separate robustness gap. The L2d commit does not create, mutate, or close board tasks; any diagnostic task must be cleaned up and disclosed.

## 4. Sequences

### L2d dry-run (authorized)

1. Read-only inspect MPW/stridectl/co-cli interfaces and config/policy.
2. Validate the v2-real report and 1:1 telemetry/audit.
3. Resolve/validate the task, repository, worktree, lease, allowlist, and base `HEAD` without mutating.
4. Produce a plan/diff and a read-only reconciliation report.
5. Exit 0 only if all checks pass; exit non-zero with a stable code otherwise. No provider calls, writes, commits, pushes, merges, or board mutations.

### Future write path (not authorized in L2d)

1. Create/link a task and disposable worktree.
2. Acquire a project writer lease with exact repositories, allowlist, authorization, fencing generation, and idempotency key.
3. Re-assert lease/worktree pins before each write.
4. Apply only allowlisted `docs`/`runtime` paths; commit locally; update worktree/task state.
5. Renew before expiry; release/revoke; record audit.
6. On any failure or boundary violation, roll back to `base_HEAD` in the disposable worktree, verify clean status/base, and release the lease.
7. Emit the v2-real report and 1:1 telemetry/audit.

Failure codes: `worktree_allowlist_violation`, `lease_...` (`writer_lease_stale_generation`, `writer_lease_superseded`, `writer_lease_expired`, `writer_lease_binding_tampered`, `writer_lease_path_not_allowlisted`, `writer_lease_mutation_not_allowlisted`), `worktree_pin_*`, `report_schema_*`, `telemetry_mismatch`, `idempotency_conflict`, `stage1_boundary`.

## 5. Config/policy inspection findings

- `stridectl/workspace.yaml` is project/model/rules/MCP configuration; it is not a writer lease or allowlist.
- MPW protected paths and task planning gates live in `apps/api/src/projectWriterLease.js` and `scripts/project-writer-lease.mjs`; they are authoritative and must be intersected with any adapter allowlist.
- MPW project writer leases require two registered repositories (IDs 1 and 4 in the current implementation), exact repository/worktree pins, allowlist/binding hashes, fencing generation, and authorization. The adapter must not assume synthetic paths.
- co-cli mutations route through governed `swarm` CLI primitives with strict subcommand/argument allowlisting; the L2d adapter must use read-only status/inventory paths.
- Pool aliases are defined by `scripts/env-name-aliases.v4.json` / `SWARM_ENV_CONTRACT_FILE`; do not hardcode retired aliases.
- No API key values are read, logged, or emitted in this spec or diff.

## 6. Integration diff

`L2D-INTEGRATION-DIFF.v2.1.patch` is the current proposed diff and supersedes `L2D-INTEGRATION-DIFF.v2.patch` and `L2D-INTEGRATION-DIFF.patch` (v1). It retains the canonical boundaries while adding lease/fencing/report-hash persistence, conflict-safe idempotency, route/report flag cross-check, a concrete rollback guard, explicit Stage 2 grants, `delegated: false` for direct HTTP, and strict read sanitization. See `L2D-V2.1-REVIEW.md` for the five-finding closure map and test matrix.

The v2.1 patch proposes, but does not apply:

- a narrow MPW L2D report/event route and DB boundary with a canonical snake_case mapper and migration;
- a stridectl `openrouter-http` adapter with a distinct `BackendId`, read-only `~/.stridectl/keys.json` preflight, public `stream()`, and Stage 1/2 fail-closed guards;
- a co-cli read-only inventory/lease/attention adapter;
- contract tests for schema, 1:1 telemetry/audit, allowlist/lease binding, dry-run no-write, and rollback.

The diff is cross-language by design: MPW/Node API, stridectl/TypeScript adapter, co-cli/Python core/adapter, and the L2c Python simulator. The contract is JSON/stdio plus the existing task/worktree/lease APIs; no shared runtime dependency is assumed.

## 7. Acceptance checks for L2d

- `dry_run: true`, `writes_disabled: true`, `$0.00`, zero live provider calls.
- No production branch writes, commits, pushes, merges, Option 2, or L3.
- v2-real validation and 1:1 telemetry/audit checks.
- Allowlist/lease/worktree binding checks.
- Dry-run no-write and negative allowlist/rollback plan checks.
- Board CLI root cause documented; any diagnostic task cleaned up and disclosed.
- L2d commit contains only `l2d-contract-wiring` work; `ef183f9` and prior L2c commits intact.

## 8. Limitations / next gate

- This is a read-only spec/diff; it does not prove production runtime behavior.
- The MPW report/event surface is proposed because the current task API has no first-class v2-real report endpoint.
- The stridectl OpenRouter shim is proposed because existing adapters cover OpenCode/Codex/Goose, not OpenRouter HTTP directly.
- Real MPW/co-cli/stridectl registration and lease bootstrapping must be verified before any write path.
- Next decision remains Option 2 (real disposable worktree dry-run) or L3, both strictly held pending explicit authorization.

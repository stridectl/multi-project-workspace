# L2D v2.1 Integration Patch — Five Finding Closure and Test Matrix

Status: v2.1 patch prepared and committed in `work/l2d-contract-wiring`; v2 retained for history. v2.1 supersedes `L2D-INTEGRATION-DIFF.v2.patch`.
Scope: patch/spec/verification artifacts only. No board CLI/API probes, no production writes/commits/pushes/merges, no Option 2/L3, no live provider calls, no new disposable worktrees.

## Five-finding closure map

1. **Route/lease binding and conflict safety — closed.**
   - `apps/api/src/db/migrations/0001_l2d_reports.sql` persists `lease_id`, `fencing_generation`, `report_hash`, `lease_binding_hash`, `worktree_path`, and `worktree_branch`.
   - `toL2DRow` derives `report_hash` and `lease_binding_hash`; `createL2DReportsStore.insertL2DReport` inserts then compares the existing row on `(task_id, run_id)` and throws `idempotency_conflict` on any payload/binding/worktree/base_HEAD mismatch instead of returning a stale row.
   - `apps/api/src/routes/l2dReports.js` requires active lease, fencing, expiry/heartbeat, allowlist, worktree path/branch, base_HEAD, and task/run binding; the route test covers a lease allowlist override returning 409 before write and a same-key mismatch returning `idempotency_conflict`.
   - The review matrix includes route conflict-safe idempotency and lease binding; the patch is not applied.

2. **Dry-run no-write and flag cross-check — closed.**
   - The route rejects `body.dry_run`/`body.writes_disabled` mismatches with `flag_mismatch` before any lease/DB access; it rejects mixed dry-run/write-disabled modes.
   - The route test uses a fake store/lease and asserts zero writes and zero lease reads on dry-run; the flag-mismatch test also asserts zero writes/reads. No route DB/lease mutation occurs.
   - The v2.1 patch includes the route test; the route is not applied.

3. **Concrete production rollback guard — closed.**
   - `apps/api/src/l2dRollback.js` implements `rollbackL2DWorktree`: refuses dirty production worktrees with `production_dirty_force_delete_refused`, resets disposable/task worktrees to `base_HEAD`, optionally cleans an explicitly allowed dirty disposable worktree, verifies clean status, verifies marker removal, and emits an `l2d_rollback` audit event.
   - `apps/api/test/l2dRollback.test.js` covers dirty production refusal and dirty disposable reset/clean/marker/audit using temporary git repositories. No production repo is touched.

4. **Provider/keystore and Stage 2 fidelity — closed.**
   - `src/adapters/openrouter-http.ts` sets `delegated: false` for direct HTTP and uses a public `stream()` with the same Stage 2 grant check as `execute`/`terminate`.
   - `src/adapters/stage2-grant.ts` requires an explicit grant bound to lease ID, fencing generation, allowlist, worktree path/branch, base HEAD, report hash, and expiry; no `L2D_ALLOW_STAGE2` env escape remains in the v2.1 adapter.
   - The v2.1 provider test covers no-grant execute, mismatched execute binding, stream no-grant, and stream with a bound grant and injected fake executor. The keystore test still asserts 0600/boolean-mode-only and no key value.

5. **Strict read sanitization — closed.**
   - `fromL2DRow` validates only a strict worktree field whitelist, strict scope fields, and strict provider fields; it calls `assertNoLegacyKeys`, so legacy camelCase keys inside `worktree_json` are rejected with `legacy_camel_case_rejected`.
   - `apps/api/test/l2dReports.read.test.js` covers the legacy-row rejection and a canonical-row round-trip. The v2 `fromL2DRow` spread is not used by v2.1.

## Test matrix

| Matrix item | v2.1 artifact | Verification |
|---|---|---|
| Lease/fencing/binding persistence | migration, `toL2DRow`, store | schema columns; hash/binding derivation; route/store test |
| Conflict-safe `(task_id, run_id)` | `insertL2DReport` | same-key mismatch throws `idempotency_conflict`; no stale return |
| Dry-run zero writes/mutations | route + `l2dReports.route.test.js` | fake store/lease; 0 writes, 0 lease reads, `write_performed:false` |
| Flag cross-check | route + route test | outer/report mismatch 409 before lease/DB |
| Production rollback guard | `l2dRollback.js` + `l2dRollback.test.js` | dirty production refused; disposable reset/clean; clean/status/marker/audit |
| Provider id/delegated | `openrouter-http.ts` + test | `openrouter-http`; `delegated:false` |
| Stage 2 grant/no-grant | `stage2-grant.ts` + adapter/test | execute/stream no-grant, mismatch, and bound grant with fake executor |
| Keystore 0600/no key value | `keystore.ts` + test | 0600, boolean/mode-only, no raw value |
| Strict read/legacy rejection | `fromL2DRow` + `l2dReports.read.test.js` | legacy camelCase rejected; canonical accepted |

## Hold line

- No board CLI calls or API probes.
- No production repo writes/commits/pushes/merges.
- No Option 2 or L3 execution.
- No live provider calls; `$0.00`.
- No new disposable worktrees.
- v2.1 patch remains inside `work/l2d-contract-wiring`; not applied to production.

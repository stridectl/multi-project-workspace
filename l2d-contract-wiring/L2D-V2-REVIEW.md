# L2d v2 Integration Patch — Defect Closure and Test Matrix

Status: v2 patch prepared and committed in `work/l2d-contract-wiring`; v1 retained for history. v2 supersedes `L2D-INTEGRATION-DIFF.patch`.
Scope: patch/spec/verification artifacts only. No board CLI/API probes, no production writes/commits/pushes/merges, no Option 2/L3, no live provider calls.

## Defect closure map

1. **Field normalization — closed.**
   - `apps/api/src/db/l2dReports.js` defines canonical `allowlist_sha256`, `changed_paths`, `production_writes`, and `base_HEAD`; `assertCanonicalL2DReport` rejects camelCase aliases.
   - `toL2DRow` / `fromL2DRow` provide the bidirectional adapter boundary and map to/from MPW columns/fields.
   - `apps/api/src/routes/l2dReports.js` compares `lease.allowlist_sha256 ?? lease.allowlistSha256` to the canonical report hash; the explicit mapper closes the MPW lease camelCase boundary.
   - `apps/api/test/l2dReports.test.js` covers camelCase rejection, 1:1 telemetry/audit, allowlist rejection, and mapper round-trip.

2. **Provider identity — closed.**
   - `src/adapters/contract.ts` extends `BackendId` with `"openrouter-http"`; native `opencode`, `codex`, and `goose` remain separate.
   - `src/adapters/openrouter-http.ts` uses `id = 'openrouter-http'`; no `id = 'opencode'` spoofing.
   - `src/adapters/openrouter-http.test.ts` asserts the distinct provider id.

3. **Keystore auth source — closed.**
   - `src/adapters/keystore.ts` reads `~/.stridectl/keys.json` read-only, enforces mode `0600`, and returns `configured`, `keyId`, `source`, and `mode` only.
   - The key value is not returned, serialized, or logged; `checkAuthentication()` uses the keystore, not `OPENROUTER_API_KEY`.
   - `src/adapters/openrouter-http.test.ts` asserts boolean/mode-only output and that the raw test value is absent from the result.

4. **Contract/schema/tests — closed.**
   - `src/adapters/openrouter-http.ts` implements the public `stream()` method (not `_stream`) with Stage 1 fail-closed guards; `execute`/`terminate` also fail closed unless `L2D_ALLOW_STAGE2=1`.
   - `apps/api/src/db/migrations/0001_l2d_reports.sql` defines `l2d_run_reports`, including `audit_json`/`audit_digest`, canonical hashes, changed paths, `base_HEAD`, merge flags, dry-run/writes-disabled flags, and idempotency by `(task_id, run_id)`.
   - `apps/api/src/db/l2dReports.js` defines `createL2DReportsStore` with `insertL2DReport` using `ON CONFLICT(task_id, run_id) DO NOTHING`; `apps/api/src/routes/l2dReports.js` uses it for the authorized write path and returns without writing on dry-run.
   - Test matrix below covers 1:1 telemetry/audit, allowlist/lease binding, dry-run no-write, and rollback metadata.

## Test matrix (proposed; run when applied)

| Matrix item | v2 artifact | Coverage |
|---|---|---|
| 1:1 telemetry/audit | `apps/api/test/l2dReports.test.js` | `telemetry.calls === provider_call` and `provider_attempt`; matching action/attempt; camelCase rejection |
| Allowlist | `apps/api/test/l2dReports.test.js` | changed path outside allowlist raises `worktree_allowlist_violation` |
| Allowlist/lease binding | `apps/api/src/routes/l2dReports.js` + route integration on apply | lease hash comparison and active-lease gate; route is dry-run/no-write by default |
| Dry-run no-write | route dry-run branch + `backend/test_l2d_adapter_contract.py` | `write_performed:false`; no DB insert; canonical/dry-run metadata assertions |
| Rollback | `backend/test_l2d_adapter_contract.py` + L2c rollback tests | explicit `base_HEAD`, clean status, marker paths removed; production rollback integration on apply |
| Provider identity | `src/adapters/openrouter-http.test.ts` | `openrouter-http` distinct from native backends |
| Keystore preflight | `src/adapters/openrouter-http.test.ts` | 0600 mode, boolean/mode-only result, no raw value |
| Stage 1/2 guard | `src/adapters/openrouter-http.test.ts` | `execute`/`stream`/`terminate` throw `Stage2RequiredError` without Stage 2 grant |

The v2 patch is a proposal and is not applied. The route/lease and production rollback rows are integration checks to run when the patch is authorized for application; the contract/schema/unit rows are included in the patch.

## Hold line

- No board CLI calls or API probes.
- No production repo writes/commits/pushes/merges.
- No Option 2 or L3 execution.
- No live provider calls; `$0.00`.
- v2 patch remains inside `work/l2d-contract-wiring`; not applied to production.

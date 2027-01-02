# L3 Authorization Packet (Template, Unsigned)

**Status:** Template for operator signature. This packet is not authorization until signed by the operator and all pre-conditions are met. L3 remains held. No dispatch, provider quota lookup/sync, commit, push, or merge is authorized by this template. No key values are to be recorded.

**L3 authorization ID:** ______________________________
**Operator:** ______________________________  **Role:** ______________________________
**Date/time (UTC):** ______________________________
**Purpose/run:** ______________________________
**Parent/task/board reference (if required):** ______________________________
**Separate L3 task/authorization created?** [ ] No  [ ] Yes — ID: ______________________________

## 1. Scope and run packet

- [ ] Repositories/worktrees (explicit, not implicit):
  ```
  Repository: __________________  Worktree: __________________  Base/head: __________________
  Repository: __________________  Worktree: __________________  Base/head: __________________
  ```
- [ ] Allowed paths/allowlist:
  ```
  ____________________________________________________________
  ```
- [ ] Out of scope: main/production writes/pushes/merges/releases; dirty/non-disposable production force reset; new providers/models/key provisioning/secret access; full L2 mega-branch merge; live calls not explicitly named; board mutations beyond an authorized task.
- [ ] Run packet attached/referenced: ______________________________

## 2. Budget/time

- Session cap: $0.50 / 50,000 tokens, hard stop, no rollover.
- Run cap: $0.15 / 15,000 tokens, hard stop, no rollover.
- Hourly candidate: ≤2 runs / $0.30 aggregate; nightly candidate: ≤3 runs / $0.45 aggregate.
- Retry: max 1 per run, counted inside caps. Timeouts: 120 s / 300 s. `zero_auto_spawn`.
- Actual spend before run: $0.00 (reported; no live calls). Measured spend must be recorded after run.

- [ ] Operator accepts these ceilings or lists amendments:
  ```
  ____________________________________________________________
  ```

## 3. Quota clearance

- [ ] Ledger/snapshot status acknowledged: 46 entries are the 5 h ending at ledger max (2026-12-31T18:46:58Z), not the 5 h before snapshot; labels are not authoritative remaining/reset; calibration expired; some agy models `[SYNC NEEDED]`.
- [ ] Authoritative remaining/reset for named pools/models: ______________________________
- [ ] Source/method (read-only/no-spend only): ______________________________
- [ ] Provider lookup/quota sync authorized? [ ] No — L3 blocked  [ ] Yes — scope: ______________________________
- [ ] No dispatch while quota is unmeasured.

## 4. Pre-execution gates

- [ ] Clean-base verification for every touched repository; typecheck/tests/self-check; L2D artifacts/patches; no live provider calls in verification.
- [ ] Kill switch clear; circuit breaker closed; no `STOP_SWARM`/`AUTO_HOLD`/trip/hold state; or explicit authorized stop/reset procedure.
- [ ] Human authorization: operator ID/task/lease/generation; independent reviewer/verifier; builder cannot self-approve; no autonomous merge/push.
- [ ] Audit/provenance: operator ID, authorization source, scope, lease/generation, base/head, budget quote, dry-run/result, decision, commit SHAs.

## 5. Kill switch / circuit breakers

- Canonical `STOP_SWARM` sources take precedence; any sentinel stops new dispatch.
- Arm/clear only by authorized operator; no automatic resume; graceful in-flight handling; audit.
- Trip on 3 consecutive failures (`circuit_breaker_open:3/3`), budget/quota/time exhaustion, quota/cooldown, write/allowlist/dirty-production violation, security/secret anomaly, repeated ambiguity, or lease/generation mismatch.
- `AUTO_HOLD`/equivalent; no auto-clear/auto-resume; manual reset after review; notification.

## 6. Rollback/fail-closed

- Bind run to exact base/head/worktree/lease/generation/scope; detect drift before execution.
- Disposable worktrees/fenced writes/allowlist; no force reset of dirty non-disposable production worktree; preserve `ac24256`/`d9ed307`.
- L2D v2.2 prerequisites: valid patch hunk headers, canonical `base_HEAD` whitelist, allowlist-prefix handling, dirty/diverged production rollback refusal, STR adapter/typecheck fixes.
- Automatic rollback only inside authorized disposable worktree/allowlist; production rollback requires documented human/emergency path and audit.
- Rollback triggers: budget/quota/time exhaustion; circuit breaker; test/typecheck/self-check failure; security/secret anomaly; write/allowlist violation; production drift; unexpected commit/push; lease/generation mismatch.
- Post-rollback: clean worktree/base, no stray markers/locks, production pointer unchanged where required, audit record.

## 7. Stop conditions and execution limits

Stop/hold on: budget/token/quota/time exhaustion; circuit breaker/hold; kill switch; test/typecheck/self-check failure; security/secret anomaly; write/allowlist/dirty-production violation; production drift; unexpected commit/push; lease/generation mismatch; ambiguous review/plan; or any unclear authorization.
No automatic overrun, auto-override, auto-resume, auto-expansion, or autonomous merge/push.

## 8. Post-execution requirements

- Record measured spend/tokens/calls, ceiling status, stop/hold state, commit/worktree/marker/lock state, production pointer, and audit/provenance.
- Verify clean-base/merged state and rollback path as applicable.
- Report failures and open items; do not claim quota savings or measured quota from labels.

## 9. Operator signature

- [ ] I authorize this L3 run only within the limits and scope above.
- [ ] I understand this packet is not effective until signed and all pre-execution gates are met; L3 remains held until then.
- [ ] Provider quota lookup/quota sync: [ ] not authorized  [ ] authorized separately as read-only/no-spend for named pools/models (no dispatch).
- [ ] No key values are recorded in this packet.

**Operator signature:** ______________________________  **Date/time (UTC):** ______________________________

**Authorized by (if different):** ______________________________  **Role:** ______________________________

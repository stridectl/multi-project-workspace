# MODEL-BUDGET-PORT-001

**Status:** PROPOSED - awaiting user approval (no code changes are part of this document)
**Track:** pure-core extraction program (`docs/plans`, `swarm-core/docs/REMAINING-WORK.md`)
**Repository:** `multi-project-workspace` only
**Baseline:** `master` after MPW-MODEL-REGISTRY-PORT-001 (`de263fa`)

## 1. Purpose

Promote the decision algebra currently trapped inside the `createModelBudget`
closure into the pure core (`apps/api/src/modelBudget.js`), leaving the host
adapter (`apps/api/src/modelBudgetAdapter.js`) as a thin wiring layer over an
explicit port set. Behavior must not change: the promotion is a structural
refactor with parity evidence, not a redesign of quota semantics.

## 2. Current state (evidence)

- `apps/api/src/modelBudget.js` - 733 lines, already host-free (single import:
  `agyQuotaPoolForScope` from `toolchain/dispatch/model-scope-core.js`; no
  `process.env`, fs, clock or process access). Two of its exports
  (`estimateGeminiPaidCostMicros`, `resolveQuotaProfiles`) are already in the
  dispatch core barrel.
- `apps/api/src/modelBudgetAdapter.js` - 935 lines. `createModelBudget({ env =
  process.env, now = Date.now, repository, profiles } = {})` builds a closure
  over five `Map`s (`rolling`, `memoryBuckets`, `usageSeen`, `cooldowns`,
  `reservations`) plus `reservationSeq`, and exposes ~30 inner functions
  (bucket accessors, window math, pacing, reservation algebra, snapshot,
  mutations, headroom, `syncPoolState`, `observe429`, `restoreObservedCooldowns`,
  `prune`).
- ~60 source, script and test files reference `createModelBudget`; the five
  common call shapes pass subsets of `{ env, now, repository, profiles }` and
  rely on the `process.env` / `Date.now` defaults.
- Regression surface: `apps/api/test/modelBudget.test.js` plus the full
  `apps/api` suite (1413 tests; one pre-existing environment-dependent
  aiDoctor failure) and `CI=true ./workspace self-check`.

## 3. Scope

### In scope
- Define the port contract (env snapshot, clock, quota store, in-memory state).
- Extract stateless algebra from the closure into `modelBudget.js`.
- Turn the stateful pieces into pure reducers over explicit state records.
- Keep `createModelBudget`'s public shape and defaults unchanged.
- Parity fixtures that pin current behavior before any extraction.

### Out of scope (separate tracks)
- Any change to env-key precedence or quota semantics
  (see MODEL-BUDGET-ENV-SNAPSHOT-002, section 9).
- Caller migration off the `process.env` default.
- Persistence schema changes, SQLite/Postgres work, board/registry changes.
- Push, publish, version bump, live provider probes, credentials, PROD-02 gates.

## 4. Decision: compat-first (recommended)

**Decision:** preserve legacy env-key precedence exactly as implemented today
by `resolveQuotaProfiles({ env, profiles })`; do not normalize env resolution
behind a new snapshot adapter in this track.

Rationale:
1. `resolveQuotaProfiles` is already the single env entry point and is already
   pure and in the core barrel - the "one snapshot" property largely exists.
2. 60 call sites depend on the current defaults; combining a 935-line
   structural extraction with an env-precedence change would make any parity
   failure ambiguous (structure vs semantics).
3. Workspace policy prefers smallest verified change; precedence changes need
   their own fixtures and rollback gate.

**Alternative (deferred):** a `createEnvSnapshot(env)` port that freezes and
validates the relevant keys once. That is MODEL-BUDGET-ENV-SNAPSHOT-002,
gated on this track's parity harness.

## 5. Port contract

| Port | Shape | Host (adapter) | Pure core |
| --- | --- | --- | --- |
| env snapshot | `env` object (read-only) | `process.env` default | `resolveQuotaProfiles({env, profiles})` (already pure) |
| clock | `now(): epochMs` | `Date.now` default | receives `at` as an argument |
| quota store | `getQuota`, `addQuota`, `setQuota`, `deleteQuotaPolicy`, `getLatestQuota`, `listQuota`, `listQuotaByPolicy` | SQLite `repository` | window math over a `Map`-backed fake in tests |
| working state | `{ rolling, usageSeen, cooldowns, reservations, reservationSeq }` | closure `Map`s | plain records passed in/out of reducers |

The store interface already exists de facto as the `repository` method set used
by the adapter (lines 40-148); the spec only names it.

## 6. Target pure surface (grouped from the adapter closure)

1. **Bucket accessors + memory cache** (lines 33-148): thin over the store port;
   the pure part is key derivation (`memoryKey`) and the cache-fill policy.
2. **Window math** (150-270): `observedDayFor`, `observedCap`, `rollingEvents`,
   `activeSyncedWeekEnd`, `bucketFor`, `usedFor`, `addAmount`, `withinLimit`,
   `rollingRetryAt`, `retryAtFor`, `resetSecondsFor` - pure given
   `(storeView, limits, at)`.
3. **Reservation algebra** (271-286, 398-424, 677-748): `pendingReservations`,
   `pendingAmount`, `pendingCalls`, `pendingWaitSeconds`, `reserve`, `settle`,
   `release` - pure reducers `(state, event) -> { state, result }`.
4. **Weekly pacing** (287-397): `evaluateWeeklyPacing` - pure.
5. **Snapshot / headroom shaping** (425-561, 750-800): pure given
   `(state, configs, storeView, at)`.
6. **Mutations** (562-676): `check`, `record`, `recordUsage`, `cooldown`,
   `clearCooldowns` - reducers plus store writes.
7. **Reconciliation** (801-935): `syncPoolState`, `observe429`,
   `restoreObservedCooldowns`, `prune` - store port + reducers.

## 7. Staged migration (each tier = one slice = one worktree)

**Tier 0 - parity harness (no production change).**
Record deterministic scenarios against the current adapter: seeded store
contents, fixed clock, per-policy cases (`observed-requests`, `observed-429`,
`observed-cooldown`, `synced-week-reset`, `synced-at`), America/Los_Angeles
boundary cases (day rollover, week reset), reservations in flight, and
`prune`/`syncPoolState`. Serialize `snapshot`/`headroom`/`check` outputs as
golden fixtures.

**Tier 1 - stateless extraction.**
Move group 2 (window math) and group 4 (pacing) into `modelBudget.js` with
explicit inputs; the adapter delegates. No state-shape change.

**Tier 2 - reservation reducers.**
Move group 3 into the core as pure state transitions; the adapter owns the
`Map` and `reservationSeq`.

**Tier 3 - snapshot/headroom shaping.**
Move groups 5 and the pure half of 6.

**Tier 4 - store port formalization.**
Move group 1 key/cache policy and group 7 reducers; document the store port as
`quota-store/v1` in the core barrel.

Each tier must keep the public `createModelBudget` signature, defaults and
externally observable behavior identical.

## 8. Verification and rollback gate

Per tier:
- Tier 0 fixtures pass before and after the change.
- `node --test apps/api/test/modelBudget.test.js` green.
- Full `apps/api` suite: identical pass/fail counts to the tier's base commit
  (currently 1413/1411 pass/1 pre-existing failure) - a count drift blocks the
  merge.
- `CI=true ./workspace self-check` exit 0.
- `git merge --ff-only` local only; no push.

Rollback: each tier is an independent commit on `master`; reverting one tier
never touches another. No tier may be merged while the previous tier's parity
fixtures are red.

## 9. Open decisions for the user

1. **Env resolution (asked, recommended answer):** compat-first - keep legacy
   precedence; normalize later via MODEL-BUDGET-ENV-SNAPSHOT-002. Confirm or
   override.
2. **Tier granularity:** four tiers as above, or collapse Tiers 3-4 (fewer,
   larger slices; slower review, faster completion)?
3. **Fixture format:** committed golden JSON files versus inline expected
   values in the test - goldens make parity diffs reviewable.

## 10. Risks

- The closure shares mutable `Map`s across ~30 functions; a reducer split that
  copies state could silently change aliasing behavior. Mitigation: Tier 0
  fixtures plus a rule that reducers return the same `Map` instances unless a
  test pins the new behavior.
- `syncPoolState` mixes store writes with in-memory updates; it is scheduled
  last and behind the parity harness.
- The pre-existing aiDoctor failure must be excluded by count, not by name
  matching, so it cannot mask a new failure.

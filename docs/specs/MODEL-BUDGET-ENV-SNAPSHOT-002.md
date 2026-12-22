# MODEL-BUDGET-ENV-SNAPSHOT-002

**Status:** PROPOSED - awaiting approval (no code changes in this document)
**Track:** follow-up to MODEL-BUDGET-PORT-001 (tiers 0-4 complete)
**Repository:** `multi-project-workspace` only
**Baseline:** `master` after MPW-MODEL-BUDGET-TIER4-001 (`d6c23ca`)

## 1. Purpose

Make a `createModelBudget` instance's view of the environment immutable:
resolve the environment once at construction into a frozen snapshot, instead of
reading the caller's live `env` object on every snapshot/recordUsage call.

## 2. Current state (evidence)

`createModelBudget({ env = process.env, now = Date.now, repository, profiles })`
captures the `env` reference, not its contents. Three read paths use it:

1. Construction - `resolveQuotaProfiles({ env, profiles })`
   (`modelBudgetAdapter.js` line 27) reads `AI_QUOTA_PROFILES` and every
   legacy/limit key once (also `GEMINI_API_PAID_TIMEZONE` inside
   `modelBudget.js` line 604).
2. Every `snapshot` - `observedDayShape(observedId, limits, env)` (line 159)
   reads `OPENCODE_AI_GOOGLE_TIMEZONE`, `GEMINI_API_TIMEZONE`,
   `GEMINI_API_PAID_TIMEZONE`.
3. Every `recordUsage` - `estimateGeminiPaidCostMicros(usage, scope, env)`
   (line 414) reads paid-tier pricing keys.

Consequence today: mutating `process.env` (or the object passed in) after
construction changes the behavior of an existing budget instance for paths 2
and 3, while paths read at construction stay fixed. That split is accidental,
not designed.

## 3. Target behavior

At construction:

```js
const envSnapshot = Object.freeze({ ...env })
```

- All reads inside the closure use `envSnapshot`.
- The caller's object is never written to and is no longer aliased.
- Post-construction mutation of the caller's object or `process.env` has no
  effect on that instance.
- `createModelBudget`'s signature and defaults are unchanged; passing a fresh
  env to a new instance is still how callers change configuration.

**Decision (recommended): snapshot all keys** (a shallow copy), not just the
timezone/pricing keys. Rationale: one rule, no denylist to drift; the
construction path already reads arbitrary keys, so a partial snapshot would
reintroduce the same split at a different boundary. `Object.freeze` is
shallow - string values are immutable, so that is sufficient.

**Alternative:** snapshot only the keys read after construction
(`OPENCODE_AI_GOOGLE_TIMEZONE`, `GEMINI_API_TIMEZONE`,
`GEMINI_API_PAID_TIMEZONE`, pricing keys). Smaller delta but needs a maintained
key list.

## 4. Scope

### In scope
- `snapshotEnv(env)` pure helper (copy + freeze) in `modelBudget.js`.
- Adapter: one snapshot per instance, used by all three read paths.
- A parity scenario that pins the new semantics (see section 5).
- Documentation note in the adapter header.

### Out of scope
- Changing which keys are read, their precedence, or `resolveQuotaProfiles`.
- Re-reading env on a timer or per call.
- `process.env` mutation by the budget (never happens).
- Any push/publish/version/credential/live-probe/PROD-02 action.

## 5. Verification

- Tier-0 goldens must stay byte-identical for the existing 9 scenarios (they
  never mutate env after construction, so the snapshot is invisible to them).
- Add one new scenario `env-mutation-after-construction`: construct, probe,
  mutate the passed env object (timezone key), probe again - the golden pins
  that both probes agree. This golden intentionally records the **new**
  behavior and is added together with the implementation, not before.
- `modelBudget.test.js` 29/29, core purity 6/6, simulation 62/62, full
  `apps/api` counts non-regressing, `./workspace self-check` exit 0.
- Local `--ff-only` merge only.

## 6. Risks

- Any caller that mutates `env` after construction (e.g. tests toggling a
  timezone mid-scenario) would now see stale values. Search first:
  `grep -rn "createModelBudget" apps scripts tests` with nearby assignment to
  the env object; migrate such callers to construct a new instance.
- The shallow copy keeps nested values by reference; current values are all
  strings/numbers. Document that non-primitive values are not deep-frozen.

## 7. Open decisions

1. Snapshot all keys (recommended) or only post-construction reads?
2. Should the snapshot be exported for callers that want to pre-validate env
   (`snapshotEnv` in the core barrel), or stay internal to the adapter?

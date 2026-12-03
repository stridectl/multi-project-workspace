# SWARM-MODEL-MEASUREMENT-001

**Date:** 2026-12-01 (UTC)  
**Workspace:** `multi-project-workspace`  
**Status:** Measurement baseline + one verified selector correction; no commit or push.

## Executive summary

The availability-first, distinct-pool round-robin selector is deterministic and fair under synthetic all-pools-available conditions. A 1,000-turn simulation across eight distinct pools allocated exactly 125 turns to each pool. A simulated outage kept the unavailable pool out while seven other pools continued, and the recovered pool was admitted again.

The historical runtime data is not yet sufficient to claim that the newly changed scheduler is fair or faster in production. The last recorded relay turn predates the current scheduler source changes. Existing attempt telemetry is also missing pool identity, duration, and explicit failure classes. Do not tune weights, provider priority, or turn timing from the old aggregate alone.

One real selector defect was found and corrected: a backed-off sibling alias could mark its shared pool as visited before the next healthy alias was checked. The same ordering defect existed in the virtual guest fallback path.

## Evidence snapshot

### Historical relay ledger

Source: the existing `pool-calls-5h.jsonl` audit ledger.

- 472 total rows: 444 relay-originated rows and 28 separate reality-probe / diagnostic rows.
- The 444 relay rows span 119 lease run IDs and 29 task IDs.
- Latest recorded relay row: `2026-11-30T17:15:07.380Z`.
- Current scheduler source files were modified on `2026-12-01T12:04Z`–`12:09Z`; therefore none of those 444 relay rows is a post-change production observation.
- Historical relay pool mix was skewed: `nous-hermes-free` 141/444 (31.8%), `cloudflare-workers-ai` 90/444 (20.3%), and `gemini-api-key` 82/444 (18.5%). Together these three pools account for 70.5% of historical relay rows. This is a pre-change baseline, not a verdict on the new selector.

### Relay report quality

- 201 relay report files were present.
- 178 attempt rows were recoverable; 99 report files had no attempt rows.
- Attempt statuses: 79 `ok`, 59 `exit_null`/SIGTERM, 38 `exit_2`, and 2 `exit_1`.
- Observed success among rows with attempt telemetry: 79/178 = 44.4%.
- The existing measure aggregator backfills 59 `stall_killed` and 40 `legacy_exit_failure` classifications from exit/signal shape. The attempt records themselves contain only `exitCode`, `model`, `signal`, and `status` — no `pool`, `elapsedMs`, or explicit `failureClass`.
- Consequently, the 44.4% figure is a coarse historical signal, not a reliable per-pool success rate or a clean evaluation of the new policy.

### Last-five-hour probe data

- 28 rows were recorded in the five-hour lookback: 20 reality-probe rows and 8 diagnostic rows.
- 14 were `ok`; 14 were non-`ok` (`exit_1` or `exit_2`).
- All 28 were unleased operator probes/diagnostics, not normal scheduler turns. They do not measure scheduler fairness or task completion performance.

### Local quota admission snapshot

- 22 sibling aliases map to 20 distinct quota-pool keys.
- The local SQLite quota projection currently admits all 20 pool keys.
- The two AGY weekly observations show 89% remaining for `agy-gemini` and 72.5% for `agy-claude-gpt`.
- Other pools show 100% in this projection because their quota values are not surfaced there. Treat this as local admission state, not a live provider health check.

## Deterministic selector benchmark

Using the production `selectSlot` function and a synthetic roster with eight distinct pools:

| Scenario | Result |
|---|---|
| 1,000 turns, all pools admitted | 8 pools × 125 turns each; max-minus-min = 0 |
| One pool unavailable for 140 turns | 7 eligible pools continue; unavailable pool receives no turns |
| Pool restored | Restored pool is admitted again in the next eligible rotation position |

This verifies the selector's deterministic rotation and recovery behavior. It does not model provider latency, real quota refresh delays, model quality, or task completion time.

## Selector defect and correction

**Defect:** `selectSlot` and the guest fallback loop inserted a pool into their `seen` set before checking whether that particular sibling alias was in backoff. Because `agy` and `agy-argon` share `agy-gemini`, a backed-off `agy` alias could suppress a healthy `agy-argon` alias. A similar shared-pool alias issue affected guest fallback.

**Correction:** mark a pool as seen only after an alias passes role capability, entity backoff, and pool admission checks. The guest-slot comment was also corrected to remove obsolete cadence-tier wording.

**Regression proof:** both new tests failed against the previous ordering and pass after the correction.

## Timing semantics that need an operator decision

The current code implements these distinct controls:

- `DEFAULT_SOFT_WINDOW_SEC = 300`: a five-minute advisory target passed into the worker prompt/environment and used by sub-turn budgeting. It is not the hard process timeout for a single child.
- `POOL_HANDOFF_DELAY_MS = 60_000` (overridable by `SWARM_POOL_HANDOFF_MS`): a 60-second pause inserted **after a pool task/window exits and before the next turn starts**. It is not a 60-second active execution slice.
- `MAX_POOL_TURN_MS = 15 minutes`: the absolute pool-turn deadline. At the deadline the runner requests SIGTERM; if the process group does not exit within five seconds, it sends SIGKILL.

This distinction matters. A task that runs for five minutes can occupy its pool for those five minutes and then incur another 60-second idle pause before the next pool starts. If the intended policy is instead to *target a pool handoff after about one minute of active work*, the scheduler needs a cooperative yield/checkpoint protocol; simply reducing the process timeout would risk killing useful work.

## Validation performed

- `swarm-quota-ring`, pinned-pool routing, and overnight-supervisor focused tests: **40/40 passed**.
- Focused relay integration tests (including round-robin, no cross-pool fallback, 60-second handoff, and 15-minute deadline): **7/7 passed**.
- `node --check` on scheduler modules: passed.
- `git diff --check`: passed.
- Tests used deterministic fixtures/fake providers. No live provider requests were initiated in this measurement pass.

## Recommended next tuning sequence

1. Resolve the 60-second semantic question below before changing the timing constants.
2. Add a durable per-turn telemetry record containing at least: `turnId`, `taskId`, `pool`, `sibling`, `previousPool`, `selectedAt`, `startedAt`, `endedAt`, `activeMs`, `handoffWaitMs`, `status`, `failureClass`, bounded failure evidence, retry count, and admission/availability snapshot.
3. Capture provider/model identity and token/cost usage where the provider exposes them. Keep unknown usage explicitly unknown rather than substituting zero.
4. Run a bounded, operator-authorized observation window after instrumentation is deployed. Compare eligible-pool turn share, per-pool success rate, p50/p90 active duration, timeout rate, handoff overhead, and recovery-to-reentry delay.
5. Tune only from that post-change sample. Preserve round-robin as the fairness baseline; introduce performance-aware weighting only if measured task outcomes justify it and fairness guardrails prevent starvation.

## Change boundaries

- Runtime files changed in this pass: `scripts/swarm-quota-ring.mjs`.
- Test file changed in this pass: `apps/api/test/swarm-quota-ring.test.js`.
- Existing unrelated dirty files and the previously updated documentation were left intact.
- No provider probes, queue mutations, board changes, configuration changes, commits, pushes, or releases were performed.

## Operator decision required

Should the **60-second setting represent an active pool-turn target with cooperative yield/checkpoint**, or should it remain a **60-second idle pause after each completed task before the next pool starts**? The current implementation is the latter.

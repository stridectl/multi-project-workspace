# SWARM-SEGMENT-SCHEDULER-002 — Telemetry Adapter and Shadow Allocation

**Date:** 2026-12-01  
**Status:** 24-hour shadow observer running; live dispatch remains disabled  
**Scope:** Read existing local telemetry, normalize it for the segment planner, and validate two consecutive allocation rounds. No provider probes or scheduler/queue/quota mutations.

## Artifacts

- `scripts/swarm-segment-telemetry.mjs` — read-only adapter from relay reports and leased pool-call rows into `swarm-segment-scheduler/v1` input.
- `apps/api/test/swarm-segment-telemetry.test.js` — deterministic fixture tests.
- `scripts/swarm-segment-shadow-observer.mjs` — detached, read-only observer that freezes the round-1 assignment and compares observed pool events to assigned time segments.
- `apps/api/test/swarm-segment-shadow-observer.test.js` — segment-boundary and comparison tests.
- `scripts/swarm-segment-scheduler.mjs` — existing pure performance-ranked planner.
- `apps/api/test/swarm-segment-scheduler.test.js` — existing scheduler policy tests.

The adapter excludes findings and summary artifacts, malformed/incomplete rows, and unleased operator/probe rows. It uses relay-window reports as the primary historical evidence and only accepts leased pool-ledger rows newer than the latest report for that same pool, preventing duplicate counting. Successful recovered retries are counted as successful events with retry cost, not as final failures/timeouts. Registry pools are marked `shadowOnly`; registry membership is not proof of current availability or quota admission.

## Evidence snapshot

Read-only source root: `/home/sunilkr/.local/state/curl-ai-bridge`  
Evaluation anchor: `2026-12-01T12:51:31Z`

| Measure | Result |
|---|---:|
| Relay window reports accepted | 111 |
| Leased pool-ledger rows accepted after per-pool report watermark | 82 |
| Total normalized events | 193 |
| Unleased/operator rows excluded | 139 |
| Malformed reports / ledger rows | 0 / 0 |
| Incomplete reports / ledger rows | 0 / 0 |
| Events in trailing 5 hours | 0 |
| Events in trailing 24 hours | 8 |
| Events in trailing 7 days | 193 |
| Candidate pool roster | 22 |
| Pools with performance evidence | 9 |
| Pools with no performance evidence | 13 |

Relay report timestamps span `2026-11-25T05:46:36.667Z` through `2026-11-29T08:06:22.083Z`. The newest accepted leased-ledger event is `2026-11-30T17:15:07.380Z`. The session registry is timestamped `2026-11-22T18:58:20.666Z` (about 8.7 days old at evaluation time); therefore its 22 pools are candidate identities only, not a current availability/admission roster.

The historical sample is useful for exercising ranking but is not strong enough for operational decisions: the 5-hour window is empty, 13 of 22 pools have no observations, and the 24-hour sample is sparse. Neutral priors keep unobserved pools at 50 rather than fabricating performance. Scores and bands must be treated as low-confidence shadow evidence.

## Shadow allocation

Two dry-run schedule snapshots were generated at the 12:51Z evaluation anchor: round 1 starts `2026-12-01T13:00:00Z`; round 2 starts `2026-12-02T13:00:00Z`. These are schedule simulations, not executed 24-hour workload rounds. The planner assigned every one of the 22 candidate pools exactly once in each snapshot.

| Segment | Round 1 candidate pools | Round 2 candidate pools |
|---|---:|---:|
| 1 | 6 | 5 |
| 2 | 5 | 6 |
| 3 | 6 | 5 |
| 4 | 5 | 6 |

18 of 22 pools changed clock-segment position between the two snapshots. Four remained in the same clock segment because deterministic tie-order rotation moved them into an adjacent performance band at the same time that the band-to-clock mapping rotated; the net segment position therefore cancelled out for those four. The band-to-clock mapping itself rotates by one position per round. The 4-hour reserve begins after segment four and is preserved in both schedules.

Round-1 evidence-backed performance leaders (score / confidence):

- `cloudflare-workers-ai` — 63.86 / 0.2786
- `gemini-api-key` — 61.61 / 0.2400
- `opencode-console-nvidia` — 59.64 / 0.2778
- `nous-hermes-free` — 57.52 / 0.4885
- `opencode-console-google` — 56.38 / 0.1500

The lowest observed scores were `mistral-vibe` 47.00 / 0.2571, `opencode-console-opencode` 43.97 / 0.4760, and `cline-free` 47.38 / 0.2760. These are not production rankings: the scoring window mix has no five-hour observations and confidence remains limited.

## Validation and active shadow round

- Telemetry adapter tests: **5/5 PASS**.
- Shadow observer tests: **3/3 PASS**.
- Segment scheduler + telemetry + quota-ring + pinned-pool routing + overnight-supervisor tests: **56/56 PASS** including observer tests.
- Two shadow schedules generated successfully.
- Detached observer job `7ce4686b0d5a5cc5` (`swarm-segment-shadow-round1`) started at `2026-12-01T12:53:03.194Z`; it waits for the round boundary `2026-12-01T13:00:00Z`, then observes for 24 hours at 60-second intervals.
- Observer output: `/home/sunilkr/.local/state/curl-ai-bridge/segment-shadow/round-1-20261201.jsonl`.
- Exactly-once pool assignment invariant: PASS (22/22).
- Segment-position rotation check: PASS (18/22 moved).
- No provider requests, live dispatch, queue writes, quota writes, registry writes, commits, or pushes.

## Gate before any live scheduling

1. Refresh the candidate roster and current availability/admission from authoritative local registry/quota state; do not infer it from the stale 22-November session registry.
2. Ensure normal relay window reports continue to provide pool, final status, start/finish timestamps, elapsed time, and attempted-model/retry details. Keep operator diagnostics separate from workload outcomes.
3. Let the currently running 24-hour observer complete, then review its event ledger and segment-match summary; the existing relay turn order remains unchanged.
4. Compare predicted band/segment against observed completion, latency, timeout, retry, availability, and resource/concurrency outcomes.
5. Define segment-boundary checkpoint/yield semantics and per-segment concurrency limits before considering live dispatch.
6. Request explicit operator authorization separately for any live scheduler integration or activation.

**Disposition:** SWARM-SEGMENT-002 telemetry adapter and two-round dry-run are complete; the first 24-hour read-only shadow observation is now scheduled/running. Live scheduling is **NOT READY** pending fresh admission data, completion and review of the shadow round, and task-boundary/concurrency design.

# SWARM-SEGMENT-SCHEDULER-001

**Date:** 2026-12-01  
**Status:** Isolated dry-run scheduler implemented; not wired into live dispatch.

## Round geometry

- Round: 24 hours.
- Four active segments, each five hours (20 hours total).
- Reserve: four hours.
- Every eligible quota pool is assigned to exactly one active segment per round.
- Multiple pools may share a segment. The segment is a time band, not a one-pool-only slot.
- Reserve is for recovery, deferred work, overflow, checkpointing and reconciliation; it is not a fifth normal segment.

## Performance model

| Rolling window | Weight |
|---|---:|
| Last 5 hours | 40% |
| Last 24 hours | 30% |
| Last 7 days | 20% |
| Last 30 days | 10% |

Each window score uses successful completion (65%), latency (15%), timeout avoidance (15%) and retry efficiency (5%). Missing latency telemetry is neutral, not zero. Each window uses a neutral 50% prior with two prior samples so new or low-volume pools are not over-ranked or condemned from one observation.

Quota and availability are admission gates, not performance signals. Exhausted, disabled, cooling-down or unavailable pools are skipped and can rejoin a later round.

## Segment assignment

- Rank eligible pools by composite performance.
- Divide the ranking into four approximately equal performance bands.
- Assign each band to one five-hour segment.
- Rotate the bands through clock positions each round, so the strongest band does not permanently receive the first time slot.
- Rotate tie order deterministically between rounds.
- Assert that every eligible pool is assigned once and none is assigned twice.

For 20 eligible pools, the expected distribution is five pools per segment. With other counts, group sizes are as even as possible; empty segments are allowed when fewer than four pools are eligible.

## Implementation boundary

Added:
- scripts/swarm-segment-scheduler.mjs — pure scorer, planner and JSON-input CLI.
- apps/api/test/swarm-segment-scheduler.test.js — deterministic tests for geometry, scoring, assignment uniqueness, unavailable-pool skipping, rotation and alias deduplication.

The existing relay remains unchanged. It currently schedules sequential task windows; it does not yet have a five-hour segment execution controller or complete multi-window performance telemetry. Wiring this planner into live dispatch is a separate integration step after telemetry and segment concurrency/yield semantics are reliable.

## CLI

Input JSON shape:

    {
      "pools": [
        {"pool": "provider-pool-a", "admitted": true, "available": true},
        {"pool": "provider-pool-b", "admitted": true, "available": true}
      ],
      "events": [
        {
          "pool": "provider-pool-a",
          "status": "ok",
          "atMs": 1796083200000,
          "elapsedMs": 42000,
          "retryCount": 0
        }
      ]
    }

Generate a schedule without modifying the input:

    node scripts/swarm-segment-scheduler.mjs --input pools-and-events.json --round 1 --round-start 2026-12-01T00:00:00.000Z

Use --output <new-file> to write a new schedule artifact; existing files are never overwritten.

## Next integration requirements

1. Persist per-turn pool identity, status/failure class, active duration, retries and timestamp for every real dispatch.
2. Verify that rolling-window samples are complete enough for ranking; keep unknown values explicit.
3. Define how a segment group shares tasks and concurrency/resource limits.
4. Define how tasks crossing segment boundaries checkpoint and yield without being killed.
5. Run a shadow schedule for at least one complete 24-hour round, compare it with current dispatch, and obtain operator approval before activation.

No provider probes, task/queue mutations, board changes, configuration changes, commits or pushes were performed.

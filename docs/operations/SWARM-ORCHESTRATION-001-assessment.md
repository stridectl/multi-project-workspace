# SWARM-ORCHESTRATION-001 — Unified Swarm Scheduler: read-only architecture & policy assessment (P0–P10)

Date: 2026-12-16. Board #344. **Read-only**: this document proposes; it does not
implement, dispatch, change policy or authorize follow-on work.

Core separation under assessment:

> **Priority != Authorization != Scheduling != Allocation != Context Construction**

Method: static inspection of the named subsystems plus the live board/queue
state. Each verdict is `baseline` (exists and is sound), `partial` (exists with a
named gap), `gap` (no implementation found) or `open` (not verified here).

## 1. Subsystem matrix

| Plane | Concern | Where (verified) | Verdict |
|---|---|---|---|
| P0 | Priority semantics | `apps/api/src/toolchain/dispatch/task-prioritizer.js:11-51` (`PRIORITY_WEIGHTS`, `COST_TIER_BONUS`, `scoreTask`) | partial |
| P1 | Priority != Authorization | score only; auth/case authority separate (`case-registry.js`, auth authority) | baseline |
| P2 | Promotion/demotion signals | `agents/src/registry_promotions.py` (e.g. `blocked_aging_requeue` 360,564; mental aging 345) + `swarm-schedule.mjs` case boosts 25-52 | partial |
| P3 | Scheduling (pool selection) | `stridectl/src/runtime/quota-scheduler.ts:513` `planQuotaFanout`; `overnight-supervisor.js:304` `resolveTaskQuotaPool` | baseline |
| P4 | Allocation (resource gate) | `quota-scheduler.ts:258` `evaluateResourceGate`; scale gate `agents/src/scale_gate.py` | baseline |
| P5 | Role rotation enforcement | `agents/src/scheduler.py:1296` round-robin with role rotation; `pair_runner.py` worker/verifier | partial |
| P6 | Context construction | `overnight-supervisor.js:399` `DEFAULT_CONTEXT_POLICY` + `buildTaskCapsule` 434; `stridectl/src/runtime/context.ts:59` `SessionContextManager` | baseline |
| P7 | Prompt-cache advisor | `promptCacheKey` exists (`agentBus.js:351,795`, `db/agentRuns.js:394`); no measured advisor | gap |
| P8 | Discovery | `scripts/swarm-discover.mjs`; `swarm core` discover job | baseline |
| P9 | Consolidation / backpressure | `overnight-supervisor.js:231` `evaluateOvernightGuard` (max duration/ticks/circuit breaker); `swarm-overnight.mjs` `--max-failures` 3 | baseline |
| P10 | Cross-project reconciliation | `scripts/workspace-federation.mjs` (`validate`, descriptors) | partial |

## 2. Findings by plane

### P0-P2 Priority (partial)

- `scoreTask` is a single additive score: tier weight + blocker/unblocks + cost
  tier - replan penalty. It is deterministic and testable (good), but it mixes
  *priority* with *cost* and *liveness signals* in one number, so a P3 local task
  can outrank a P2 weekly one. There is no separate "effective priority" vs
  "raw priority" field.
- Cases and tasks are scored in one ranking (`swarm-schedule.mjs:79`) with a case
  status boost; decision-ready cases outrank same-tier tasks. That is a
  scheduling heuristic, not a formal priority contract.
- **Aging/starvation:** only a sensor exists (`apps/api/src/workspaceSensors.js:206`
  `task.priority_aging`), which *detects* an aging high-priority task. Nothing
  in the scheduler uses age to raise a task's rank, so a low-score task can
  starve indefinitely while new high-score work keeps arriving.
- **Promotion/demotion:** registry promotion has demotion reasons (blocked
  aging requeue, unreferenced mental models); the task board has no symmetric
  demotion on repeated deferral. Replan penalty (-5/replan) is the only signal.
- **HOL invariant (SWARM-HOL-001):** `job-queue.js:605` excludes review states
  from the ready scan unless `includeReview`, and `:460` routes review jobs to
  `awaiting_review`. The recorded invariant ("awaiting_review is
  non-dispatchable") is therefore implemented at the queue-selection layer;
  no re-occurrence was observed today. Keep a regression test as the guard.

### P3-P4 Scheduling/allocation (baseline)

- `planQuotaFanout` composes: configuration validation -> resource gate ->
  per-pool policy/observation -> pacing -> assignment, and returns an explicit
  invalid-configuration plan instead of throwing. Pool decisions carry reason
  codes and evidence (remaining %, reset, 5h window calls, next eligible).
- `resolveTaskQuotaPool` pins an explicit pool or round-robins healthy
  non-billingGuard pools with `rotationIndex`/`lastPool`, excluding
  `local-llama-cpp` by default. The legacy "no registry" path returns a single
  neutral pool (`opencode-opencode`) - a compatibility default, documented.
- Resource gate is layered (active leases, free memory, load ratio with a
  win32/zero-load "unavailable" note). Scale gate adds disk and worker budget.
- **Gap:** there is no admission tie between the scheduler's worker budget and
  the overnight loop's parallel spawn count beyond the shared scale-gate call;
  double counting is prevented only by convention. (Phase 2b `wave_dispatch`
  now enforces the same budget for wave work.)

### P5 Role rotation (partial)

- `scheduler.py:1296` generates round-robin schedules with role rotation and a
  minimum session quota; `pair_runner.py` implements worker/verifier pairs and
  delegated review.
- **Gap:** independence is not *enforced* at dispatch: nothing prevents the
  same agent/session from being selected as both implementer and verifier for a
  task in one wave. The registry declares roles, but the dispatcher trusts the
  plan. A read-only assertion (verifier identity differs from author identity)
  is the missing check.

### P6 Context construction (baseline)

- `DEFAULT_CONTEXT_POLICY` is task-scoped: include (identity, objective,
  acceptance, constraints, deps, blockers, artifact refs, recent events),
  exclude (unrelated history, duplicate tool output, completed unrelated
  tasks, obsolete context), preserve (authorization boundaries, provenance,
  unresolved decisions, safety constraints).
- `buildTaskCapsule` emits the policy line and optionally projects CIR
  translations for a role, failing closed only when configured.
- `SessionContextManager` tracks active/idle/expired/archived/reconstructed
  sessions with a store. Capsule size is not measured against the 8000-char
  pack policy (EFFICIENCY-POLICY-001 #340) - a measurement gap, not a design gap.

### P7 Prompt cache (gap)

- Cache keys are constructed and persisted per agent (`runId:name:model:backend`),
  which is the necessary identity. There is no advisor: no hit/miss telemetry,
  no recommendation ("keep model for this stage", "switch at capsule boundary"),
  no cost estimate. The empirical lesson (mid-session model switch burns quota)
  is recorded but unmeasured.

### P8 Discovery (baseline)

- `swarm-discover.mjs` handles rediscover/apply with queue and case dirs;
  discovery runs are counted in the overnight payload (`discoveryRuns`).
- **Gap:** discovery output has no aging/backpressure cap of its own; it relies
  on the queue and case registry limits.

### P9 Backpressure/consolidation (baseline)

- `evaluateOvernightGuard`: max duration, max ticks, consecutive-failure
  circuit breaker; `swarm-overnight.mjs` exposes `--max-ticks`,
  `--max-minutes`, `--max-failures`. Scale gate closes dispatch on memory/disk.
- **Gap:** retry budget is per-run only; there is no per-task retry budget
  recorded on the task, so a chronically failing task consumes a fresh run's
  budget every tick (it is parked only via the circuit breaker of that run).

### P10 Cross-project reconciliation (partial)

- `workspace-federation.mjs` validates descriptors and provenance across
  registered repositories; `workspace-verify.mjs` runs it in the self-check.
- **Gap:** reconciliation is structural (manifests), not stateful: board
  tasks, queues and cases are per-state-root, and no cross-project id map or
  duplicate detection runs between them.

## 3. Highest-value next slices (proposals only)

1. **Aging in the scheduler (P0-P2):** give `rankTasks` an optional age boost
   derived from task `created_at`/`updated_at` with a cap, so starvation is
   bounded; keep it off by default until measured.
2. **Verifier independence assertion (P5):** read-only check at wave planning
   that the reviewer identity differs from the worker identity; refuse the pair
   with a reason when equal.
3. **Prompt-cache telemetry (P7):** record cache key + model + per-stage hit
   signal where the provider exposes it, then a deterministic advisor (no LLM).
4. **Per-task retry budget (P9):** persist attempts/failure class on the task;
   park after N, instead of relying on the per-run breaker.
5. **Cross-project duplicate detector (P10):** compare normalized titles/ids
   across board roots; report only.
6. **Capsule size measurement (P6):** assert capsule chars <= pack budget in
   the dispatch record.

## 4. Boundary

This assessment grants nothing: no implementation, no worker dispatch, no
policy change and no automatic follow-on authorization. Each slice above
requires its own task and authorization. Recorded empirical lessons and the
CACL / tiered-autonomy principles remain as recorded in the #344 task record;
they are referenced, not superseded.

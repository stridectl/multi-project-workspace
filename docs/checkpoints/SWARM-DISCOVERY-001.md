# SWARM-DISCOVERY-001 — Discovery Baseline and Role Boundary

**Date:** 2026-12-01  
**Status:** Discovery baseline hardened; read-only dry-run verified.  
**Execution authority:** None granted. No task/case registration, queue dispatch, provider calls, or live scheduler changes.

## Existing capabilities discovered

`scripts/swarm-discover.mjs` already provides deterministic discovery adapters for:

- Git tracked-worktree drift and unpushed commits;
- TODO/FIXME markers in the configured source paths;
- GitHub Issues on an exact `github.com` origin (fail-closed when `gh` is unavailable);
- split-brain state hazards;
- opt-in read-only external-root inventory;
- caller-supplied seed work items.

The existing case/task lifecycle classifies one actionable option as a task and multiple options as a case. Fingerprint reconciliation and in-flight protection already exist in the dispatch-side registry path.

## Defect corrected

Remote execution runs as `root` while the checkout is owned by `sunilkr`. Git therefore rejected repository reads as dubious ownership. The discovery helper swallowed those errors and incorrectly reported zero candidates.

Changes:

1. Scope `safe.directory` to the exact repository for each Git invocation using `git -c`; do not modify global or system Git configuration.
2. Apply the same scoped trust to GitHub-origin discovery.
3. Compare tracked changes against `HEAD`, covering staged and unstaged changes.
4. Emit a separate review-only candidate for untracked files.
5. Keep discovery dry-run as the default; no candidate is automatically executable.

## Role boundary

Do not add `discoverer` as a new persisted agent role at this stage. The current protocol and database constrain formal roles to:

- `parent` — orchestration and authority;
- `reviewer` — independent review/verdict;
- `worker` — execution (including sibling/pool instances).

`planner` is currently an execution mode, not a persisted agent role. `discover` should remain a capability/pipeline stage that produces evidence-backed candidates. The Parent controls registration; Planner decomposes accepted work; Reviewer evaluates plans/results; workers execute only authorized tasks.

## Store boundary

The workspace has distinct stores with different purposes:

- `apps/api/data/workspace.sqlite`: application task board and formal case domain;
- `$SWARM_STATE_DIR/queue/active`: dispatch queue;
- `$SWARM_STATE_DIR/queue/cases/cases.sqlite`: SP-009 dispatch-side case registry.

Do not automatically mirror discovery candidates into all stores. A later registry-integration milestone must define the authoritative handoff, identity/fingerprint mapping, and idempotency contract before enabling writes.

## Read-only verification

State root explicitly supplied as `/home/sunilkr/.local/state/curl-ai-bridge` because the remote agent's `HOME` is `/root`.

Observed workspace database counts:

- Tasks: 353 total — 12 `todo`, 30 `blocked`, 310 `done`, 1 `closed`.
- Formal cases: 24 — all `closed`.
- Agent runs: 20 — 3 `running`, 6 `completed`, 9 `failed`, 2 `cancelled`.
- Persisted agent roles: `parent`, `reviewer`, `worker`; no `discoverer` role.

Corrected discovery dry-run found:

- `disc-dirty-tracked`: 27 modified tracked files (P1; review only).
- `disc-untracked-files`: 10 untracked files (P2; plan/review only).

The dry-run proposed 2 candidates and reported 9 existing dispatch queue items. `apply` remained false; no candidate was registered and no state file was changed by discovery.

Focused tests: 18/18 passed across discovery, case/task lifecycle, case registry, and prioritization. Syntax checks and `git diff --check` passed.

## Next milestone

**SWARM-DISCOVERY-002 — Candidate Intelligence and Registry Bridge (plan first):** add source-normalized evidence records, stable candidate identities, duplicate/dependency analysis, and an explicit Parent-reviewed handoff into the correct task/case store. Preserve read-only discovery until that bridge is tested end-to-end.

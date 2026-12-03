# SWARM-READINESS-GATE-001 — Dispatch Readiness Contract

## Purpose

A dispatch is admitted only when the selected CLI, session-selection mode, provider/model, quota pool, operator authority, workspace, and model-fallback policy have current, mutually consistent evidence. A session may be reused or created; a pre-existing session ID is not mandatory when the dispatcher is expected to create one. Quota admission is not provider health; CLI authentication is not provider reachability.

## Gate dimensions

The machine-readable report uses schema `swarm.readiness/v1` and a fail-closed `PASS` / `BLOCKED` verdict.

1. CLI runtime — selected executable exists.
2. Session registration — an explicitly pinned session ID must exist. If no session ID is pinned, the dispatcher may reuse an exact match or create a new CLI session.
3. Session binding — an explicit session pin must match CLI/provider/model/quota pool; otherwise the dispatcher must enforce those exact target fields during selection or creation.
4. Model fallback policy — the CLI must not silently leave the task-pinned model. Hermes fallback configuration is read locally with `hermes fallback list`; any configured fallback model blocks strict pinning. Other CLIs remain blocked until a local fallback-policy adapter exists.
5. Authentication — CLI-native local authentication evidence; credentials are never emitted.
6. Provider/model health — explicit healthy observation no older than six hours.
7. Quota freshness — matching pool observation no older than six hours and not marked conserve/exhausted.
8. Operator authority — current AUTH-001 mutation authorization for `/orchestrator`.
9. Workspace identity — requested root is the actual Git root.
10. Kill switch — `STOP_SWARM` must be absent.

Unknown evidence is a blocker. The six-hour observation window is configurable through the exported evaluator API for deterministic tests; no provider calls are made by this gate.

## Execution integration

`scripts/swarm-queue-run.mjs` evaluates readiness after queue selection, lease fencing, and any local mutation-plan simulation, but before spawning the CLI/provider child process. A blocked live dispatch returns exit code 5 and emits a JSON `readiness_blocked` result; no queue result is written and the task revision remains unchanged. Acquired local leases are released through the existing process-exit handlers.

Non-dispatching review/publish bookkeeping and explicit `--dry-run` diagnostics do not require provider readiness. This exception cannot authorize a model invocation: `--dry-run` remains non-dispatching.

## Authentication model

The initial local adapters are intentionally narrow:
- Codex: `codex login status`.
- OpenCode: presence of provider entries in its local auth store; secret values are not read.
- Hermes: `hermes auth status <provider>` must report a logged-in credential for the pinned provider.

Other CLIs remain `unknown` until a safe, CLI-native status adapter is added. No generic API-key requirement is imposed. A configured provider is not proof of provider/model health.

## Non-goals and safeguards

- No provider/model probes, API requests, dispatch, queue mutation, quota spending, credentials changes, or auth-store writes.
- No automatic fallback to a different model/session/pool when a pin mismatches. Hermes fallback chains are treated as model drift for strict-pinned tasks, even though Hermes itself may legitimately use them for interactive sessions.
- No bypass for stale quota/provider observations.
- No API operator-auth implementation; case/task mutation routes remain blocked until that separate foundation exists.
- No commits or pushes are performed by this work item.

## Verification

Unit tests cover the pure policy evaluator, session-create eligibility, model-fallback blocking, and queue-runner fail-closed behavior. The current task report passes CLI runtime, session selection mode, native Hermes authentication, operator authority, workspace identity, and kill-switch checks. It remains blocked by the configured Hermes fallback chain, missing fresh provider/model health, and stale quota evidence. A readiness report is diagnostic only; a `BLOCKED` result must not be manually overridden by dispatching around the gate.

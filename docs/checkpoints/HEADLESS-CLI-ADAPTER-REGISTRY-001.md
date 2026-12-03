# HEADLESS-CLI-ADAPTER-REGISTRY-001 — Completion Checkpoint

Date: 2026-12-01
Status: HCLI-01 through HCLI-06 complete; HCLI-07 dispatch integration remains gated.

## Delivered

- `apps/api/src/toolchain/dispatch/headless-cli-adapters.js` — immutable Vibe, Copilot, Codex and Hermes registry; shell-free argv builder; explicit model/session semantics; permission contract; bounded timeout metadata; output normalizer; local auth/fallback inspection.
- `apps/api/test/toolchain/headless-cli-adapters.test.js` — 16 offline tests, including a fake executable process with captured stdout/stderr and exit status.
- `docs/architecture/HEADLESS-CLI-ADAPTER-REGISTRY-001.md` — architecture, capability matrix, safety invariants and remaining frontier.
- `package.json` — `test:headless-adapters` focused test command.
- `apps/api/src/engineCatalog.js` — adapter registered under dispatch execution ownership (21 engines / 96 owned modules).
- `scripts/swarm-readiness.mjs` — local Hermes fallback parser accepts singular/plural entry counts.
- `apps/api/src/toolchain/dispatch/cli-commands.js` — clarified legacy executor boundary; no dispatch integration was performed.

## Verification

- Adapter suite: 16 passed, 0 failed.
- Swarm readiness + queue regression suite: 24 passed, 0 failed.
- Focused ESLint: PASS.
- Engine catalog audit: PASS — 21 engines, 96 owned modules.
- `git diff --check`: PASS.
- CLI help/version inspection was local-only. Installed: Vibe 3.1.5, Copilot 1.0.117, Codex 0.172.0, Hermes 0.23.4.
- Native auth evidence: Codex and Hermes/Nous confirmed. Vibe and Copilot remain UNKNOWN.
- Hermes fallback inspection: two configured fallback models; strict model pinning BLOCKED.

## Current swarm readiness

Task: `SWARM-CONSOLIDATION-005-HTTP-API-001`
Target: Hermes / Nous / `stepfun/step-3.7-flash:free` / `nous-hermes-free`; no session ID pinned.

Latest local readiness evaluation: BLOCKED, 3 critical blockers:

1. `model_fallback_policy`: Hermes has `upstage/solar-mini4:free` and `tencent/hy4-flash:free` configured.
2. `provider_model_health`: no fresh explicit healthy observation.
3. `quota_freshness`: observation missing, stale or restrictive for `nous-hermes-free`.

Session select-or-create, CLI runtime, Hermes native auth, operator authority, workspace identity and kill switch checks pass.

## Safety / non-actions

- No model/provider invocation or live provider probe.
- No API key, token or credential values read or changed.
- No session creation, queue mutation, task mutation, dispatch, retry or provider fallback.
- No Hermes config change, live database migration or service restart.
- No commit or push. Existing dirty working tree preserved.
- Existing shadow observer job was left untouched.

## Next gated frontier

HCLI-07 may integrate the registry into `dispatch-executor` only after Vibe/Copilot/Codex authentication and fallback policies have evidence adapters, Hermes fallback is governed, and external sandbox profiles are available for Vibe/Hermes. Dispatch remains prohibited until the existing readiness gate passes and the operator authorizes dispatch separately.

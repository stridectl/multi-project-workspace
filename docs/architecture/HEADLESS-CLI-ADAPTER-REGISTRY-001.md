# HEADLESS-CLI-ADAPTER-REGISTRY-001

Status: HCLI-01 through HCLI-06 implemented and offline-verified. Dispatch integration is not enabled.

## Purpose

Provide a provider-neutral contract for headless CLI orchestration without flattening native CLI semantics. Initial adapters: Mistral Vibe, GitHub Copilot CLI, OpenAI Codex CLI, and Hermes.

## Contract

`apps/api/src/toolchain/dispatch/headless-cli-adapters.js` exports:

- `HEADLESS_CLI_ADAPTERS` — immutable capability registry, including explicit unknowns.
- `getHeadlessAdapter(id)` — adapter lookup.
- `buildHeadlessInvocation(...)` — shell-free argv construction, explicit model pinning, session semantics, output mode, permission profile, and bounded execution deadline metadata.
- `normalizeHeadlessOutput(...)` — normalized text, JSON document, or JSONL events while preserving the original event records.
- `inspectNativeAuth(...)` — local/native status checks only; no credential values returned.
- `inspectFallbackPolicy(...)` — Hermes local fallback inspection; other adapters remain unknown until implemented.

## Safety invariants

1. No shell interpolation; invocation is an executable plus argv vector.
2. No automatic `--auto-approve` by default.
3. Vibe requires an externally verified sandbox whose permission mode matches the requested task mode for unattended execution; write mode additionally requires explicit authorization because its auto-approve flag is coarse-grained.
4. Copilot permissions are explicit allow/deny tool rules; read-only defaults allow `read` and deny `write`, while write mode requires an explicit tool allowlist.
5. Codex defaults to `--sandbox read-only`; `workspace-write` requires explicit permission mode.
6. Hermes requires externally verified isolation because this adapter does not yet normalize its native tool permissions.
7. Vibe resumed sessions must match the requested model; model changes require a new session.
8. Unknown authentication and fallback capabilities remain unknown and cannot satisfy readiness.
9. JSONL is parsed line-by-line and original events are retained. It is not treated as a JSON document.
10. Authentication and fallback inspection are local-only. This module does not call model/provider endpoints.
11. Adapter retries are disabled; retry decisions belong to the swarm dispatcher after idempotency and partial-side-effect reconciliation.
12. Execution deadline metadata is bounded to 1 second–1 hour; actual timeout and process-tree cancellation remain owned by the existing executor.

## Capability matrix

| Capability | Vibe | Copilot | Codex | Hermes |
|---|---|---|---|---|
| Headless prompt | `-p` | `-p` | `exec` | `-z` |
| Model pin | `--model` | `--model` | `--model` | `-m` |
| Text output | `--output text` | `-s` | stdout | stdout |
| Structured output | JSON document | JSONL | JSONL | unknown |
| Resume | `--resume` | `--resume=<id>` / `--continue` | `exec resume <id>` / `--last` | `--resume` |
| Native permission control | coarse auto-approve | allow/deny tools | sandbox | external sandbox required |
| Native auth evidence | unknown | unknown (GitHub login is not Copilot proof) | `codex login status` | `hermes auth status <provider>` |
| Fallback evidence | unknown | unknown | unknown | local `hermes fallback list` |

The matrix reflects local CLI help evidence from 2026-12-01: Vibe 3.1.5, Copilot 1.0.117, Codex 0.172.0, and Hermes 0.23.4. Re-verify flags after CLI upgrades.

## Verification

`apps/api/test/toolchain/headless-cli-adapters.test.js` covers registry shape, fail-closed validation, model/session pinning, permissions, JSON/JSONL parsing, native auth/fallback evidence, and a fake executable that runs entirely offline.

Run focused tests with:

```bash
node --test apps/api/test/toolchain/headless-cli-adapters.test.js
```

## Explicit non-goals

- No provider/model invocation or live health probe.
- No credentials, API keys, or secrets read or changed.
- No queue mutation, task dispatch, session creation, or automatic fallback.
- No CLI config changes, server restart, commit, or push.
- No readiness-gate bypass. Existing swarm readiness remains mandatory.

## Remaining frontier

HCLI-07: integrate the registry with the existing dispatch executor only after each CLI's permission and fallback adapters are complete and verified. This stage does not authorize dispatch. Model-health and quota observations remain separate readiness requirements.

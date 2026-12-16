# Door-map and proxy-fallback audit (board #493, read-only half)

Date: 2026-12-16. Scope: co-cli, multi-project-workspace (dashboard), swarm-api.
Method: read-only inspection of entrypoints, Vite configs, Tauri config and the
proxy/fallback code. No service was started, stopped or edited for this audit.
p2p transport and worker-pair unification are covered as notes at the end.

## 1. Door map (who listens where)

| Service | Port | Started by | Config source | Env override |
|---|---|---|---|---|
| co-cli backend (Flask) | 4097 | `co-cli-launch`, `uv run co.py`, `uv run backend/co_backend.py` | `backend/co_backend.py` | `PORT` |
| co-cli desktop UI (Vite) | 5174 | `co-cli-launch` (Tauri dev), `uv run co.py` | `desktop/vite.config.ts` | none (`strictPort`) |
| co-cli GUI (Tauri binary) | n/a | bare `co-cli` (`/usr/bin/co-cli`) | `desktop/src-tauri/tauri.conf.json` (`devUrl` 5174, `frontendDist` ../dist) | n/a |
| MPW dashboard (Vite) | 5173 | `./workspace web` / `dev` | `apps/web/vite.config.js` | `WEB_PORT` |
| MPW API (Node) | 3001 | `./workspace node` / `dev` | `apps/api` | `PORT` / `API_PORT` |
| MPW Python satellite | 3002 | `./workspace python` / `dev` | `apps/python` | `PYTHON_PORT` |
| swarm-api | 4100 | `swarm-api.service` (`swarm serve`) | `~/.config/systemd/user/swarm-api.service` | `SWARM_API_URL` (clients) |

The in-repo door map is the `co-cli-launch --help` text (three doors, one name);
it names 4097, 5174 and 4100 but not the dashboard trio (5173/3001/3002).

## 2. Proxy and fallback map

- **Dashboard Vite** (`apps/web/vite.config.js:8-15`): `/api` -> `localhost:3001`,
  `/satellite` -> `localhost:3002` (prefix rewritten). No proxy for swarm-api.
- **Dashboard swarm client** (`apps/web/src/swarm-client.js:6`):
  `DEFAULT_SWARM_API_URL = http://127.0.0.1:4100/api/swarm` - the browser calls
  swarm-api directly, bypassing the Vite proxy.
- **co-cli backend -> swarm-api** (`backend/swarm_control.py:30,44-45`):
  `SWARM_API_URL` (default `http://127.0.0.1:4100`), used for status/plan/next,
  worktrees, merge-readiness, quota headroom and the SSE stream.
- **$0 fallbacks** (`swarm_control.py`): CLI (`swarm status|plan|next`), local
  git scan for worktrees/merge-readiness, local ledger for quota. Every payload
  carries `source` = `swarm-api` | `cli-fallback` | `local-ledger-fallback`.
- **SSE fallback** (`swarm_control.py:1178-1226`): on upstream failure it emits
  an explicit `snapshot` event then heartbeat comments; it never leaks
  exception text and bounds line size.
- **Desktop frontend -> co-cli backend**: direct absolute origin, no Vite proxy
  (`desktop/vite.config.ts` has no `proxy`), so the browser/Tauri webview relies
  on backend CORS.

## 3. Findings

| ID | Severity | Finding | Recommendation |
|---|---|---|---|
| F1 | medium | Five hardcoded `http://127.0.0.1:4097` origins in the desktop bundle (`LicenseAgreement.tsx:14,28`, `lib/swarm.ts:1`, `lib/backend.ts:1`, `lib/config.ts:17`); only one is behind a helper. | Route all through `lib/config.ts`; allow `VITE_COCLI_BACKEND_URL` for non-default ports. |
| F2 | medium | Two origin policies in one dashboard: `/api` is proxied, swarm is called cross-origin on 4100. CORS and firewall rules differ per path. | **Resolved 2026-12-16:** `/swarm` is proxied to 4100 in `vite.config.js`; `defaultSwarmApiUrl()` uses `/swarm` in dev, keeps the direct origin for static builds, and `VITE_SWARM_API_URL` overrides both. |
| F3 | low | Door map is split across `co-cli-launch --help`, `co-cli/AGENTS.md`, `apps/web/vite.config.js` and unit files; dashboard ports are absent from the help text. | One `door-map` section in the workspace README; help text references it. |
| F4 | low | `co-cli-launch` stops the backend with `pkill -f backend/co_backend.py` (broad pattern) and `co.py` reuses an already-running backend without checking its config. | Match the exact pid/lock (`co.lock`) instead of a global pkill pattern. |
| F5 | low | Bare `co-cli` (GUI) cannot be probed with `--help`; it hangs headless. Documented, but only in co-cli docs. | Keep the warning in the door map; never add a CLI surface to the GUI binary. |
| F6 | info | Fallback payloads are explicit (`source` field) and SSE degrades visibly. This is the right pattern; no change needed. | Keep `source` mandatory in any new proxied endpoint. |
| F7 | info | `swarm next --json` is unsupported (node errors `bad option: --json`) although `swarm-cli.sh` documents `--json` for `next`. This is a naming/contract mismatch hit live during this session. | Either support `--json` in `next` or drop it from the help. |

## 4. p2p transport (note only)

Deliberately deprioritized per the workspace architecture decision. The only
in-repo mention is the naming-collisions tracker; there is no p2p code path to
audit yet. No action.

## 5. Worker-pair unification (note only)

`agents/src/scheduler.py:plan_parallel_pairs` (planning: pool pairing, quota,
hardware cap) and `agents/src/pair_runner.py` (execution: `run_pair`,
`run_delegated_review`, `verify_review_result`, session chains) are separate
layers, not duplicates: the scheduler decides, the runner executes. The real
unification question is whether `wave_plan`/`wave_dispatch` (roles v4 Phase 2b)
should consume `plan_parallel_pairs` instead of its own pool assignment. That is
a design decision for the Phase 2b follow-up, not a defect.

## 6. Suggested next slices (not done)

1. F1 config consolidation in the desktop bundle (small, testable).
2. F2 origin-policy decision (proxy vs direct 4100) before the dashboard grows.
3. F7 `swarm next --json` contract fix (small, user-visible).
4. F4 launcher lock-based shutdown (needs a careful test for the "no backend" case).

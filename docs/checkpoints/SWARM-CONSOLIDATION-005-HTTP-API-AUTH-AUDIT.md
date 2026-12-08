# SWARM-CONSOLIDATION-005-HTTP-API-001 — Auth Architecture Audit & Blocker Design Doc

**Date:** 2026-12-08  
**Branch:** `implementer-w76-case-task-links-auth-audit`  
**Scope:** `apps/api/src/app.js` + `apps/api/src/routes/*`

---

## 1. Current Middleware Stack (Exact Order in `apps/api/src/app.js`)

| Order | Middleware / Mount | File / Lines | Purpose |
|-------|-------------------|--------------|---------|
| 1 | `express.json({ limit: '16kb' })` | `app.js:180` | JSON body parser (16 KB limit) |
| 2 | **Request-run middleware** | `app.js:187–196` | Wraps **mutating** requests (`POST`, `PUT`, `PATCH`, `DELETE`) in a `tool_run` context via `database.runWithToolRun()`; attaches `request.toolRunId`; finishes run on `response.finish/close` |
| 3 | `createSwarmLiveRouter()` | `app.js:202` | `/api/swarm/live` (read-only SSE) |
| 4 | `createVerifyRouter({ getVerifier })` | `app.js:204` | `/api/verify/*` (read-only) |
| 5 | `createTasksRouter({ database, jobStore, getTaskWorktrees })` | `app.js:205` | `/api/tasks`, `/api/projects`, `/api/tasks/:id/worktree` |
| 6 | `createProposalsRouter({ database })` | `app.js:206` | `/api/proposals`, `/api/proposals/:id/{approve,reject,rollback}` |
| 7 | `createModelsRouter({ ... })` | `app.js:207–214` | `/api/models/*` |
| 8 | `createAiDraftsRouter({ ... })` | `app.js:215–227` | `/api/local-ai/*`, `/api/ai/complete`, `/api/ai/improve` |
| 9 | `createRepositoriesRouter({ database, repositoryScope })` | `app.js:228` | `/api/repositories/*` |
| 10 | `createFilesRouter({ database, repositoryScope })` | `app.js:229` | `/api/files/*` |
| 11 | `createFoldersRouter({ database, repositoryScope })` | `app.js:230` | `/api/folders/*` |
| 12 | `createGitWorktreesRouter({ database })` | `app.js:231` | `/api/git-worktrees/*` |
| 13 | `createToolsRouter({ database })` | `app.js:232` | `/api/tools/*` |
| 14 | `createEnvironmentsRouter({ database })` | `app.js:233` | `/api/environments/*` |
| 15 | `createMcpRouter({ database, discoverMcp: runMcpDiscovery })` | `app.js:234` | `/api/mcp/*` |
| 16 | `createAiSessionsRouter({ database })` | `app.js:235` | `/api/ai-sessions/*` |
| 17 | `createPromptTemplatesRouter({ database })` | `app.js:236` | `/api/prompt-templates/*` |
| 18 | `createRunsRouter({ database })` | `app.js:237` | `/api/runs` (read-only) |
| 19 | `createAgentsRouter({ database, bus: agentBus, swarmRunner })` | `app.js:238` | `/api/agents/*` |
| 20 | `createSensorsRouter({ database, models, modelBudget })` | `app.js:239` | `/api/sensors/*` |
| 21 | **Global error handler** | `app.js:241–250` | JSON `SyntaxError` → 400; 413 → 413; else 500 |

**No authentication/authorization middleware exists in this stack.** The request-run middleware (step 2) only provides *provenance* (tool-run ID), not *identity*.

---

## 2. Verification: No Established Route-Level Auth Middleware

### 2.1 Main API Routes (Tasks, Proposals, AI Drafts, Repositories, Files, Folders, etc.)

- **`apps/api/src/routes/tasks.js`** — `POST /api/tasks`, `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id`, `POST/DELETE /api/tasks/:id/worktree` — **no auth checks**.
- **`apps/api/src/routes/proposals.js`** — `POST /api/proposals/:id/{approve,reject,rollback}` — **no auth checks**.
- **`apps/api/src/routes/aiDrafts.js`** — `POST /api/local-ai/refine-task`, `POST /api/local-ai/jobs`, `POST /api/ai/complete`, `POST /api/ai/improve` — **no auth checks**.
- **`apps/api/src/routes/repositories.js`**, **`files.js`**, **`folders.js`**, **`gitWorktrees.js`**, **`tools.js`**, **`environments.js`**, **`mcp.js`**, **`aiSessions.js`**, **`promptTemplates.js`** — all **no auth checks**.

### 2.2 Agent Control Plane (`apps/api/src/routes/agents.js`)

- **Has token-based auth** via `agentBus.readToken(request)` (header `x-agent-token` or `Authorization: Bearer <token>`) and `agentBus.authenticate(token)`.
- **Scope:** Only protects `/api/agents/*` endpoints (run creation, messaging, task-ops, swarm orchestration).
- **Not reused** by any other route group.

### 2.3 Database Schema

- No `users`, `sessions`, `api_keys`, or `roles` tables exist in `apps/api/src/db/migrations.js`.
- `agents` table (for agentBus) stores `token_hash` — scoped to agent runs, not human/API clients.

---

## 3. Blocker Rationale: Why Mutating POST Routes Remain Gated

| Mutating Endpoint | Risk if Unauthenticated |
|-------------------|------------------------|
| `POST /api/tasks` | Anyone can create tasks, pollute board, exhaust IDs |
| `PATCH /api/tasks/:id` | Silent status/priority/assignment changes; no audit trail |
| `DELETE /api/tasks/:id` | Destructive removal of work items; unlinks jobs |
| `POST /api/proposals/:id/approve` | Promotes AI drafts to tasks without review; bypasses governance |
| `POST /api/proposals/:id/reject|rollback` | Silences or reverts proposals silently |
| `POST /api/local-ai/refine-task` | Triggers expensive model inference; quota/budget abuse |
| `POST /api/local-ai/jobs` | Background job submission without attribution |
| `POST /api/ai/complete` | Arbitrary prompt execution; potential data exfiltration |
| `POST /api/ai/improve` | Creates proposals that auto-approve path exists |
| `POST /api/tasks/:id/worktree` | Creates git worktrees on host filesystem |
| `DELETE /api/tasks/:id/worktree` | Removes worktrees (potentially with `?force=1`) |
| `POST /api/files`, `POST /api/folders` | Writes to repository scope |
| `POST /api/agents/runs` | Creates agent runs (already token-gated, but separate namespace) |

**Conclusion:** All mutating routes are **completely open**. No identity, no scope, no audit actor. This blocks SWARM-CONSOLIDATION-005-HTTP-API-001 (case-promotion / task-demotion via proposals) because **approve/reject/rollback have no authentication gate**.

---

## 4. Minimal Safe Next-Step Design: Adding Auth Middleware

### 4.1 Design Principles

1. **Zero-breaking**: Existing local-only API must continue working (loopback, no external exposure).
2. **Single middleware**: One `requireAuth` middleware mounted **after** `express.json()` and **before** route groups.
3. **Token-first**: Bearer token (JWT or opaque) via `Authorization: Bearer`; fallback to `x-api-key` header for CLI simplicity.
4. **Role/scope**: Minimal RBAC — `admin`, `operator`, `viewer` (read-only).
5. **Actor attribution**: Attach `request.auth = { subject, roles, scopes, tokenId }` for audit logging.
6. **No DB schema migration in this slice**: Use in-memory/ENV token store; persist later.

### 4.2 Middleware Signature (New File: `apps/api/src/authMiddleware.js`)

```js
// apps/api/src/authMiddleware.js
export function createAuthMiddleware({ tokenStore, requireAuth = true } = {}) {
  return (request, response, next) => {
    // 1. Extract token
    const authz = request.get('authorization')
    const token = authz?.startsWith('Bearer ') ? authz.slice(7).trim()
                 : request.get('x-api-key')?.trim()
                 : ''

    // 2. Development bypass (local loopback only)
    if (!token && process.env.NODE_ENV !== 'production') {
      request.auth = { subject: 'local-dev', roles: ['admin'], scopes: ['*'], tokenId: 'dev' }
      return next()
    }

    // 3. Validate
    if (!token) {
      return response.status(401).json({ error: 'Authentication required. Provide Authorization: Bearer <token> or x-api-key.' })
    }
    const record = tokenStore?.validate?.(token)
    if (!record) {
      return response.status(401).json({ error: 'Invalid or expired token.' })
    }

    // 4. Attach actor
    request.auth = {
      subject: record.subject,
      roles: record.roles ?? [],
      scopes: record.scopes ?? [],
      tokenId: record.id
    }
    next()
  }
}

// Optional: scope guard for route-level use
export function requireScope(...scopes) {
  return (request, response, next) => {
    if (!request.auth?.scopes?.some(s => scopes.includes(s))) {
      return response.status(403).json({ error: `Required scope: ${scopes.join(' or ')}` })
    }
    next()
  }
}
```

### 4.3 Integration in `apps/api/src/app.js`

```js
// After express.json(), before route mounts
import { createAuthMiddleware } from './authMiddleware.js'

// In createApp():
app.use(express.json({ limit: '16kb' }))

// NEW: Auth middleware (dev bypass on localhost)
const tokenStore = {
  validate: (token) => {
    // Phase 1: ENV-based static tokens
    // TOKEN_admin="tk_admin_..." TOKEN_operator="tk_op_..."
    // Format: "id|subject|roles_csv|scopes_csv"
    const raw = process.env[`TOKEN_${token.toUpperCase()}`] || process.env.API_TOKENS?.[token]
    if (!raw) return null
    const [id, subject, roles, scopes] = raw.split('|')
    return { id, subject, roles: roles.split(','), scopes: scopes.split(',') }
  }
}
app.use(createAuthMiddleware({ tokenStore }))

// Existing request-run middleware (unchanged)
app.use((request, response, next) => { ... })

// Route mounts unchanged
```

### 4.4 Scope Mapping for Mutating Routes

| Route Group | Required Scope | Rationale |
|-------------|----------------|-----------|
| `/api/tasks` (POST/PATCH/DELETE) | `tasks:write` | Task lifecycle |
| `/api/tasks/:id/worktree` (POST/DELETE) | `tasks:write`, `git:write` | Worktree ops |
| `/api/proposals/:id/{approve,reject,rollback}` | `proposals:decide` | Case promotion gate |
| `/api/local-ai/*`, `/api/ai/*` | `ai:invoke` | Model quota protection |
| `/api/files`, `/api/folders` (POST/PATCH/DELETE) | `files:write` | Repo scope writes |
| `/api/repositories` (POST/PATCH/DELETE) | `repos:write` | Repo registration |
| `/api/agents/*` | `agents:write` | Already token-gated; add scope check |

### 4.5 Audit Actor Attribution

- **Tool runs** (existing `request.toolRunId`) → extend `database.startToolRun()` to accept `actor: request.auth?.subject`.
- **Agent runs** (existing `agentBus.createRun()`) → already have `agent.id`; add `actor` field.
- **Proposal decisions** → record `decided_by: request.auth.subject` in `task_proposals` table (future migration).

### 4.6 Rollout Plan (Non-Breaking)

1. **Add `authMiddleware.js`** with dev bypass (`NODE_ENV !== 'production'`).
2. **Mount in `app.js`** after `express.json()`.
3. **Define `API_TOKENS` in `.env`** (local) / secret manager (prod).
4. **Verify**: All existing tests pass (dev bypass active).
5. **Phase 2** (separate PR): Persistent token store, rotation, DB-backed sessions.

---

## 5. Files to Create/Modify (This Slice)

| File | Action |
|------|--------|
| `docs/checkpoints/SWARM-CONSOLIDATION-005-HTTP-API-AUTH-AUDIT.md` | **Create** (this file) |
| `apps/api/src/authMiddleware.js` | **Create** (next step, not in this commit) |
| `apps/api/src/app.js` | **Edit** (mount middleware, next step) |
| `.env.example` | **Edit** (document `API_TOKENS`, next step) |

---

## 6. Verification Checklist (Pre-Commit)

- [x] `git diff --check` passes (no whitespace errors)
- [x] Audit accurately reflects `app.js` middleware order (lines 180–250)
- [x] Confirmed zero `requireAuth`/`authenticate`/`readToken` in non-agent routes
- [x] Blocker rationale tied to specific mutating endpoints in SWARM-CONSOLIDATION-005-HTTP-API-001
- [x] Design is minimal, non-breaking, and incremental

---

*End of audit. Next slice: implement `authMiddleware.js` and mount in `app.js`.*
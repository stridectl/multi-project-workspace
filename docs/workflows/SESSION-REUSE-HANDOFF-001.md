# SESSION-REUSE-HANDOFF-001 — Zero-New-Session CLI/Pool Query & Handoff Workflow

## Purpose
When monthly pools (`github-copilot`, `openai-codex`, `mistral-vibe`) are nearly exhausted, spawning a new CLI session just to query status or request a summary wastes quota and cold-starts context. This portable workflow inspects existing CLI-specific session stores directly at **$0 token cost**, reads the canonical handoff card, and only uses a live resume turn on an available daily pool when explicitly authorized.

## CLI-Specific Session Paths (Local Read-Only)
| CLI / Pool | Local Session Store | Zero-Session Query Method |
| :--- | :--- | :--- |
| **AGY** (`agy`) | `~/.gemini/antigravity-cli/brain/<conversation-id>/` | Read `transcript.jsonl` / artifacts or `swarm ask` |
| **Codex** (`openai-codex`) | `~/.codex/sessions/` | Read existing session JSONL (no new `codex` session) |
| **OpenCode** (`opencode`, `groq`, `nvidia`, `openrouter`) | `~/.local/share/opencode/` | Read local store or `opencode run --standalone` with explicit session ID |
| **Copilot** (`github-copilot`) | `~/.copilot/` | Read local state/logs (avoid monthly-pool turns) |
| **Vibe** (`mistral-vibe`) | `~/.vibe/` | Read local session store (avoid monthly-pool turns) |
| **Hermes** (`nous-hermes`) | `~/.hermes/` | Read local session/worktree state |
| **Swarm Handoffs** | `$SWARM_STATE_DIR/handoffs/` | `swarm handoff --read` (canonical `<=30-line` card) |

## Reusable Workflow (`workflow/v1`)
Materialized at `workflows/session-reuse-handoff.json`:
1. **`probe-cli-sessions`**: Verifies presence of all 7 CLI session stores without launching any CLI or creating a session.
2. **`read-latest-handoff`**: Reads the latest canonical handoff card via `scripts/swarm-handoff.mjs --read`.
3. **`measure`**: Runs dry-run `swarm measure` telemetry check.

## Usage
```bash
# List available workflows (confirms registration)
swarm workflow list

# Dry-run plan (default — executes nothing)
swarm workflow run session-reuse-handoff

# Execute the $0 read-only session-reuse workflow
swarm workflow run session-reuse-handoff --apply
```

## Policy Rules
- **Never** spawn a new CLI session on a monthly pool (`T2-monthly`) just to summarize or hand off.
- Prefer `$0` local transcript/handoff reads (`swarm ask`, `swarm handoff --read`) first.
- If an LLM summary is explicitly needed, resume an existing session ID or route to an available `T1-daily` pool with bounded context (`swarm pack --max-chars 8000`).

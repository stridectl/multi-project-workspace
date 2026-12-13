# Spec: SWARM-REMOTE-CONTROL-001

**Status:** Plan complete — awaiting operator authorization at each gate  
**Task:** #343 (archived/parked; plan job timed out at 300s)  
**Re-plan task:** #443  
**Priority:** P0  

---

## Problem

The remote-control implementation (parser, sources, dispatcher, poll CLI) is
complete and 145/145 tests pass, but it has never run in production. The
swarm-tick-notify overnight hook has no call to the poll CLI, no allowlist
keypair has been deployed, and no dry-run log has been collected. The original
plan job timed out before producing this document.

---

## Scope

This spec covers exactly the activation path, divided into four authorization
boundaries. Each boundary requires a separate operator verdict before the next
begins. No boundary authorizes work in a later boundary.

**Out of scope:** changes to the parser, sources, dispatcher, or poll CLI
themselves. Those are implementation-complete. Any behavioral change there
requires a new task.

---

## Authorization boundaries

### Boundary 1 — Hook wiring (dry-run only)

**What:** Add a single call to `remote-control-poll.mjs --dry-run` inside
`swarm-tick-notify`, after the overnight tick completes and before `exit "${RC}"`.

**Insertion point** (`entry/swarm-tick-notify`, ~line 140, after the
`notify-send` block and before `exit "${RC}"`):

```bash
# SWARM-REMOTE-CONTROL-001 boundary 1: dry-run poll (never executes directives)
# Replace --dry-run with --execute only after operator verdict at boundary 4.
if [ -n "${REMOTE_CONTROL_ALLOWLIST_FILE:-}" ] && [ -f "${REMOTE_CONTROL_ALLOWLIST_FILE}" ] && [ -n "${DROPBOX_DIR:-}" ]; then
  set +e
  node "${SWARM_REPOS_ROOT:-${HOME}/Code}/multi-project-workspace/scripts/remote-control-poll.mjs" \
    --dry-run \
    --allowlist-file "${REMOTE_CONTROL_ALLOWLIST_FILE}" \
    --control-file "${DROPBOX_DIR}/swarm-control.json" \
    --json \
    >> "${LOG_FILE}" 2>&1
  set -e
fi
```

The block is a no-op when `REMOTE_CONTROL_ALLOWLIST_FILE` is unset or points
to a missing file, or when `DROPBOX_DIR` is unset. All three variables must
be populated for the poller to run, so it cannot produce `invalid_control_path`
errors during the observation window.

**Does not activate execution.** `--dry-run` parses and validates directives
but never calls `dispatch()`.

**Acceptance:** `self-check` passes; cron log shows the poll block running (or
silently skipping when no allowlist is set).

---

### Boundary 2 — Allowlist keypair deployment

**What:** Generate one Ed25519 keypair for the operator identity. Deploy only
the public key into the allowlist file. The private key never leaves the
operator's machine and is never committed.

**Allowlist file format** (JSON, path set in `REMOTE_CONTROL_ALLOWLIST_FILE`):

```json
{
  "operator": {
    "publicKey": "-----BEGIN PUBLIC KEY-----\n<base64>\n-----END PUBLIC KEY-----\n"
  }
}
```

**Generation (operator-side, not automated):**

```bash
openssl genpkey -algorithm ed25519 -out remote-control-operator.pem
openssl pkey -in remote-control-operator.pem -pubout -out remote-control-operator.pub.pem
```

The public key PEM content goes into the allowlist. The private key
(`remote-control-operator.pem`) stays local and is never stored in the repo
or state directory.

**Acceptance:** `remote-control-poll.mjs --dry-run --allowlist-file <path>`
exits 0 against an empty `control.json` (no directives, no degraded state).

---

### Boundary 3 — 24-hour observation window

**What:** With boundary 1 and 2 complete, observe the cron log for at least
24 hours of overnight ticks.

**Pass criteria (all required):**

- Every poll entry shows `ok=true` or `ok=false` with `error=control_file_missing`
  (acceptable: Dropbox not synced yet).
- Zero entries with `error=missing_allowlist` after the allowlist is deployed.
- Zero entries with unexpected `rejected` items (schema errors, bad signatures,
  unknown issuers).
- No lock contention or ledger write errors.

**Fail criteria (any one fails the window):**

- Any `error=missing_allowlist` after allowlist deployment.
- Any directive with `reason=bad_signature` or `reason=unknown_issuer`.
- Any `status=failed` in the dispatcher output block.
- Cron log shows the poll block crashing the tick (exit code change, missing
  `set +e` guard, or missing output line).

**Acceptance:** Operator reviews the log segment and issues an explicit
`ACCEPT` verdict. A clean 24h window does not automatically authorize
boundary 4.

---

### Boundary 4 — Execution enablement

**What:** Replace `--dry-run` with `--execute` in the hook block added at
boundary 1. This is the only change.

**Requires:** Explicit operator `ACCEPT` verdict after boundary 3 review.
A passing observation window does not constitute authorization.

**Acceptance:** Operator issues verdict in writing (PR description, task
comment, or verdict-inbox entry). The change is committed and self-check
passes.

---

## Files changed per boundary

| Boundary | File | Change |
|---|---|---|
| 1 | `entry/swarm-tick-notify` | Add dry-run poll block (~10 lines) |
| 2 | Operator-local only | No repo or state changes |
| 3 | None | Observation only |
| 4 | `entry/swarm-tick-notify` | Replace `--dry-run` with `--execute` |

---

## What is not changed by this task

- `scripts/remote-control-parser.mjs` — no changes
- `scripts/remote-control-sources.mjs` — no changes
- `scripts/remote-control-dispatcher.mjs` — no changes
- `scripts/remote-control-poll.mjs` — no changes
- Any test file — the existing 145-test suite is the acceptance baseline

---

## Failure modes and invariants

**Poll failure must never fail the tick.** The hook block uses `set +e` /
`set -e` around the poll call and appends output to the cron log. A poll
crash produces a log entry but does not change `${RC}`.

**Missing allowlist fails closed.** `parseDirectives` returns
`degraded: true` and `missing_allowlist` when no allowlist is provided.
The poll CLI exits 1. No directive is ever accepted without a verified
issuer.

**Dry-run is non-destructive.** `--dry-run` never calls `dispatch()`,
never writes to the ledger, and never invokes any lifecycle handler.

**Execution is opt-in and gated.** `--execute` is not the default. The flag
must be explicitly present. Boundary 4 is the only authorized path to add it.

---

## Acceptance criteria (task #343 overall)

1. Boundary 1 landed, self-check green.
2. Boundary 2 complete: allowlist deployed, `--dry-run` exits 0 against empty
   control file.
3. Boundary 3 complete: 24h log reviewed, operator verdict `ACCEPT` on file.
4. Boundary 4 complete: `--execute` enabled, self-check green, operator
   verdict on file.
5. No behavioral change to the parser, sources, dispatcher, or poll CLI.
6. All 145 existing remote-control tests continue to pass throughout.

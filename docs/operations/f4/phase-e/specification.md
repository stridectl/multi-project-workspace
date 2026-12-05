# F4 Phase E — Operational Monitoring & Recovery Readiness: Specification & Acceptance Criteria (Rev 3)

**Status:** SPECIFICATION REVISED — PLANNING ONLY (strictly read-only; not an authorization to implement or activate)  
**Baseline:** F4 Phase C & Phase D CLOSED (`multi-project-workspace` `master` @ `c5050f4`, `entry` `main` @ `4689260`, Generation-2 canonical authority `18abb305-2f62-45ec-9d98-07d460327b91` chained to immutable V1 `bd39ee85-b47c-47d5-9a1d-08ff5dba628c`)  
**Live System Posture:** 15-minute `swarm-overnight.timer` remains active and untouched.

---

## 1. Scope, Objectives & Explicit Non-Goals

### Objectives
1. Provide **deterministic, read-only, CLI/local-only operational visibility** into the live Generation-2 canonical scheduler without generating per-tick noise on `queue_idle`.
2. Define **machine-readable health classifications** (`CRITICAL`, `UNKNOWN`, `PAUSED`, `DEGRADED`, `HEALTHY`) with explicit deterministic precedence over authoritative F4 signals.
3. Document **manual, separately authorized, evidence-backed forward-recovery procedures** for every credible F4 failure class (documentation only in E1; never executed by monitoring).
4. Validate all monitoring and summary logic **offline against synthetic fixtures** with zero network access and zero filesystem mutations.

### Explicit Non-Goals
- No changes to the F4 Generation-2 authority model, V1/V2 manifests, markers, witnesses, or canonical-only namespace allowlist.
- No modification to `swarm-overnight.timer` cadence, `swarm-overnight.service` execution contract, or `swarm-tick-notify` idle-tick suppression (`notify = !isIdle || anyFailed`).
- No automated self-healing, automatic lock reclamation, automatic rollback, or automatic timer/service restart.
- No desktop notifications, Dropbox writes, or daily systemd timer activation in E1 (all separately gated).
- No provider probes, network calls (`git fetch`/`pull`), credential changes, queue task dispatches, or legacy-state cleanup.

---

## 2. Daily Health Summary Requirements

A strictly read-only, manual on-demand CLI (`swarm-health-summary` — design name, not yet implemented) collects a local point-in-time snapshot and emits structured JSON plus a concise CLI text summary.

### Required Signals & Freshness Limits
| Category | Signals Captured | Freshness / Evaluation Rule |
|---|---|---|
| **Observation Metadata** | `observed_at` (ISO-8601 UTC), `now_ms` | Captured once at invocation start (injectable via `--now` in tests). |
| **Scheduler & Service** | `swarm-overnight.timer` enabled/active state, next trigger; `swarm-overnight.service` last exit status, `Result`, last exit timestamp | Point-in-time from local `systemctl --user show`; missing/unreadable → `UNKNOWN`. |
| **Tick Telemetry** | Last tick timestamp, status (`idle` / `done` / `failed` / `deferred`), `stopReason`, `ticksExecuted`, `consecutiveFailures` (`active/overnight/overnight-report.json` & `last-tick-status.txt`) | `age_seconds < 1800` (`< 30m`) → `fresh`; `>= 1800` (`>= 30m`) → `stale` (`DEGRADED` when timer active). Exit-0 `deferred` ticks refresh liveness and surface `status: "deferred"`. Missing/malformed → `UNKNOWN`. |
| **Authority Chain** | `SWARM_STATE_LAYOUT`, `SWARM_MIGRATION_GENERATION=2`, `resolveVerifiedCanonicalContext()`, `operation_id`, `parent_operation_id`, V1/V2 marker-witness agreement | Point-in-time verification at `observed_at`. Under an **accessible** state/backup root, confirmed absence (`ENOENT`) or mismatch/tampering of V2 marker, witness, or manifest → **`CRITICAL`**. Inaccessible/unmounted root or unreadable (`EACCES`/`EIO`) authority evidence → **`UNKNOWN`**. |
| **State-I/O Journal** | `ledger/state-io-journal.jsonl` via read-only `inspectCanonicalWriteJournal()`: `status` (`clean`/`blocked`), attempts, unresolved count, foreign `operation_id` check | Point-in-time at `observed_at`; `blocked`/unresolved > 0/foreign op → `CRITICAL`; unreadable/malformed → `UNKNOWN`. |
| **SQLite Integrity (WAL-Safe Read-Only)** | `PRAGMA integrity_check` on `active/queue/cases/cases.sqlite` and `queue/cases/cases.sqlite`, plus observational `-wal`/`-shm` sidecar presence | Open strictly read-only without creating, altering, or checkpointing `-wal`/`-shm` sidecars. **Never** use `immutable=1` to silently bypass an existing `-wal` file: if a `-wal` sidecar exists and cannot be read safely in read-only mode (including committed WAL state) without creating/altering sidecars, return **`UNKNOWN`** so `integrity_check` never reports a stale main DB file as `HEALTHY`. `immutable=1` is permitted only when no `-wal` file is present. Integrity failure → `CRITICAL`. |
| **Guards & Locks** | Active `overnight/STOP_SWARM` or `ledger/STOP_SWARM` (incl. broken symlinks); `ledger/orchestrator.lock.json` & `ledger/quota-ledger.lock.json` presence, expiry, holder PID liveness | Absent locks are normal (`fresh`). Valid lease + live PID → active/normal. Expired lease + dead PID (`ESRCH`, via injected `isPidAlive` in tests) → `CRITICAL` (monitoring never reclaims locks). Unreadable/corrupt lock JSON → `UNKNOWN`. |
| **Dispatch State Dir** | `DISPATCH_STATE_DIR` existence, non-symlink check (`lstat`), owner (`uid === current user`), and mode `0700` | Point-in-time at `observed_at`; symlink at `DISPATCH_STATE_DIR` → **`CRITICAL`**; missing, wrong owner, or mode `!= 0700` → **`DEGRADED`**. |
| **Repository Sync (Local Only)** | Local Git worktree cleanliness (`GIT_OPTIONAL_LOCKS=0 git --no-optional-locks status --porcelain`) and local tracking-ref comparison (`HEAD` vs local `origin/master` / `origin/main`) for `multi-project-workspace` and `entry` | Local Git metadata only with optional locks disabled — **zero** index refresh, `.git/index.lock` writes, `fetch`, `pull`, `checkout`, or worktree mutation. Dirty or diverged from local tracking ref → `DEGRADED`; unreadable repo → `UNKNOWN`. |
| **Dropbox Service (Observational)** | `dropbox.service` active state (observational only in CLI-only E1) | Recorded for visibility; **optional** in E1 (does not degrade `HEALTHY` while E1 delivery is CLI-only). |

### Read-Only & Determinism Constraints
- **Strictly read-only:** Zero writes to `~/.local/state/curl-ai-bridge/`, backup roots, SQLite DBs/sidecars, or Git worktrees; hashes, sizes, mtimes, and directory entries remain unchanged.
- **No network access:** All checks operate strictly on local filesystem and local systemd/Git metadata.
- **Missing evidence fails honestly:** Missing, unreadable, or malformed required evidence is reported as `UNKNOWN`, never as passing.
- **Deterministic:** Identical fixture inputs + injected `--now` clock produce byte-identical JSON output.

---

## 3. Monitoring Signals & Health Classifications

### Explicit Classification Precedence (Deterministic)
When multiple conditions coexist, **highest severity always wins** in this exact order:

```text
CRITICAL > UNKNOWN > PAUSED > DEGRADED > HEALTHY
```

| Classification | Trigger Conditions |
|---|---|
| **`CRITICAL`** | Any of: Generation-2 authority mismatch, tamper, or confirmed missing (`ENOENT`) V2 marker/witness/manifest under an accessible state/backup root; `ledger/state-io-journal.jsonl` `blocked` / unresolved attempts > 0 / foreign `operation_id`; either `cases.sqlite` fails `PRAGMA integrity_check`; `swarm-overnight.service` last exit `!= 0` or `consecutiveFailures > 0`; stale/orphaned lock (expired lease **and** dead PID); forbidden symlink at canonical state/log/SQLite/journal paths or `DISPATCH_STATE_DIR` (anything other than approved `sessions/agy-sessions.json → swarm-sessions.json` or stop-switch paths). |
| **`UNKNOWN`** | No `CRITICAL` fault, but required scheduler, journal, SQLite (including an existing `-wal` sidecar that cannot be safely read in read-only mode), lock, or authority evidence is unreadable/malformed or its root is inaccessible/unmounted. Absent optional sidecars (`-wal`/`-shm`) or absent locks do **not** trigger `UNKNOWN`. |
| **`PAUSED`** | No `CRITICAL` or `UNKNOWN` condition, and either: active or broken symlink/file at `overnight/STOP_SWARM` or `ledger/STOP_SWARM`, OR `swarm-overnight.timer` is `inactive` / `disabled`. (Intentionally outranks `DEGRADED`, e.g., a paused scheduler with tick age `>= 30m` reports `PAUSED`.) |
| **`DEGRADED`** | No `CRITICAL`, `UNKNOWN`, or `PAUSED` condition, and any of: last completed tick age `>= 30 minutes` (`>= 1800s`, i.e., 2 missed 15-minute ticks) while timer is active; `multi-project-workspace` or `entry` has local uncommitted changes or differs from its local upstream tracking ref; `DISPATCH_STATE_DIR` missing or permissions `!= 0700`. |
| **`HEALTHY`** | Timer active & enabled; last completed tick age `< 30 minutes` (`< 1800s`); Generation-2 authority valid; state-I/O journal `clean` (0 unresolved); both SQLite DBs `ok` (read-only, WAL-safe); no active `STOP_SWARM` or stale locks; `DISPATCH_STATE_DIR` present with mode `0700`; both repos clean & synced with local tracking refs. (`dropbox.service` is observational/optional in CLI-only E1.) |

---

## 4. Notification & Idle-Suppression Policy

1. **Existing 15-minute tick behavior (unchanged; E1 adds no notification coverage):**
   - `swarm-tick-notify` continues to evaluate `notify = !isIdle || anyFailed`.
   - Ordinary `queue_idle` ticks produce **zero** desktop or Dropbox notifications.
   - Existing immediate `CRITICAL` alerts on 15-minute tick failures remain handled by `swarm-tick-notify` as already deployed; E1 does not modify or expand notification triggers.
2. **E1 daily summary delivery:**
   - **CLI/local only** (manual on-demand execution).
   - Desktop (`notify-send`), Dropbox (`swarm-dropbox-sync.mjs`), and any daily systemd timer remain separately gated future enhancements.

---

## 5. Recovery Readiness & Authorization Boundaries (Descriptive Only in E1)

> **IMPORTANT:** Every operational action below is a **separately authorized manual recovery procedure**. E1 **only documents** this runbook; the health summary CLI never executes, repairs, reclaims locks, touches guards, runs canaries, or restarts services/timers.

### Explicit Authorization Boundaries
- **Health summary CLI:** Strictly read-only.
- **Recovery runbook (E1 deliverable):** Descriptive documentation only.
- **Guard placement / removal (`STOP_SWARM`):** Separately authorized operational action.
- **Canary execution:** Separately authorized operational action (must never bypass stop-switch conditions).
- **Timer stop / restart:** Separately authorized operational action.
- **Recovery completion:** Requires fresh read-only evidence and explicit operator confirmation.

### Standard Manual Forward-Recovery Procedure (Reference Only)
1. **Pre-intervention snapshot (when circumstances permit):** Capture currently available read-only evidence (health summary JSON, journal state, `systemctl --user` status) before operational changes. If immediate containment is necessary, containment takes priority and the pre-intervention snapshot may be unavailable (document this in the incident log).
2. **Halt & drain (separately authorized):** Place `STOP_SWARM` (`0600`) in **both** `overnight/` and `ledger/` and stop `swarm-overnight.timer`. **Stopping the timer does not terminate an already-running `swarm-overnight.service` oneshot** — verify that the service has exited (`inactive`) before proceeding. Terminating an in-flight service requires a separate explicit authorization decision.
3. **Post-quiescence snapshot (before further recovery mutations):** After guard placement, timer stop, and verified service exit, capture the resulting read-only state (health summary JSON, `ledger/state-io-journal.jsonl`, `journalctl` excerpt, and SHA-256 hashes of affected files) into `<BACKUP_ROOT>/incidents/<timestamp>/`.
4. **Preserve immutability:** Never edit or delete V1 (`bd39ee85…`) or V2 (`18abb305…`) manifests, markers, witnesses, C1 receipt, or C1 journal.
5. **Forward-only recovery:** Never revert by unsetting `SWARM_STATE_LAYOUT` or `SWARM_MIGRATION_GENERATION`. Repair canonical state, reconcile journal, or advance to Generation 3 if a new baseline rebase is ever required.
6. **Verify & resume (each step separately authorized):** Run read-only health summary (`PAUSED`, zero `CRITICAL` faults) → obtain separate authorization to temporarily lift guards and execute a bounded canary (never bypassing systemd `ConditionPathExists=!` stop-switch conditions and never as an automatic monitoring action), immediately restoring guards afterward → after operator confirmation of fresh evidence, lift both `STOP_SWARM` guards (preserving them as `0600` audit copies) and restart `swarm-overnight.timer`.

---

## 6. Failure Scenarios & Acceptance Criteria

| Scenario | Expected Classification | Manual Recovery Evidence & Action (Reference Only) |
|---|---|---|
| **S1: Unresolved journal attempt** (`attempted` / `commit_uncertain` without `committed`) | `CRITICAL` | Inspect `attempt_id`, `target_rel`, pinned `(dev, ino)` via read-only `inspectCanonicalWriteJournal()`; verify on-disk target hash; record operator reconciliation. |
| **S2: Authority mismatch / missing V2 marker or witness** | `CRITICAL` | Halt timer; verify `<BACKUP_ROOT>` and `active/.migration-cutover-v2.json`; never fall back to V1. |
| **S3: SQLite `integrity_check` failure** | `CRITICAL` | Halt timer; restore from latest WAL-safe online backup in `backups/sqlite/` or `<BACKUP_ROOT>/c1-sqlite-backups/`; re-verify `integrity_check = ok`. |
| **S4: Stale orchestrator / quota-ledger lock** (expired + dead PID) | `CRITICAL` | Confirm holder PID is dead (`ESRCH`) and lease expired; reclaim via explicit lock CLI (never by monitoring). |
| **S5: Active `STOP_SWARM` or broken symlink at stop path** | `PAUSED` | Confirm whether maintenance is intentional; inspect provenance of any broken symlink before removal. |
| **S6: Timer active but last completed tick age `>= 30 min`** | `DEGRADED` | Inspect `journalctl --user -u swarm-overnight.service` and `/tmp/swarm-overnight.lock` for hung process. |

### Measurable Phase E Acceptance Criteria (For Future E1 Gate)
1. **No network access:** Summary CLI runs 100% offline from local evidence only.
2. **No live-state dependency in tests:** Synthetic fixtures cover every classification without touching `~/.local/state/curl-ai-bridge/`, `~/.config/systemd/user/`, or Dropbox.
3. **No filesystem mutation:** Fixture file hashes, sizes, mtimes, and directory entries are verified identical before and after execution.
4. **WAL safety:** Read-only SQLite inspection does not create, alter, or checkpoint `-wal`/`-shm` sidecars; inaccessible WAL state returns `UNKNOWN`.
5. **Deterministic precedence:** Simultaneous multi-fault fixtures always resolve strictly by `CRITICAL > UNKNOWN > PAUSED > DEGRADED > HEALTHY`.
6. **Boundary tests:** Tick ages of `29:59` (`1799s`), `30:00` (`1800s`), and `30:01` (`1801s`) produce `HEALTHY`, `DEGRADED`, and `DEGRADED` respectively.
7. **Missing/bad evidence separation:** Missing, unreadable, malformed, and stale evidence are each tested separately and never reported as passing.
8. **No automatic recovery:** Every simulated failure leaves fixture state, locks, guards, and services completely unchanged.
9. **Regression compatibility:** Existing `swarm-tick-notify` idle-suppression behavior, `tests/workspace-federation/`, full `apps/api` suite, and `git diff --check` all pass.
10. **Recovery runbook:** Documented in-repo and cross-checked against actual CLI/resolver exports.

---

## 7. Offline / Synthetic Verification Strategy

- Isolated temporary roots (`mkdtempSync`) with synthetic Generation-2 manifests, markers, witnesses, journals, SQLite DBs (including WAL-mode fixtures), and injected `systemctl`, `git`, `isPidAlive(pid)`, and `now()` providers.
- Before/after directory tree snapshot (paths, sizes, mtimes, SHA-256 hashes) asserting zero mutations.
- Full matrix coverage: `HEALTHY`, `DEGRADED` (`30:00`/`30:01` stale tick, dirty repo, `DISPATCH_STATE_DIR` mode != `0700`), `PAUSED` (real `STOP_SWARM`, broken symlink, inactive timer, `PAUSED` + stale tick precedence), `UNKNOWN` (missing, unreadable, malformed evidence, inaccessible WAL), and `CRITICAL` (unresolved journal, V2 witness mismatch, corrupt SQLite, failed service exit, stale dead-PID lock, forbidden canonical symlink).

---

## 8. Operational Safety Boundaries & Authorization Gates

| Gate | Scope | Current Status |
|---|---|---|
| **E0 (This artifact — Rev 3 Final)** | Read-only specification & acceptance criteria | **ACCEPTED** |
| **E1 (Implementation & Offline Tests)** | Repo-only CLI (`swarm-health-summary`), recovery runbook doc, offline synthetic tests | **NOT AUTHORIZED** |
| **E2 (Publication)** | Commit & push E1 changes after review | **NOT AUTHORIZED** |
| **E3 (Optional Delivery / Daily Timer)** | Desktop/Dropbox delivery or daily systemd timer (if desired later) | **NOT AUTHORIZED** |

---

## 9. Dependencies, Risks & Finalized E1 Decisions

### Dependencies
- Existing Generation-2 resolver exports in `scripts/swarm-state-dual-resolver.mjs` and layout registry in `scripts/swarm-state-paths.mjs`.
- `better-sqlite3` (strictly read-only, WAL-safe).
- Local `systemctl --user` (read-only `show` / `is-active`) and local `git` metadata only.

### Finalized E1 Decisions
1. **Daily summary delivery (E1):** **CLI/local only** (desktop & Dropbox remain separately gated).
2. **Scheduling scope (E1):** **Manual on-demand CLI first** (any daily systemd timer separately gated).
3. **Stale-tick `DEGRADED` threshold:** **30 minutes** (`< 30m` healthy; `>= 30m` `DEGRADED`; missing/unreadable evidence `UNKNOWN`; never auto-restart).

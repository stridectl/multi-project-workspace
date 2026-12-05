# F4 Phase C0 — Maintenance-Window Runbook & Pre-Flight Checklist

**Status:** PLANNING ONLY (strictly read-only; no live-state mutations, no systemd/timer operations, no C1 rebase, no commits/pushes)  
**Active Default Layout:** `SWARM_STATE_LAYOUT=legacy` (unchanged)  
**Scope Boundary:** C0 establishes and verifies a frozen, idle, lock-free maintenance window. **C1 live rebase** and **C2/C4 canonical activation** remain separately gated.

---

## 1. C0 Entry Criteria & Required Approvals

C0 execution may begin **only** when all of the following are satisfied:

1. **Explicit C0 execution authorization** granted by the operator (separate from this planning artifact).
2. **Published C3 baseline verified** in both repositories (`multi-project-workspace` and `entry`).
3. **No active operator work** modifying `~/.local/state/curl-ai-bridge/` (queue, cases, lessons, lifecycle, overnight reports).
4. **Backup root confirmed** (`SWARM_MIGRATION_MANIFEST_ROOT` / `SWARM_MIGRATION_WITNESS_ROOT`) with sufficient free disk space for WAL-safe SQLite online backups, C1 receipt, V2 manifest, and C1 journal.
5. **Operator decision prepared** for the 1 differing record in `queue/cases/cases.sqlite` (`promote_legacy` vs. `retain_canonical`) — required before C1, verified as a readiness prerequisite during C0.

---

## 2. Repository & Upstream State Verification (Read-Only)

Run read-only Git checks on both repositories before touching any timer:

```bash
# 1. multi-project-workspace
git -C /home/sunilkr/Code/multi-project-workspace status -sb
git -C /home/sunilkr/Code/multi-project-workspace rev-parse HEAD origin/master
# Expected: HEAD == origin/master == 8453af8 (clean worktree)

# 2. entry
git -C /home/sunilkr/Code/entry status -sb
git -C /home/sunilkr/Code/entry rev-parse HEAD origin/main
# Expected: HEAD == origin/main == 4689260 (only pre-existing unrelated docs if any; swarm-tick-notify clean)
```

**Pass condition:** Both repositories match their published C3 commits and upstreams, with zero uncommitted changes to F4/C3 code or `swarm-tick-notify`.

---

## 3. V1 / V2 Authority, Marker, Witness, Manifest & Receipt Evidence (Read-Only)

Verify that V1 authority is intact and V2 authority has **not** been prematurely committed:

| Artifact | Expected Location | Expected State at C0 |
|---|---|---|
| V1 Manifest | `<BACKUP_ROOT>/pre-migration-manifest.json` | Exists; valid V1 digest `990a0797…f5c1366`; 398 regular files + 1 approved symlink |
| V1 Marker | `~/.local/state/curl-ai-bridge/active/.migration-cutover-v1.json` | Exists; `operation_id = bd39ee85-b47c-47d5-9a1d-08ff5dba628c`; matches V1 witness |
| V1 Witness | `<BACKUP_ROOT>/cutover-commit-witness.json` | Exists; matches V1 marker |
| V1 Journal | `<BACKUP_ROOT>/migration-journal.jsonl` | Exists; `inspectDurableJournal()` = `clean` (2 historical `reconciliation_blocked` diagnostics preserved) |
| V2 Marker | `~/.local/state/curl-ai-bridge/active/.migration-cutover-v2.json` | **ABSENT** (required for one-time C1 rebase) |
| V2 Witness | `<BACKUP_ROOT>/cutover-commit-witness-v2.json` | **ABSENT** |
| C1 Receipt | `<BACKUP_ROOT>/c1-reconciliation-receipt.json` | **ABSENT** |
| C1 Journal | `<BACKUP_ROOT>/c1-rebase-journal.jsonl` | **ABSENT** |

**Pass condition:** V1 chain verifies cleanly; all four V2/C1 artifacts are absent; `SWARM_STATE_LAYOUT` remains `legacy` in the live environment.

---

## 4. Six C1 Destinations — Read-Only Hash & Provenance Inventory

Capture SHA-256 hashes (via `sha256sum`, read-only) of **both** legacy and canonical copies for all 6 authorized C1 destinations **after** the maintenance window is frozen:

| # | Legacy Path | Canonical Path | C1 Action | C0 Read-Only Check |
|---|---|---|---|---|
| 1 | `lessons/decision-lessons.jsonl` | `active/lessons/decision-lessons.jsonl` | `jsonl_suffix_append` | Canonical hash == V1 hash; legacy begins with exact V1 bytes; suffix is valid JSONL |
| 2 | `lifecycle-transitions.jsonl` | `ledger/lifecycle-transitions.jsonl` | `jsonl_suffix_append` | Canonical hash == V1 hash; legacy begins with exact V1 bytes; suffix is valid JSONL |
| 3 | `overnight/overnight-report.json` | `active/overnight/overnight-report.json` | `telemetry_sync` | Canonical hash == V1 hash; both are regular files (non-symlinks) |
| 4 | `overnight/last-tick-status.txt` | `active/overnight/last-tick-status.txt` | `telemetry_sync` | Canonical hash == V1 hash; both are regular files (non-symlinks) |
| 5 | `overnight/cron.log` | `active/overnight/cron.log` | `telemetry_sync` | Canonical hash == V1 hash; both are regular files (non-symlinks) |
| 6 | `queue/cases/cases.sqlite` | `active/queue/cases/cases.sqlite` | `sqlite_decision` | Both pass `PRAGMA integrity_check = ok`; record exact differing row & columns |

Also verify no **7th** legacy file has drifted since V1 (`392/392` other V1 regular files still match V1 SHA-256) and `sessions/agy-sessions.json → swarm-sessions.json` remains intact.

---

## 5. Backup, SQLite Integrity, WAL & Recovery-Readiness Checks

Before exiting C0 into C1:

1. **SQLite Integrity (read-only):** Run `PRAGMA integrity_check` on both `queue/cases/cases.sqlite` and `active/queue/cases/cases.sqlite` (must return `ok`).
2. **WAL Sidecar Inspection (read-only):** Check for `-wal` / `-shm` files alongside both SQLite databases; confirm no open writer processes hold locks (`fuser` / `lsof` read-only check).
3. **Backup Destination Readiness:** Verify `<BACKUP_ROOT>` is writable by `sunilkr`, non-symlinked, and has sufficient free space for two full `cases.sqlite` online backups + V2 artifacts.
4. **Dispatch State Directory Check:** Check `~/.local/state/mpw-dispatch-state` (will be provisioned `0700` owned by `sunilkr` during C2; confirm no conflicting symlink exists).
5. **Forward-Recovery Readiness:** Confirm V1 backup artifacts are read-only/intact and that stopping `swarm-overnight.timer` + placing `STOP_SWARM` in both `overnight/` and `ledger/` is understood as the immediate halt mechanism.

---

## 6. Maintenance-Window Sequencing, Stop Conditions & Abort Criteria

*(Executed **only** after explicit C0 execution authorization is granted)*

### Sequencing
1. **Place dual stop switches:** Create `overnight/STOP_SWARM` and `ledger/STOP_SWARM` (halts any new tick via both systemd `ConditionPathExists=!` and `swarm-tick-notify`).
2. **Pause timer:** `systemctl --user stop swarm-overnight.timer` (do not disable permanently; just stop for the maintenance window).
3. **Drain in-flight oneshot:** Poll `systemctl --user is-active swarm-overnight.service` until `inactive` (stopping the timer does **not** kill an already-running oneshot).
4. **Verify lock-free & process-free state:**
   - Confirm no `swarm-overnight`, `swarm-queue-run`, or `swarm-relay` processes are running.
   - Confirm `/tmp/swarm-overnight.lock` is unheld.
   - Confirm `orchestrator.lock.json`, `quota-ledger.lock.json`, and `relay-ring.lock.json` are absent (no active leases).
5. **Capture C0 frozen evidence bundle:** Record the 6-destination hashes, 392-file non-drift check, SQLite integrity results, and timestamp into a read-only C0 evidence log.

### Immediate Abort Criteria (Halt & Do Not Proceed to C1)
- Any in-flight `swarm-overnight.service` fails to drain cleanly or holds an active lock.
- Any canonical preimage among the 5 file destinations does **not** match its V1 hash.
- Either JSONL ledger (`lessons` or `lifecycle`) fails the V1 prefix check or has malformed JSONL suffix lines.
- Any unexpected 7th legacy file has mutated since V1.
- Either `cases.sqlite` fails `PRAGMA integrity_check`.
- Any symlink is detected at `active/overnight/`, `active/overnight/cron.log`, or any target path.
- Any V2 marker/witness/receipt already exists.

**On abort:** Keep `swarm-overnight.timer` stopped and both `STOP_SWARM` files in place; do **not** run C1 or modify systemd units.

---

## 7. Explicit Phase Separation

| Phase | Scope | Current Status |
|---|---|---|
| **C0 (Planning — this artifact)** | Runbook, pre-flight checklist, READY/NOT READY criteria | **COMPLETE (read-only)** |
| **C0 (Execution)** | Place dual `STOP_SWARM`, stop timer, drain oneshot, verify lock-free, capture frozen hashes | **NOT AUTHORIZED** |
| **C1 (Live Rebase)** | Run one-time 6-destination `executeC1Rebase()`, WAL-safe SQLite backups + operator decision, commit V2 authority | **NOT AUTHORIZED** |
| **C2 (Systemd Convergence)** | Install `swarm-overnight.service` from draft (`SWARM_STATE_LAYOUT=canonical`, `SWARM_MIGRATION_GENERATION=2`), `daemon-reload` | **NOT AUTHORIZED** |
| **C4 (Controlled Canary)** | Read-only preflight, stop-switch test, bounded canary tick, inspect `ledger/state-io-journal.jsonl`, resume timer | **NOT AUTHORIZED** |

---

## 8. READY / NOT READY Decision Framework (For C0 Execution Gate)

| Gate Check | Required for **READY** | Result if Failed |
|---|---|---|
| Published C3 repos (`8453af8`, `4689260`) clean & synced | YES | **NOT READY** |
| V1 manifest, marker, witness, journal intact & matching | YES | **NOT READY** |
| V2 marker, witness, receipt, C1 journal all absent | YES | **NOT READY** |
| Dual `STOP_SWARM` placed & `swarm-overnight.timer` stopped (at C0 exec) | YES | **NOT READY** |
| `swarm-overnight.service` inactive & zero active locks/processes | YES | **NOT READY** |
| All 5 canonical file preimages == V1 hashes; 2 JSONL prefixes valid | YES | **NOT READY** |
| Zero unexpected drift outside the 6 authorized C1 destinations | YES | **NOT READY** |
| Both `cases.sqlite` pass `PRAGMA integrity_check = ok` | YES | **NOT READY** |
| Operator SQLite decision (`promote_legacy` \| `retain_canonical`) recorded | YES (for C1) | **NOT READY for C1** |

- **READY:** All rows satisfied → C0 window is verified frozen and safe to request separate **C1 live rebase authorization**.
- **NOT READY:** Any row fails → Keep timer stopped and dual `STOP_SWARM` active; resolve the specific blocker before re-evaluating.

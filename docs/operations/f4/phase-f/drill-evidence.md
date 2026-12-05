# F4 Phase F — Offline Recovery Drill Evidence & Repository Provenance

**Recorded:** 2026-12-05  
**Scope:** Strictly offline synthetic fixtures + read-only provenance inspection (zero production state, timer, or Generation-2 authority changes; uncommitted).

---

## 1. Five Offline Recovery Drills (`tests/workspace-federation/f4-phase-f-drills.test.mjs`)

| Drill | Scenario | Detection | Recovery Verification | Result |
|---|---|---|---|---|
| **Drill 1** | Unresolved `commit_uncertain` in `ledger/state-io-journal.jsonl` | `CRITICAL` (`journal.state=critical`, `unresolved=1`) | Manual terminal reconciliation → `inspectCanonicalWriteJournal()=clean`, `HEALTHY` | **PASS** |
| **Drill 2** | Missing V2 marker (accessible root) vs. unreadable backup root (`EACCES`) | `CRITICAL` vs. `UNKNOWN` (zero V1 fallback) | Confirmed distinct classifications | **PASS** |
| **Drill 3** | Corrupt canonical `cases.sqlite` | `CRITICAL` (`sqlite.canonical.state=corrupt`) | Restored from WAL-safe online `backupOne()` → `ok`, `HEALTHY` | **PASS** |
| **Drill 4** | Expired `ledger/orchestrator.lock.json` with dead PID (`ESRCH`) | `CRITICAL` (monitoring never auto-reclaimed lock) | Manual reclaim → `HEALTHY` | **PASS** |
| **Drill 5** | Broken symlink at `ledger/STOP_SWARM` | `PAUSED` (monitoring never auto-removed symlink) | Manual removal after provenance check → `HEALTHY` | **PASS** |

### Defect Caught & Fixed by Drill 3
- `inspectSqliteIntegrity()` in `scripts/swarm-health-summary.mjs` previously classified thrown `SQLITE_CORRUPT` / `SQLITE_NOTADB` exceptions as `UNKNOWN` instead of `corrupt` (`CRITICAL`). Fixed and verified by all **61/61** F4 workspace-federation tests.

---

## 2. Repository Provenance Disposition

- **`multi-project-workspace`:** Modified `docs/operations/f4/README.md`, `scripts/swarm-health-summary.mjs` (Drill 3 fix), and untracked `docs/operations/f4/phase-f/` + `tests/workspace-federation/f4-phase-f-drills.test.mjs`. Clean `git diff --check`; ready for separate commit/push authorization.
- **`entry` (`/home/sunilkr/Code/entry`):** `HEAD == origin/main == 4689260`. The 4 deleted `Docs/*.md` files and 3 untracked `Docs/` items (`A multi agent headless.txt`, `F1-control-plane-design-v1.0.0/`, `keep/`) are user reference documents unrelated to F4. **Disposition:** `preserve_user_work_do_not_clean`.

---

## 3. Baseline Observation Status
- **Day 0** accepted (`2026-12-05T03:29:06Z`); both live timers (`swarm-overnight.timer` 15m and `swarm-health-summary.timer` 09:00 IST daily) remain active and untouched for the 7-day observation window.

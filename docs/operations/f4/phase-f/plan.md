# F4 Phase F — Operational Readiness Plan

**Status:** PLAN DRAFT (read-only planning; implementation separately gated)  
**Baseline:** F4 Phases B, C, D, and E (E0–E3) complete; Generation-2 canonical authority (`18abb305-2f62-45ec-9d98-07d460327b91`) active on 15-minute `swarm-overnight.timer`, with daily 09:00 IST `swarm-health-summary.timer` active.

---

## 1. Objectives

1. **Establish operational baselines** from accumulated daily health-summary outputs and 15-minute overnight tick telemetry.
2. **Validate classification handling** across `CRITICAL`, `UNKNOWN`, `DEGRADED`, `PAUSED`, and `HEALTHY` in realistic operational scenarios.
3. **Tabletop-validate the recovery runbook** ([recovery-runbook.md](../phase-e/recovery-runbook.md)) against synthetic failure drills without touching live state.
4. **Define evidence retention and incident reporting** standards under `<BACKUP_ROOT>/incidents/`.
5. **Keep automated recovery disabled:** All remediation, lock reclamation, guard changes, and timer restarts remain strictly manual and explicitly authorized.

---

## 2. Operational Baseline Metrics

Track over a 7-day rolling observation window (read-only):

| Metric | Expected Healthy Baseline | Escalation Trigger |
|---|---|---|
| Daily health classification | `HEALTHY` (or `DEGRADED` only if known non-F4 repo docs are dirty) | Any `CRITICAL` or `UNKNOWN` |
| 15-minute tick exit code | `0` (`queue_idle` or bounded task completion) | Any nonzero exit or `consecutiveFailures > 0` |
| `ledger/state-io-journal.jsonl` | `clean`, `unresolved: 0`, `foreignOperationCount: 0` | Any unresolved or foreign attempt |
| Canonical & legacy `cases.sqlite` | `integrity_check = ok` (read-only, WAL-safe) | Any failure or persistent unreadable WAL (`UNKNOWN`) |
| `swarm-overnight.timer` & `swarm-health-summary.timer` | Both `active (waiting)` and `enabled` | Unexpected `inactive` or `failed` |
| Preserved audit artifacts | V1 (`bd39ee85…`), V2 (`18abb305…`), and `STOP_SWARM.F4-C4-COMPLETE-*` intact | Any missing or modified audit file |

---

## 3. Classification & Incident Response Matrix

| Classification | Operator Action | Automated Action |
|---|---|---|
| **`HEALTHY`** | None; log daily baseline | None |
| **`DEGRADED`** | Inspect cause (stale tick `>= 30m`, dirty repo, `DISPATCH_STATE_DIR` mode) within same day | None |
| **`PAUSED`** | Confirm intentional maintenance window or inspect broken `STOP_SWARM` symlink | None |
| **`UNKNOWN`** | Investigate unreadable/missing evidence or inaccessible WAL sidecar before trusting state | None |
| **`CRITICAL`** | Execute manual forward-recovery protocol (pre-intervention snapshot → authorized halt & drain → post-quiescence snapshot → manual repair → authorized canary → authorized resume) | None (immediate alert via existing `swarm-tick-notify`) |

---

## 4. Recovery Runbook Drill Plan (Offline Only)

Validate [recovery-runbook.md](../phase-e/recovery-runbook.md) against isolated synthetic fixtures for:
1. Unresolved `commit_uncertain` entry in `ledger/state-io-journal.jsonl`.
2. Missing V2 marker under accessible root (`CRITICAL`) vs. unreadable backup root (`UNKNOWN`).
3. Corrupt canonical `cases.sqlite` restored from WAL-safe online backup.
4. Expired orchestrator lock with dead PID (`ESRCH`).
5. Broken symlink at `ledger/STOP_SWARM` (`PAUSED`).

---

## 5. Evidence Retention & Incident Reporting

- **Incident directory:** `<BACKUP_ROOT>/incidents/<YYYYMMDDTHHMMSSZ>/` (`0700` dir, `0600` files).
- **Required artifacts per incident:** pre-intervention health JSON (when available), post-quiescence health JSON, `state-io-journal.jsonl` copy, `journalctl` excerpt, SHA-256 manifest of affected files, and operator resolution note.
- **Immutability rule:** Never prune or overwrite V1/V2 manifests, markers, witnesses, or C1 reconciliation receipt.

---

## 6. Governance Boundaries

- **Automated recovery remains disabled.**
- **No changes** to Generation-2 authority, canonical-only allowlist, `swarm-overnight.timer`, or `swarm-tick-notify` idle suppression.
- **Phase F implementation** (optional baseline aggregation script or offline drill suite) remains separately gated.

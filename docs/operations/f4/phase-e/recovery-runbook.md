# F4 Phase E — Manual Forward-Recovery Runbook

**Status:** Descriptive reference only. This document does not authorize or perform recovery.
**Authority:** docs/operations/f4/phase-e/specification.md
**Invariant:** The health summary is read-only. Every operational step below requires a separate explicit authorization.

## 1. Pre-intervention evidence

When circumstances permit, capture a read-only pre-intervention snapshot before operational changes:

- npm run swarm:health-summary -- --json
- ledger/state-io-journal.jsonl and its read-only inspection result
- systemctl --user show output for swarm-overnight.timer and swarm-overnight.service
- Relevant authority marker, witness, manifest, receipt, and SQLite evidence hashes

If immediate containment is necessary, containment takes priority. Record that the pre-intervention snapshot was unavailable and why.

## 2. Halt and drain — separately authorized

1. Place STOP_SWARM with mode 0600 in both canonical guard locations: active/overnight/STOP_SWARM and ledger/STOP_SWARM.
2. Stop swarm-overnight.timer.
3. Verify swarm-overnight.service has exited and is inactive.
4. Do not assume stopping the timer terminates an already-running oneshot. Terminating an in-flight service is a separate authorization decision.

## 3. Post-quiescence evidence

After guard placement, timer stop, and verified service exit — and before further recovery mutations — capture:

- npm run swarm:health-summary -- --json
- ledger/state-io-journal.jsonl
- Relevant journalctl --user -u swarm-overnight.service excerpt
- SHA-256 hashes of affected files

Store the snapshot under <BACKUP_ROOT>/incidents/<timestamp>/. The health summary itself does not create this directory.

## 4. Preserve authority and evidence

- Never edit or delete immutable V1 (bd39ee85-b47c-47d5-9a1d-08ff5dba628c) or V2 (18abb305-2f62-45ec-9ec9-07d460327b91) manifests, markers, witnesses, C1 receipt, or C1 journal.
- Do not fall back from Generation 2 to Generation 1.
- Never unset SWARM_STATE_LAYOUT or SWARM_MIGRATION_GENERATION as a rollback strategy.
- Recovery is forward-only: repair canonical state, reconcile journal evidence, or explicitly plan a new generation if a new baseline is required.

## 5. Failure-specific evidence

| Failure | Evidence to inspect | Recovery boundary |
|---|---|---|
| Unresolved state-I/O journal attempt | attempt_id, target_rel, pinned (dev, ino), target hash, last journal stage | Operator reconciliation only; never infer commit outcome |
| Missing or mismatched V2 authority | Accessible state/backup root, V2 marker, witness, manifest, receipt, V1 parent chain | Never use V1 fallback |
| SQLite integrity failure | Both canonical and legacy DBs, WAL/SHM presence, latest WAL-safe online backup | Any restore is a separately authorized mutation |
| Expired lock with dead PID | Lease expiry, holder PID, ESRCH confirmation | Lock reclamation via explicit lock procedure only |
| Stop-switch or broken stop-path symlink | Both guard paths and symlink provenance | Confirm maintenance intent and provenance before removal |
| Active timer with stale tick | Timer/service properties, journal excerpt, process/lock evidence | No automatic restart or process termination |

## 6. Verify and resume — each action separately authorized

1. Run the read-only health summary and confirm PAUSED with zero CRITICAL faults.
2. Obtain separate authorization before any temporary guard lift or bounded canary. Never bypass systemd ConditionPathExists=! stop-switch conditions.
3. Restore guards immediately after any separately authorized canary.
4. Only after operator confirmation of fresh evidence, separately authorize lifting both guards. Preserve them as mode-0600 audit copies.
5. Separately authorize restarting swarm-overnight.timer.
6. Capture fresh post-resume evidence. The monitoring CLI never performs these steps.

## 7. Monitoring classifications

Precedence is deterministic: CRITICAL > UNKNOWN > PAUSED > DEGRADED > HEALTHY.

- CRITICAL: authority mismatch/tamper/confirmed missing V2 evidence; blocked or unresolved journal; foreign operation ID; SQLite integrity failure; failed service exit or consecutive failures; expired lock with dead PID; forbidden canonical-path or dispatch-directory symlink.
- UNKNOWN: required evidence is missing, malformed, unreadable, or its root is inaccessible; WAL cannot be read safely without sidecar mutation.
- PAUSED: a stop-switch exists (including broken symlink) or timer is inactive/disabled, unless a higher-severity condition exists.
- DEGRADED: active timer with tick age at least 30 minutes; dirty/diverged local repository; dispatch directory missing or not owned/mode 0700.
- HEALTHY: all required signals pass; Dropbox service is observational and optional for CLI-only E1.

No step in this runbook is invoked by swarm-health-summary.

# #474 / #477 Migration Runbook

Prepared 2026-12-16 (off-peak prep, docs only). Execution windows:
#474 Phase-2/3 off-peak 2026-12-17 (user-deferred), #477 armed 2026-12-17 10:30.

Roles: implementer works only in an assigned linked worktree; the coordinator
owns `latest-auto-handoff.md`. Every guarded action starts with
`./ai-guard.sh <scope>` and stops on `DENIED`.

## 1. Authority resolution (verified 2026-12-16, read-only)

Live units (`swarm-cadence.service`, `swarm-health-summary.service`) set:

```
SWARM_STATE_DIR=/home/sunilkr/.local/state/curl-ai-bridge
SWARM_STATE_LAYOUT=canonical
SWARM_MIGRATION_GENERATION=2
SWARM_MIGRATION_MANIFEST_ROOT=/home/sunilkr/Code/archive/curl-ai-bridge-migration-backups/bd39ee85-b47c-47d5-9a1d-08ff5dba628c
SWARM_MIGRATION_WITNESS_ROOT=/home/sunilkr/Code/archive/curl-ai-bridge-migration-backups/bd39ee85-b47c-47d5-9a1d-08ff5dba628c
```

Consequences:

- Canonical live queue: `$SWARM_STATE_DIR/active/queue/active` - 56 top-level
  JSON files (3 `disc-*`, 53 task records), newest 2026-12-15, including the live
  `followup-*` records reported by `swarm wakeup`.
- Legacy shadow: `$SWARM_STATE_DIR/queue/active` - 30 top-level JSON files,
  newest 2026-12-11; 16 records are byte-identical to canonical. It is a stale
  pre-migration tree.
- **Authority rule:** the canonical tree is the only rename target. The legacy
  tree is read-only reference for this operation; its retirement/archival is a
  separate governed decision.
- `scripts/swarm-state-paths.mjs` defaults to `legacy` when
  `SWARM_STATE_LAYOUT` is unset. Ad-hoc shells must export
  `SWARM_STATE_LAYOUT=canonical` (or source the unit environment) before
  inspecting or acting on live state.

## 2. #474 Phase-2: quiesced rename `<id>.json` -> `task-<id>.json`

### 2.1 Scope

- Target dir: `$SWARM_STATE_DIR/active/queue/active` (canonical only).
- Only **top-level `*.json`** files (`maxdepth 1`). Skip the `plans/`
  subdirectory (`*-plan.md`) entirely.
- Skip `disc-*.json` - discovery records stay bare forever by design.
- Before each rename, assert `task-<id>.json` does **not** already exist. If it
  does: STOP (twin mismatch), do not overwrite.

### 2.2 Quiesce checklist (all queue writers, not just the timer)

1. Kill switch clear.
2. `systemctl --user stop swarm-cadence.timer`.
3. Wait until `systemctl --user is-active swarm-cadence.service` reports
   `inactive` - let any in-flight tick finish; never kill mid-tick.
4. Confirm overnight/core-tick units are inactive.
5. Do not run any `swarm`, `co-cli`, or `mpw` queue-mutating command during the
   window (including wakeup/brief paths that touch queue state). Read-only shell
   inspection is allowed.
6. Check for stray writers (`pgrep -af 'scheduler|swarm|relay'`) and any
   orchestrator lock. If a writer is present: STOP.

### 2.3 Baseline manifest

- Dump the `SWARM_STATE_*` environment from the unit into the execution report.
- For every top-level JSON file record: name, sha256, size, mtime.
- Persist the manifest with the governed migration artifacts under
  `$SWARM_MIGRATION_MANIFEST_ROOT` (plus a copy in the execution report) - not
  in scratch space.
- Record legacy-tree hashes for reference only; no legacy renames.

### 2.4 Rename procedure

```bash
Q="$SWARM_STATE_DIR/active/queue/active"
journal="rename-journal-$(date -u +%Y%m%dT%H%M%SZ).tsv"
for f in "$Q"/*.json; do
  id=$(basename "$f" .json)
  case "$id" in disc-*) continue;; esac
  target="$Q/task-$id.json"
  [ -e "$target" ] && { echo "STOP twin exists: $target"; exit 1; }
  sha_before=$(sha256sum "$f" | cut -d' ' -f1)
  mv -- "$f" "$target"          # same filesystem: atomic rename
  sha_after=$(sha256sum "$target" | cut -d' ' -f1)
  [ "$sha_before" = "$sha_after" ] || { echo "STOP hash mismatch: $id"; exit 1; }
  printf '%s\t%s\t%s\n' "$id" "task-$id.json" "$sha_before" >> "$journal"
done
```

The journal is append-only and is the rollback source.

### 2.5 Post-verify

- 53 renames expected (56 total - 3 `disc-*`); top-level count still 56, with
  3 bare `disc-*` and 53 `task-*`.
- Hash multiset unchanged versus baseline.
- `readQueue(canonicalDir)` returns the same 56 taskIds with no
  `queue_record_identity_mismatch` and no twin skips.
- `plans/` untouched.

### 2.6 Restart and smoke

- `systemctl --user start swarm-cadence.timer`; wait one tick; confirm a clean
  tick in the journal/log and a read-only `swarm wakeup` sanity check.
- Kill switch stays clear.

### 2.7 Rollback

Stop the timer again, reverse the journal entries
(`task-<id>.json` -> `<id>.json`), verify hashes, restart. Lossless: content is
never modified by the rename.

## 3. #474 Phase-3: retire the legacy read fallback (code, separate worktree)

After Phase-2 is verified, in `apps/api/src/toolchain/dispatch/job-queue.js`:

- `resolveQueueTaskPath` - drop the second `<id>.json` candidate.
- `locatedTaskPath` - locate only the canonical path.
- `readTask` - single-path read.
- `deleteTask` - single-path delete; no legacy unlink path.
- `readQueue` - remove the twin/mismatch skip logic.
- `queueFileStemAccepts` - accept only `task-<id>` for tasks; `disc-*` stays
  bare. Keep the `disc-*` branch in `queueTaskFileName`.

Then update tests that create bare task files, add a regression asserting a
bare non-disc file is rejected/ignored, and run the mpw test gate. Do not delete
the legacy `queue/active` tree in Phase-3; that is a separate governed decision.

## 4. #477 registry tuple migration baseline (captured 2026-12-16, read-only)

Capture command (no `--write-report`; prints only):

```bash
cd /home/sunilkr/Code/multi-project-workspace
node scripts/registry-reconciliation-preview.mjs
```

Baseline fingerprint:
`8ba0368becc099c51f4e749b2d1271e29f31caf85ac21b8ebf84a9e32de4dac8`

Counts snapshot:

```json
{
  "tasks": 474,
  "taskStatus": {"done": 441, "blocked": 30, "closed": 1, "in_progress": 2},
  "governedCases": 25,
  "governedCaseStatus": {"closed": 24, "open": 1},
  "casesWithRecommendation": 19,
  "casesWithSelection": 21,
  "casesWithoutSelection": 4,
  "selectedStandardPromotionCases": 20,
  "selectedNoTaskRequiredCases": 1,
  "selectedCasesWithoutPromotion": 20,
  "casePromotions": 0,
  "appCaseProjectionRows": 0,
  "findingsCases": 31,
  "findingsState": {"decided": 8, "resolved": 21, "blocked": 1, "retired": 1},
  "caseIdentityOverlap": 7,
  "governedOnly": 18,
  "findingsOnly": 24,
  "jobs": 0,
  "workItems": 0,
  "queueActive": 30
}
```

Registry identity evidence (read-only):

- `sessions/swarm-sessions.json`: 27 sessions, all stored as separate `cli` +
  `sessionId` fields; 0 legacy `<cli>:<sid>` keys and 0 labeled
  `cli=...|session=...` keys.
- `registries/jobs` and `registries/work-items`: 0 records (work-items is
  empty); no composite-style keys found.

Execution notes for 2026-12-17 10:30:

- `./ai-guard.sh` for the required scope first; STOP on DENIED.
- Re-run the preview and diff the fingerprint. Any change means the baseline
  moved and must be explained before migrating.
- Back up `sessions/` and `registries/` JSON with checksums before any write.
- Perform only governed state writes through the migration path; never edit the
  JSON state by hand outside it.
- Record the post-migration preview fingerprint and counts in the execution
  report.

## 5. Boundaries

- This document is docs only. No live state was edited during preparation.
- Execution windows: #474 off-peak (deferred by user decision 2026-12-16),
  #477 armed 2026-12-17 10:30.
- The coordinator owns `latest-auto-handoff.md`; implementers write only their
  own handoffs and reports.

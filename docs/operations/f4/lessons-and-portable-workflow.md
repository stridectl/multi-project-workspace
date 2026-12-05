# F4 Reusable Lessons & Portable Headless Workflow

**Baseline:** `multi-project-workspace` `master` @ `c3bf5d6` (F4 Phases B–E complete; Phase F baseline observation active)

---

## 1. Reusable Engineering Lessons

1. **Generation-aware authority across every I/O helper:** When adding a migration generation (`SWARM_MIGRATION_GENERATION=2`), route *all* read/write helpers (`canonicalWriteContext`, `writeDualAtomic`, `appendBaselineOnlyDurable`, `readApprovedSessionsAlias`) through one generation-aware authority resolver — never leave V1-only `resolveAuthority()` calls behind.
2. **Test isolation requires `SWARM_STATE_DIR`:** Wrapper tests that override `SWARM_OVERNIGHT_STATE_DIR` without `SWARM_STATE_DIR` inherit live `STOP_SWARM` maintenance guards and silently short-circuit.
3. **Read-only SQLite + WAL invariance:** Even `{ readonly: true }` connections can touch `-shm` metadata; fail closed (`UNKNOWN`) when WAL/SHM sidecars exist without a proven sidecar-invariant reader, and map thrown `SQLITE_CORRUPT` / `SQLITE_NOTADB` explicitly to `corrupt` (`CRITICAL`), never `UNKNOWN`.
4. **Never use `immutable=1` to bypass an existing `-wal` file:** Only use `immutable=1` when no `-wal` file is present so `PRAGMA integrity_check` always reflects committed database state.
5. **Dual-layout stop switches & oneshot drain:** Check both legacy and canonical `STOP_SWARM` paths with `[ -e ... ] || [ -L ... ]` before `mkdir`, `flock`, or dispatch. Stopping a systemd timer does not terminate an already-running `Type=oneshot` service; always verify service exit before recovery mutations.
6. **JSONL newline hygiene:** Never double-escape `'\\n'` in JS string literals when appending JSONL records (caught in `scripts/swarm-improve.mjs`).
7. **Discovery / Case / Task 0-1->1 taxonomy:** Route 0-option findings to `discoveries.sqlite`, 1-option work to `active/queue/active/`, and >1-option decisions to `active/queue/cases/cases.sqlite`; expose all three in `statePaths()` and WAL-safe `swarm-backup.mjs`.

---

## 2. Portable Headless Workflow Pattern

```text
1. Preflight (Read-Only)  → Verify git sync, authority, journal, SQLite, guards, locks
2. Gate & Isolate         → Explicit authorization + isolated temp fixtures / worktrees
3. Bounded Execution      → Single-writer lease + generation fence + atomic 0600 writes
4. Deterministic Verify   → Focused + full regression suites + hash-invariance checks
5. Separate Publish Gate  → Clean diff review → commit & push → separate live activation
6. Independent Observe    → Read-only daily health summary (CLI/desktop/governed Dropbox)
```

### Cross-CLI Documentation Authority
- Canonical project docs live in `docs/operations/f4/` inside `multi-project-workspace`.
- CLI-specific working directories (`~/.gemini/.../brain/`, etc.) are private session context only and must never silently override repository documentation.

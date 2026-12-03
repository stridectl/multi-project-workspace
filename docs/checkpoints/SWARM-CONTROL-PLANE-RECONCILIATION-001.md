# SWARM-CONTROL-PLANE-RECONCILIATION-001

Captured: 2026-12-01T16:13:50Z (live snapshot; host timezone Asia/Kolkata)
Workspace: `/home/sunilkr/Code/multi-project-workspace`
State root: `/home/sunilkr/.local/state/curl-ai-bridge`

## Operator correction and scope

The operator clarified that the swarm has worked repeatedly and that the current issue is split-brain state, gaps and stale evidence. This work therefore repairs control-plane continuity; it does not re-bootstrap the swarm or infer that all execution engines are unavailable.

Dispatch remains disabled. No provider/model requests, credential/configuration changes, queue/task mutations, live migrations, process restarts, commits or pushes were performed.

## Confirmed split-brain defect

Four recent plan attempts for `SWARM-CONSOLIDATION-005-HTTP-API-001` explicitly passed the active queue directory as both `--queue-dir` and `--state-dir`:

- Queue: `/home/sunilkr/.local/state/curl-ai-bridge/queue/active`
- Incorrect state root: same path
- Canonical state root: `/home/sunilkr/.local/state/curl-ai-bridge`

The incorrect state root caused dispatcher leases, runs, slots and provider observations to be stored beneath queue directories. At capture, the canonical root had no `leases`, `runs`, `slots` or `obs` directories, while misplaced run records existed under both `queue/runs` and `queue/active/runs`.

### Code repair

`scripts/swarm-queue-run.mjs` now:

- Resolves the durable state root separately from the active queue directory.
- Uses `queue/active` as the default job queue.
- Corrects the legacy unambiguous `queue/active` or `queue` state-dir forms when they match the requested queue path, without overriding intentionally independent paths.
- Uses the canonical state root for dispatcher leases/runs/slots/observations, orchestrator lock, authorization, readiness, audit location and child environment. The separate overnight ledger directory is the shared quota-ledger lock home.
- Passes the canonical session registry path to the child when no explicit registry override is supplied.
- Includes resolved state root, queue directory, quota-ledger directory and any legacy correction in JSON tick diagnostics.

Legacy misplaced run records were not moved, deleted, reaped or rewritten. They remain forensic evidence; new runner operations use the canonical root.

## Execution exit-status gap repaired

`exitCodeForPlans` previously considered only planner actions (`blocked`, `deferred`, `await_in_flight`). A successfully selected session action such as `create_session` or `reuse_session` could therefore return exit code zero even when the subsequent CLI outcome was `failed` or `timed_out`.

The exit contract now propagates:

- `blocked` → exit 2
- `deferred` / `await_in_flight` → exit 3
- execution `failed` / `timed_out` → exit 1
- successful selection and execution → exit 0

This preserves the distinction between planning a session and successfully executing work in that session.

## Split-brain discovery gap repaired

`scanSplitBrainHazards` did not previously inspect dispatcher runtime state nested under queue directories. It now emits P1 hazard `dispatch_state_inside_queue` when JSON records are found under `leases`, `runs`, `slots` or `obs` below the queue root or active queue root.

The dispatcher-state detector is read-only. A second read-only P1 detector flags quota-ledger lock files nested under either queue directory. Neither detector repairs, moves, deletes or reaps records. Discovery now reports four checks instead of three.

Live read-only discovery after this change returned one P1 finding with evidence under:

- `queue/runs`: one run record
- `queue/active/runs`: one run record

## Freshness and identity findings

- Session registry document metadata: `updatedAt=2026-11-22T18:58:20.666Z`, despite a filesystem modification time on December 1. The registry content timestamp is the freshness authority; its mtime alone is not evidence of a fresh registry snapshot.
- The registry contains one Hermes reviewer session for `nous-research` / `meituan/longcat-2.5:free`, last updated November 22. This is not an exact planner session match for the current task's `nous` / `stepfun/step-3.7-flash:free` pin.
- The `nous-hermes-free` quota observation is dated November 20 and contains no remaining-percentage measurement.
- The pool-call ledger contains historical leased successful Hermes runs, including earlier November 29–30 work. It does not establish a fresh successful observation for the task-pinned model.
- December 1 pool reality probes include unleased operator-originated results for other pools, including Vibe and Codex. These are telemetry evidence, not leased quota admission evidence for Hermes.
- Hermes has a configured fallback chain. Strict model pinning therefore remains blocked until fallback behavior is reconciled with the task's explicit model policy.

The refreshed readiness report at 2026-12-01T16:20:59.588Z makes freshness explicit (six-hour maximum age):
- Registry content timestamp 2026-11-22T18:58:20.666Z: about 8.9 days old.
- Exact Hermes/provider/model/pool candidate sessions: zero. Candidate health is accepted only when all four dimensions match.
- Target-specific provider/model health: missing.
- nous-hermes-free quota timestamp 2026-11-20T16:27:25.000Z: about 11 days old.
- Hermes fallback policy: unrestricted by the two configured fallback models.
- Hermes native login, operator authority, workspace identity and kill switch: pass.

The current target-specific readiness result remains BLOCKED because fallback policy is non-strict, exact provider/model health is missing, and quota evidence is stale. This is a per-task readiness verdict, not a claim that the entire swarm is unable to execute. Historical successful swarm runs remain valid evidence that the execution path has worked before; they do not replace fresh evidence for this exact pinned target.

## Independent registry reconciliation

The read-only application/queue snapshot reported:

| Store | Count |
|---|---:|
| Application tasks | 353 |
| Governed cases | 24 |
| Findings-store cases | 29 |
| Active queue items | 10 |
| Archived queue items | 22 |
| Agent runs | 20 |

Identity crosswalk: 7 case IDs shared, 17 governed-only, 22 findings-only. The report contains 60 review findings and 6 informational findings, with no error-severity conflicts. The 20 selected standard-promotion cases without `case_promotions` records are not safe to backfill automatically; existing architectural policy requires a separate association layer for linking pre-existing tasks.

No cross-store links, promotions, task records or cases were modified.

## Shadow observer ownership

The existing shadow observer remains running (job `7ce4686b0d5a5cc5`). Its process and output directory are owned by root; directory permissions are `0700`, output file permissions are `0600`. The normal workspace account cannot inspect the output. The observer was not stopped, restarted, chmod'd or chowned while active. This is recorded as a visibility/ownership gap for a separately controlled handoff after the observation window.

## Verification

- Queue path normalization and queue/readiness regression tests: PASS.
- Session selection versus execution exit-code regression: PASS.
- Split-brain scanner regression, including nested queue runtime state: PASS.
- Expanded focused regression suite: 148 tests passed, 0 failed across queue runner, quota-ledger lease, overnight supervisor, split-brain scanner, readiness, swarm-run, orchestrator lock scope, resource leases, relay and lifecycle telemetry.
- Live runtime path normalization smoke test: PASS; JSON confirmed canonical root and active queue path.
- Live registry reconciliation preview: read-only.
- Live split-brain discovery: read-only; P1 nested runtime-state hazard confirmed under both queue/runs and queue/active/runs. No quota-ledger lock was found in either queue directory.
- Live readiness refresh: read-only; exact target freshness and match counts reported without modifying registry or quota evidence. Candidate matching requires exact CLI, provider, model and quota-pool equality.
- Focused ESLint: PASS.
- Engine catalog: PASS, 21 engines / 96 owned modules.
- git diff --check: PASS.

## Disposition

Keep the parked queue item at its existing revision. Do not retry it until its model/fallback/health/quota evidence is reconciled. Preserve the misplaced run records and root-owned shadow observer output as evidence. Continue with provenance-aware state reconciliation; do not bulk-merge stores or treat filesystem mtime as registry freshness.

## Git-history provenance and caller-path reconciliation


The history points to integration drift across state-path contracts rather than a broken swarm execution engine.

### Provenance timeline

| Date | Commit | Relevant change | Forensic interpretation |
|---|---|---|---|
| 2026-11-20 | 258edc6 | Introduced exitCodeForPlans; it returns non-zero for blocked/deferred actions only. | A selected create_session or reuse_session plan can mask a failed execution outcome unless the execution result is also considered. |
| 2026-11-21 | bb74b9e | Initial SP-007 queue runner passes --state-dir opts['state-dir'] or queueDir to swarm-run. | Queue location and durable dispatch-state location were coupled from the first implementation. |
| 2026-11-21 | f3d81ac | SP-005 swarm-run calls exitCodeForPlans on gate results. | The original exit-code contract became part of the live CLI wrapper path. |
| 2026-11-23 | fb5ff93 | Queue-run creates/reaps its lease store at opts['state-dir'] or queueDir. | The queue-derived state path also became the lease/run/slot/observation store path. |
| 2026-11-23 | cc2c893 | Overnight adds createLeaseStore with stateDir opts.queueDir and calls reap. | The overnight parent independently reproduces the queue-directory-as-runtime-state coupling. |
| 2026-11-25 | 04a92e9 | Queue-run adds its quota-ledger lock using leaseStateDir. | Its quota lock inherits the queue-derived state location when --state-dir is omitted. |
| 2026-11-25 | 72a75d0 | Overnight adds quota-ledger locking using opts.stateDir. | Overnight's quota lock is stored beside its pool ledger, under the overnight directory. |
| 2026-11-26 | 2ffeeec | Overnight defaults become statePaths().overnightDir for stateDir and statePaths().queueActiveDir for queueDir. | The two path meanings are explicitly different, but the legacy queue-dir lease-store reap call remains. |
| 2026-11-27 | 81aa9a3 | MC-206 adds a shared orchestrator lock at statePaths().root; queue-run retains its separate leaseStateDir quota lock. | The top-level orchestrator fence and quota/dispatch runtime state are not one shared state contract. |
| 2026-11-30 | c089308 | Overnight adds evaluateChildExit and records child JSON status. | This improves supervisor handling of queue-run results, but cannot detect a CLI failure already masked as exit code zero by swarm-run. |
| 2026-12-01 10:30 +05:30 | c897649 | Adds statePaths().queueDir = root/queue and uses it as queue-run's no-argument default. | A separate default-path defect: the active task queue is root/queue/active, not root/queue. |

### Reconstructed call chain (historical pre-reconciliation behavior)

The current overnight caller defaults to:
- opts.stateDir: <stateRoot>/overnight (pool-call ledger and quota-ledger lock home).
- opts.queueDir: <stateRoot>/queue/active.

The same --state-dir spelling also has different semantics across the two programs: overnight treats it as the overnight ledger directory, while queue-run treats it as the durable state root for dispatch leases, authorization and child state. Passing one value through unchanged would therefore be incorrect; the contract needs separate canonical stateRoot and overnightLedgerDir fields.

It reaps createLeaseStore using opts.queueDir, then launches swarm-queue-run with --queue-dir opts.queueDir but does not pass --state-dir. In the queue runner, the historical fallback then used the queue directory as the child swarm-run state directory and as the lease/quota lock directory.

This explains why the queue/active runtime files appeared even though the overnight parent has a separate state directory. The root orchestrator lock is inherited by the child, but that does not unify the separate quota-ledger and dispatch-state paths.

The current working-tree queue-runner change now resolves a canonical durable root independently from queueDir, and defaults the task queue to queueActiveDir. However, the overnight parent still contains its own createLeaseStore({ stateDir: opts.queueDir }).reap() call, and the overnight quota-ledger lock remains rooted in opts.stateDir while the queue-runner quota lock uses the runner's canonical state root. These remaining call-site/resource-lock contracts need a deliberate alignment before calling the split-brain issue fully closed.

### Exit-status masking chain

exitCodeForPlans was introduced in 258edc6 and wired into swarm-run by f3d81ac. The dispatcher result record carries both the session-planning action and the execution outcome, but the original exit helper inspected only action. The queue runner marks a child job done on exit code zero. Overnight's later c089308 child-status parser cannot recover an execution failure if the queue runner has already recorded it as done.

The current working-tree change to exitCodeForPlans now maps outcome=failed or timed_out to exit code 1, with a regression test. This closes that specific masking path, subject to the real execution adapters continuing to emit those outcome values.

### Default queue-path caveat

The c897649 default now points at <stateRoot>/queue, whereas the active queue is <stateRoot>/queue/active. The current working-tree resolver explicitly defaults to queueActiveDir. The pre-existing <stateRoot>/queue/runs record was timestamped 2026-12-01 09:06 +05:30, before c897649 at 10:30 +05:30; therefore that particular record cannot be attributed to the later default-path change. It must have come from an earlier explicit queue-root path or another caller. The later change is nevertheless a separate regression risk for invocations without --queue-dir.

### Next reconciliation boundary (superseded by implementation refresh below)

Before dispatch resumes, align and test one explicit state contract across:
1. canonical state root for dispatch leases, runs, slots and observations;
2. active queue directory for queue JSON only;
3. one explicit canonical quota-ledger lock location shared by overnight and queue-run;
4. overnight's reaper and child invocation, including explicit state-root propagation;
5. invocations without --state-dir and without --queue-dir;
6. discovery for misplaced queue-root runtime directories and quota-ledger lock files.

No misplaced records or locks were migrated, deleted or reaped as part of this Git-history investigation. No dispatch, configuration changes, commits or pushes were performed.


## Implementation refresh - 2026-12-01

This refresh supersedes earlier statements in this checkpoint that described the remaining caller-path mismatch as still open.

The three-way path contract is now implemented:

1. Canonical state root: dispatcher leases, runs, slots, observations, sessions, orchestrator lock, authorization and audit state.
2. Active queue directory: task JSON only; default is state-root/queue/active.
3. Overnight ledger directory: pool-call ledger and quota-ledger lock; default is state-root/overnight.

Overnight now accepts --state-root for the canonical state root while --state-dir continues to mean the ledger/report directory. It reaps dispatcher leases under the canonical root, not under the queue. It passes --state-dir, --queue-dir and --quota-ledger-dir explicitly to swarm-queue-run.

The queue runner resolves all three locations independently. A standalone queue runner acquires the quota-ledger lock in the canonical overnight directory. When spawned by overnight, it verifies the inherited quota-ledger lock by exact run ID, generation, PID and resource; it reuses the parent-owned lock and does not release it. The parent remains responsible for recording the pool call and releasing that lease.

The split-brain scanner now detects both dispatcher runtime records and quota-ledger lock files misplaced inside queue directories. It remains read-only.

A metadata-only inspection of the two detected run records found:
- queue/runs record: status failed, owner PID 25787 absent, expiresAt 2026-12-02T03:36:18.737Z, file mode 0600.
- queue/active/runs record: status failed, owner PID 437865 absent, expiresAt 2026-12-02T15:15:06.281Z, file mode 0600.

Both owner processes are gone, but both record expiry timestamps are still in the future. The lease-store reaper considers a record stale only after its expiresAt timestamp; neither record was reaped or otherwise changed. This evidence supports treating them as abandoned failed records, not active processes, while preserving them until a separately authorized disposition.

Verification at this refresh:
- Focused expanded suite: 148 passed, 0 failed.
- Node syntax checks: PASS.
- Focused ESLint: PASS.
- git diff --check: PASS.
- Live read-only scan: one remaining P1 dispatch_state_inside_queue finding, consisting of one historical run record under queue/runs and one under queue/active/runs. No quota-ledger lock was found nested in either queue directory.

Remaining work is evidence disposition only: preserve and assess the two historical run records before any separately authorized move, archive or reap. The parked model-pinned queue item remains BLOCKED until exact provider/model health, fallback policy and quota freshness evidence are reconciled.

No swarm jobs were dispatched. No provider/model/authentication/quota probes were made. No credentials or configuration were changed. No commits or pushes were made.


## Historical lease forensic disposition - 2026-12-01

This section supersedes the earlier pending-disposition statements above.

Operator authorization was received to archive the two finalized failed run records outside the queue trees. Both sources were revalidated immediately before archival:
- status was `failed`;
- `finishedAt` equaled `leaseExpiresAt`;
- recorded PIDs 25787 and 437865 were absent from `/proc`;
- source SHA-256 values matched the previously inspected anchors.

The records were copied and byte-verified, then the originals were removed from their queue locations. Their original bytes and SHA-256 values are preserved at:
`~/.local/state/curl-ai-bridge/forensics/historical-runs/`

| Original queue path | Archived file | Size | SHA-256 |
|---|---|---:|---|
| `queue/runs/abc1946673d7ca42a12c368d9f71e2bc6fab805e.run.json` | `abc1946673d7ca42a12c368d9f71e2bc6fab805e.run.json` | 454 | `6b1fc376de43a4a66418c47c8664e6062523a7a8b0ef5dbc7197079e5f5d256b` |
| `queue/active/runs/018851b16a5815fa85e4f441846440a03b79ce23.run.json` | `018851b16a5815fa85e4f441846440a03b79ce23.run.json` | 455 | `2826586c9dfe22b1f97988a5aaad0e9b9dde957fe5894dc09f49130183cb0c3c` |

The archive includes `ARCHIVE-MANIFEST.json`, recording original paths, archive paths, run IDs, PIDs, hashes, sizes, source timestamps, modes and ownership. Archive file ownership and modes were normalized to preserve the original user ownership (UID/GID 1000:1000) and mode 0600; the archive directory is 0700. The archived JSON bytes were not modified.

Post-disposition checks:
- Both original queue run directories contain zero JSON records.
- Both archived records match their anchored SHA-256 values.
- Read-only `scanSplitBrainHazards()` against the canonical state root returned `ok: true`, `hazardCount: 0`, and no hazards.
- Targeted lease-store and split-brain tests: 16 passed, 0 failed.
- No reaper was run; no unrelated queue files were changed.

The two historical `expiresAt` retention deadlines were still in the future when archived. This was an operator-authorized forensic move, not an assertion that the 24-hour record-retention period had elapsed. The archive preserves the records for later inspection.

Provider readiness remains BLOCKED pending exact provider/model health, quota freshness and pinned-model fallback-policy evidence. Swarm execution remains PARKED. No jobs were dispatched, no provider requests were made, no credentials/configuration were changed, and no commits or pushes were made.

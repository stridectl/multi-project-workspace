# L3 Governance & Kill-Switch Contract (Draft, Read-Only)

**Status:** DRAFT 1.0 — L3 HELD — NOT AUTHORIZED
**Base:** `multi-project-workspace` master `90d5223`; `stridectl` main `cf8857e`; L2D assembly local commit `78c81c1` on branch `l2d-v2.2-assembled` from `ac24256`.
**Read-only:** This document is a governance draft. It does not authorize L3 execution, live provider calls, production writes, merges/pushes to main/production, or autonomous overnight dispatch. L3 remains held until a separate explicit operator ratification and authorization.

## 1. Purpose and non-goals

This contract defines the minimum governance required before any L3 live/overnight autonomous execution. L3 is the next bounded progression beyond the L0–L2f simulation and L2D integration work. It must not be inferred from a passing test, a successful dry run, or a clean tree.

Non-goals of this draft:

- No L3 execution, dispatch, or provider call.
- No production writes to main/production or any protected branch.
- No automatic merge, push, release, or deployment.
- No automatic resume after a kill switch or circuit breaker.
- No reading, logging, echoing, or returning raw key values.
- No merging of the full L2 mega-branch into master as part of L3.

## 2. Authority and hierarchy

1. The operator is the sole authority for L3 authorization, scope changes, budget changes, provider/model changes, and production writes.
2. A board/task authorization is required where the workspace policy requires one. A task label is not an authorization credential.
3. The L3 contract governs execution only after explicit ratification; until then it is a draft and L3 is held.
4. Code defaults, quota labels, pool availability, and dashboard values are eligibility/observability inputs, not authorization.
5. Fail closed on missing, malformed, expired, ambiguous, or conflicting authorization, lease, plan, budget, or authority data.
6. Delegation must be explicit and scoped. A parent role cannot grant authority that the operator did not delegate; a builder cannot self-approve.

## 3. Scope and exclusions

In scope for a future L3 run, only after authorization:

- The registered workspace repositories and the explicit worktree/repository scope listed in the run packet.
- Bounded, disposable feature worktrees and fenced writes under the run allowlist.
- Model/provider pools explicitly named in the run packet and budget.
- Read-only or scoped mutation inside the authorized worktrees only.

Out of scope by default:

- main/production branch writes, pushes, merges, or releases.
- Direct writes to any dirty or non-disposable production worktree.
- New providers, models, key provisioning, key-value changes, or secret access.
- Full L2 mega-branch integration into master.
- Any live provider call without a separate L3 authorization.
- Any board API/CLI mutation beyond the explicitly authorized task workflow.

## 4. Budget, quotas, and time

The existing operator caps are the L3 envelope unless the operator ratifies different written ceilings:

| Limit | Existing/operator cap | L3 candidate aggregate ceiling |
|---|---:|---:|
| Session | $0.50 / 50,000 tokens | Hard stop; no rollover |
| Run | $0.15 / 15,000 tokens | Hard stop; no rollover |
| Retry | Maximum 1 retry per run | All retries counted inside run/session ceilings |
| Time | 120 s / 300 s timeouts | Hard stop; no silent extension |
| Dispatch | `zero_auto_spawn` | No auto-spawn outside authorization |
| Hourly | — | Candidate: no more than 2 runs and $0.30 aggregate |
| Nightly | — | Candidate: no more than 3 runs and $0.45 aggregate |
| 5-hour ledger | Required | Measured ledger is authoritative; quota labels are not values |

Rules:

- Candidate hourly/night ceilings are proposals for operator ratification, not measured spend or actual quota availability.
- The 5-hour ledger and quota ring are read for admission; actual remaining quota values must come from the ledger/provider measurement, not inferred from labels.
- Any budget, token, timeout, quota, or ceiling breach trips the relevant circuit breaker and stops the run. No automatic overrun, auto-override, or rollover.
- Pre-flight must include a measured quote and the remaining headroom; post-run must record measured spend, tokens, calls, and the hard-stop state.
- Actual current spend is $0.00 because no live provider calls have been made in this work. This is not a projection or a quota-savings claim.

## 5. Kill switch

Canonical stop sources include `STOP_SWARM` under the canonical ledger, overnight, and active overnight state paths. Any one sentinel is sufficient to stop new dispatch. Kill switch takes precedence over budget, quota, schedule, and operator convenience.

Required behavior:

1. Arm: operator-authorized, explicit reason, scope, expiry if any, and audit entry.
2. Stop new dispatch immediately; do not start new leases or ticks.
3. Graceful handling of in-flight work: complete or abort according to the run packet and lease; do not kill mid-write without the documented safe-state path.
4. Clear only by an authorized operator with an explicit resume decision; never automatic.
5. Preserve audit evidence: who armed/cleared, when, scope, reason, affected leases/tasks, and resulting state.
6. Emergency stop may bypass normal ceremony but still requires an audit trail and post-event review.
7. Tests must verify that `STOP_SWARM` prevents tick/execution/writes, that stale locks are reconciled, and that resume requires explicit clearing.

## 6. Circuit breakers and hold state

Trip on any of:

- Three consecutive run/tick failures: `circuit_breaker_open:3/3`.
- Budget/token/quota/time exhaustion or a hard ceiling.
- Quota/cooldown/pool unavailability.
- Write/allowlist/fenced-write violation, dirty-production refusal, or unexpected production drift.
- Security/secret exposure, keystore/permission anomaly, or unauthorized provider/model change.
- Repeated ambiguous review, malformed plan, or unclear lease/generation state.

Behavior:

- Write an explicit hold/trip state (`AUTO_HOLD`/equivalent) and notify the operator/channel.
- Open the circuit; no new dispatch until an authorized reset/review.
- Do not auto-clear a circuit breaker, auto-resume, or auto-expand scope.
- Preserve the failure evidence and the state-store boundary that detected it.
- Fail closed on malformed counters, missing state, or ambiguous trip detection.

## 7. Human gates and authorization

Mandatory human gates before L3 execution or any production write/merge:

- Explicit operator authorization for the exact scope, repositories/worktrees, base/head, budget, time window, providers/models, and allowlist.
- Independent reviewer/verifier approval; the builder cannot self-approve; a plan author cannot approve their own execution.
- Dry-run/preflight result with clean-base evidence, typecheck/tests/self-check, and measured budget quote.
- Human merge/release gate for any main/production write. No autonomous merge, push, or release.
- Approval expiry: an approval does not survive scope, base/head, budget, provider, or time changes without reauthorization.
- Audit: operator ID, authorization source/task, scope, lease/generation, base/head, budget, dry-run result, and decision.

The L2D v2.2 work is local-only on `l2d-v2.2-assembled` at `78c81c1`; it has not been pushed/merged. The full L2 mega-branch is not merged into master. L3 must not depend on an unmerged mega-branch.

## 8. Rollback and fail-closed behavior

Required controls:

- Bind every run to an exact base/head, worktree, lease/generation, and scope; detect drift before execution.
- Use disposable feature worktrees; never force-delete/reset a dirty non-disposable production worktree.
- Fenced writes and allowlist enforcement; reject unexpected paths, production writes, and out-of-scope mutations.
- Preserve `ac24256` and `d9ed307`; do not advance production pointers during L3 preparation.
- L2D v2.2 includes the canonical `base_HEAD` whitelist, allowlist-prefix handling, dirty/diverged production rollback refusal, valid patch hunk headers, and the STR adapter/typecheck fixes. These are prerequisites, not a substitute for L3 authorization.
- Automatic rollback is permitted only inside the authorized disposable worktree/allowlist. Production rollback requires the documented human/emergency path and audit; no destructive reset without authorization.
- Rollback triggers: budget/quota/time exhaustion, circuit breaker, test/typecheck/self-check failure, security/secret anomaly, write/allowlist violation, production drift, unexpected commit/push, or lease/generation mismatch.
- Post-rollback verification: clean worktree/base, no stray markers/locks, production pointer unchanged where required, and an audit record.

## 9. Verification and acceptance

Clean-base evidence for this draft:

- MPW: L2D v2.2 MPW patch applied from `d9ed307` -> 8/8 Node tests, 2/2 Python tests pass; CI `self-check` exit 0 (reported).
- stridectl: L2D v2.2 STRIDECTL patch applied from `8268066` -> typecheck exit 0, new adapter 7/7, full suite 356 + 11 = 367 pass (reported). The merged main run was reported at 363/363 + 11/11.
- L2D assembly commit `78c81c1`; per-repo patches: MPW 8 files/698 insertions; STR 10 files/270 insertions/10 deletions; combined 18 files/968 insertions/10 deletions; per-component apply checks passed on the stated clean bases.
- No L3 live provider calls; no key values read/logged; no push/merge to main/production; L3 held.

Future L3 acceptance requires all of:

1. Explicit operator ratification of the candidate ceilings and scope.
2. A separate L3 board/task authorization and run packet.
3. Clean-base and merged verification for every touched repository, with measured results.
4. Kill-switch clear and circuit-breaker closed at preflight; explicit trip/hold test evidence.
5. Budget quote and post-run measured spend within the ratified ceilings.
6. Human merge/release gate for any production write; no autonomous merge/push.
7. Audit/provenance complete; rollback path exercised or explicitly not needed.

A passing test alone is not L3 authorization. A clean tree alone is not a budget/quota clearance. A dry run alone is not live execution approval.

## 10. Current status and next step

- L2D v2.2 is assembled locally at `78c81c1` from `ac24256`; `ac24256` is preserved; MPW master is `90d5223` and STR main is `cf8857e`.
- Clean-base re-runs passed as reported; no L2D push/merge to main/production; the full L2 mega-branch remains unmerged.
- This L3 document is a draft in an isolated worktree. It is not a commit, a board authorization, or an L3 execution permit.
- Next gate: operator review and ratification of this draft, especially the candidate hourly/night ceilings; then a separate L3 authorization/task. L3 remains held until that occurs.

Open items that must be resolved before any L3 authorization: ratify the candidate hourly (≤2 runs / $0.30 aggregate) and nightly (≤3 runs / $0.45 aggregate) ceilings; resolve actual quota/remaining values from measurements; confirm full mega-branch handling separately; confirm the final L2D push/merge decision; and record the board/task status for the L3 contract itself.

## 11. Review status and read-only quota snapshot

Recorded 2027-01-01T03:23:52Z (UTC). Draft remains uncommitted/read-only; L3 held.

### Candidate sign-off (policy only)
- Scope endorsed as drafted: registered repositories/explicit worktrees/run packet, disposable worktrees and fenced writes; no production writes, new providers, full mega-branch merge, or live calls absent per-run authorization.
- Candidate ceilings endorsed for review: hourly ≤2 runs / $0.30 aggregate; nightly ≤3 runs / $0.45 aggregate; session $0.50 / 50,000 tokens; run $0.15 / 15,000 tokens; max 1 retry; 120 s/300 s timeouts; zero_auto_spawn; hard stop, no rollover.
- This is candidate policy only. It is not measured spend, not a quota/remaining value, and not operator ratification of L3. Formal ratification and a separate L3 authorization/task remain outstanding.

### Read-only quota snapshot (no dispatch, no provider lookup)
- Snapshot time: 2027-01-01T03:23:52Z; sources: `./workspace ai quota` and the 5-hour call ledger
  `~/.local/state/curl-ai-bridge/ledger/overnight/pool-calls-5h.jsonl`.
- Ledger (call/exit records only; no token/cost/limit/remaining fields): last 5 h before the ledger max (2026-12-31T18:46:58Z) = 46 entries: opencode-opencode 18, nous-hermes 10, claude-agy 7, cline-pi 4, gemini-agy 3, mistral-vibe 2, nvidia-opencode 2. The overnight copy is older (max 2026-12-25T08:41:49Z; 2 entries).
- `ai quota` labels: agy 5-hour 45/45 and 40/40 left; Gemini daily 50/50; OpenCode daily 100/100; Colab/Kaggle as shown. Calibration is EXPIRED (synced 112 h 21 m ago) and `[SYNC NEEDED]` for agy@gemini-4-neon-medium and agy@claude-sonnet-5-5-medium. These are labels/state, not measured provider values; not treated as authoritative remaining/reset.
- Gap: authoritative remaining/reset requires a provider quota lookup or a quota sync; neither was authorized or performed here. No dispatch and no live provider call.

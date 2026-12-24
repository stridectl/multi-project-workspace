# AGENTBUS-BROKER-PORT-001

**Status:** COMPLETE - Tiers 0-4 landed and merged locally (ff-only) under the recommended defaults
  (fake store, five independent tiers, decision objects with adapter-thrown errors). Tier 0 `ff92689`,
  Tier 1 `fb0e6d2`, Tier 2 `cbb7937`, Tier 3 `80131e4`, Tier 4 `355ae86`. Re-verified at Tier 4:
  parity/broker-core/agentBus 49/49, full apps/api 1460 tests / 1459 pass / 0 fail,
  `./workspace self-check` exit 0.
**Track:** pure-core extraction program (`swarm-core/docs/REMAINING-WORK.md`)
**Repository:** `multi-project-workspace` only
**Baseline:** `master` after MPW-AI-DOCTOR-CORE-001 (`c7bce6a`)

## 1. Purpose

`apps/api/src/agentBus.js` (830 lines, single export `createAgentBus`) is the
star-topology broker: runs, leases, idempotent messages, cancellation,
checkpoints and per-run/provider dispatch gates. Its top-level helpers already
live in `apps/api/src/agentBusCore.js`; what remains is a ~700-line factory
closure over the database port. This spec defines how to extract its decision
algebra into the pure core without redesigning the broker in one step.

## 2. Current state (evidence)

`createAgentBus({ database, env = process.env, now = Date.now, idFactory,
models = [], modelBudget } = {})` returns an object of nested functions:

| Group | Members (line order) |
| --- | --- |
| Identity/budget reads | `modelForAgent`, `providerForAgent`, `runBudgetState`, `checkRunBudget`, `appendEvent`, `getRun` |
| Auth/recipient | `authenticate`, `resolveActor`, `authorizeRunAgent`, `resolveRecipient` |
| Dispatch gating | `activeAssignmentsForProvider`, `dispatchGate`, `dispatchPlan` |
| Lifecycle | `createRun`, `startRun`, `transitionRun`, `cancelRun`, `checkpointRun`, `heartbeat`, `recordUsage` |
| Messaging | `sendMessage`, `claimInbox`, `ackMessage`, `completeMessage`, `failMessage` |

Ports already explicit: `database` (a ~13-method store: `getAgentRun`,
`listAgents`, `updateAgent`, `getAgent`, `setAgentRunState`, `getAgentMessage`,
`listActiveAgentAssignments`, `getAgentRunUsage`, `setAgentRunCheckpoint`,
`nextAgentMessageSeq`, `listAgentTaskOps`, `listAgentRuns`, ...), `env`,
`now`, `idFactory`, `models`, `modelBudget`.

Imports: `agentProtocol.js` (pure), `providerQuota.js`, `modelBudget.js`,
`node:crypto`.

## 3. Target pure surface

`apps/api/src/agentBusBrokerCore.js`, pure over plain values:

1. **Authority decisions** - the token/actor/recipient rules:
   `authorizeActor({ token, agentId, agents })` -> actor or typed error;
   `resolveRecipientTarget(run, selector)`; `canMessageAgent({ run, sender,
   recipient, parentAgentId })` (worker-to-worker edges rejected, reviewer is
   parent-side).
2. **Dispatch gate decision** - `evaluateDispatchGate({ run, recipient,
   providerAssignments, providerLimit, budgetState, preReserved })` ->
   `{ allowed, reason, budget? }`. The database reads and reservation stay in
   the adapter.
3. `evaluateRunTransition({ from, to, hasError, hasResult })` -> the next
   state or typed error, matching `transitionRun`'s rules.
4. `evaluateInboxClaim({ messages, limit, leaseMs, nowMs })` -> the ordered
   claim list and per-message lease deadlines.
5. `classifyMessageOutcome({ result, error, retryable })` -> the
   complete/fail decision and retry hint.

Every function takes its data explicitly; none reads the database, clock or
environment, and none allocates ids.

## 4. Port contract

| Port | Shape | Host (adapter) | Pure core |
| --- | --- | --- | --- |
| store | `AgentBusStoreV1` (the 13+ methods above) | SQLite via `createDatabase` | receives read results as values |
| clock | `now(): epochMs` | `Date.now` | timestamps are inputs |
| ids | `idFactory(prefix)` | `randomUUID` | ids are inputs |
| env | `env` object | `process.env` | parsed values only |
| budget | `modelBudget.check/record/reserve` | `createModelBudget` | budget snapshots as inputs |
| crypto | token hashing | `node:crypto` | hashes compared as values |

## 5. Staged migration (each tier = one slice = one worktree)

**Tier 0 - parity harness (no production change).** A scripted `AgentBusStoreV1`
fake with fixed ids/clock; golden JSON of broker method return values and
persisted-write traces for: create/start/transition, send/claim/ack/complete/
fail, duplicate send, worker-to-worker rejection, provider concurrency limit,
budget exhaustion, cancel, checkpoint, heartbeat and unknown-outcome handling.

**Tier 1 - authority decisions.** `authorizeActor`, `resolveRecipientTarget`,
`canMessageAgent`.

**Tier 2 - dispatch gate.** `evaluateDispatchGate` with the database reads and
`modelBudget` reservation still in the adapter.

**Tier 3 - lifecycle decisions.** `evaluateRunTransition`.

**Tier 4 - inbox and message outcomes.** `evaluateInboxClaim`,
`classifyMessageOutcome`.

Each tier keeps `createAgentBus`'s returned object shape and every error
message unchanged.

## 6. Verification and rollback

Per tier: Tier-0 goldens byte-identical (`UPDATE_AGENTBUS_GOLDENS=1` only for an
approved change); `apps/api/test/agentBus.test.js`, `agentTaskOps.test.js`,
`swarmRunner.test.js` green; full `apps/api` suite non-regressing (baseline
1423 / 1421 pass / 1 pre-existing aiDoctor failure); `./workspace self-check`
exit 0; local `--ff-only` merge only. Tier commits are independent, so one tier
can be reverted without touching another.

## 7. Risks

- The closure shares live database state across ~25 functions; reducers must
  stay read-only over values and never cache store results across calls.
- `dispatchGate` mixes an authoritative read, a reservation and a decision in
  one critical section - keep the reservation in the adapter and pass the
  decision inputs in.
- Async paths and `appendEvent` ordering are observable in the persisted
  traces; Tier-0 goldens must include them.

## 8. Decisions (resolved)

Resolved before Tier 1 by the recommended defaults (recorded in the status block
above):

1. **Store fake vs real SQLite in Tier 0 (resolved: fake store):** a fake
   in-memory store is hermetic and reviewable; the real database path is already
   covered by the existing suite.
2. **Tier granularity (resolved: five independent tiers):** keep Tier 0-4
   separate as above - lifecycle and inbox rules are where subtle drift hides,
   and independent commits let one tier revert without touching another.
3. **Message-outcome shape (resolved: decision objects, adapter throws):** the
   core returns decision objects; the adapter throws/preserves the existing
   error messages and envelopes exactly.

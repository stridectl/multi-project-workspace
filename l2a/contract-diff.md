# L2a Read-Only Contract Diff — Prototype vs T1 Contracts

Status: READ-ONLY. No production repository, plan, database, service, cron, or provider state was modified. This report is a new artifact in the isolated L2a worktree `multi-project-workspace-worktrees/unified-workspace-l2a` (branch `work/l2a-cross-repo`, base prototype `a58e2cb`). The plan file and all production repos were read-only.

Scope: prototype `manifest.json`, `workflow/pilot.json`, `schema/manifest.schema.json`, `schema/workflow.schema.json`, `schema/run-report.schema.json`, `simulator/harness.py`, and `docs/canonical-contract.md` compared with MPW schemas, stridectl adapter/runtime/quota contracts, co-cli backend/AGENTS, and `.swarm-policy`.

Method: read-only inspection and schema summaries; findings cite source file/line references. No production or plan files were written. The L2a simulation uses synthetic co-cli/stridectl repositories/worktrees; it does not check out or write production worktrees.

## Contract map and findings

| Concept | Prototype | MPW | stridectl | co-cli | .swarm-policy | Finding |
| --- | --- | --- | --- | --- | --- | --- |
| Authorization/permission class | Manifest/workflow/report have no authorization/permission/mutation/reversibility fields | `task.schema.json:13,46,57`; `work-item.schema.json:12,71,75,86,107,110,117,124`; `authorization-reference.schema.json:10,28`; `delegation-ledger.schema.json:12,38,67` | `policy.ts:8-21,66-133`; `contract.ts:100-107` | `AGENTS.md:6-9,42-46`; `co_backend.py:87-111`; `swarm_control.py:7-9,177-213` | `WORKSPACE-POLICY.md:5-13` | **Gap:** implement writes without authorization/permission/mutation class; lease is not authorization; case is not authorization |
| Project-wide fenced lease | `LeaseStore` is run-scope/per-repo; no project/allowlist/binding/fencing/heartbeat/expiry/status | `project-writer-lease.schema.json:1`; `swarm-execution-ledger.schema.json:156-186,311-327,514-586` | — | — | `WORKSPACE-POLICY.md:8-17` | **Gap:** production lease semantics absent; prototype lease is a simulation guard, not a writer lease |
| Case/task authority | No case/task/association fields | `case-record.schema.json:8-35`; SWARM-CONSOLIDATION-005 | — | — | — | **Gap:** case/task IDs/associations missing; association must never imply execution authority |
| Provider/quota/spend/zero auto-spawn | Mock provider only; no quota/window/hard limit/reserve/unknown fail-closed/spend cap | `work-item.schema.json:107,110,117,124`; `swarm-execution-ledger.schema.json` | `README.md:7-10`; `quota-policy.ts:9-150`; `contract.ts:10-107` | `co_backend.py:87-111`; `swarm_control.py:7-9,177-213` | `defaults.json:34-39,61-64` | **Gap:** no provider capability/quota/spend cap/zero-auto-spawn/keystore/billing gate; mock is not a production provider |
| Worktree/integration/allowlist | Synthetic git worktrees; no allowlist/HEAD/base/status/evidence/integration authorization | `project-writer-lease.schema.json:1` (allowlist); `swarm-execution-ledger.schema.json` | — | — | `WORKSPACE-POLICY.md:5-17,25-27` | **Gap:** no isolated-write/allowlist/base HEAD/status/evidence/integration gate |
| Console permission/ask-first/firewall | None | — | — | `AGENTS.md:6-9,42-46`; `co_backend.py:87-111`; `swarm_control.py:7-9,177-213` | — | **Gap:** no console action permission/approval/write-root/allowed-action model |
| Runtime profiles/spawner/keystore/quota | None | — | `README.md:7-10`; `contract.ts:10-107`; `policy.ts:8-21,66-133`; `quota-policy.ts:9-150`; `workspace.yaml:1-9` | — | — | **Gap:** no profile compiler/spawner/keystore/policy/quota reference in prototype |
| Report/audit/provenance/rollback/demotion | Report has execution/verification/disposition/synthetic/real/limitations; no authorization/lease/quota/evidence/policy/rollback/demotion | `work-item.schema.json:12,71,75,86,107,110,117,124`; `swarm-execution-ledger.schema.json:156-186,311-327,514-586` | — | — | — | **Gap:** report lacks audit/provenance/rollback/demotion/quota/caps and policy version |

## Detailed findings

### F1 — Authorization, permission class, mutation class, reversibility

Evidence:
- MPW task: `permissionClass` enum READ/PROPOSE/MUTATE, `mutations`, `authorizationRef` at `task.schema.json:13,46,57`.
- MPW work item: `authorizationRef`, `mutationClass`, `reversibility`, `quotaPool`, `evidenceRefs`, `decisionRefs`, `conflictRefs` at `work-item.schema.json:12,71,75,86,107,110,117,124`.
- Authorization reference: `level` A0/A1/A2, `permissionClass`, `scope`, `source`, `provenanceClass` at `authorization-reference.schema.json:10,28`.
- Delegation ledger: `permissionClass`/`authorizationRef` at `delegation-ledger.schema.json:12,38,67`.
- Prototype manifest/workflow/report schemas have no authorization/permission/mutation/reversibility fields; the harness's `_implement` writes to a worktree without an authorization or mutation-class check; `LeaseStore` is a run-scope guard, not authorization.
- `.swarm-policy/WORKSPACE-POLICY.md:5-13` requires global read, isolated write, explicit integration, and separate commit/push/merge authority.
- `co-cli/AGENTS.md:6-9,42-46` requires ask-first and an ai-guard firewall for mutations; `co_backend.py:87-111` enforces permitted write roots; `swarm_control.py:7-9,177-213` routes mutations through governed CLI primitives/allowlists.
- `stridectl/src/runtime/policy.ts:8-21,66-133` defines hierarchical agent/project/tool policy; `contract.ts:100-107` enforces a Stage 1 boundary.

Semantic gap: prototype "implement" is a writer but has no authorization/permission/mutation class or reversibility; a lease is not authorization; a case association is not authorization. Recommended canonical additions: authorizationRef/permissionClass/mutationClass/reversibility/policyVersion; explicit deny-by-default for writes; lease/authorization/case as separate dimensions; .swarm-policy/co-cli/stridectl policy references.

### F2 — Project-wide fenced writer lease

Evidence:
- `project-writer-lease.schema.json:1` requires lease_id, project_id, task_id, run_id, worker_id, owner_id, repositories, allowlist, allowlist_sha256, binding_sha256, authorization_ref, fencing_generation, acquired_at, heartbeat_at, expires_at, status (active/expired/revoked/superseded).
- `swarm-execution-ledger.schema.json:156-186,311-327,514-586` carries allowlist/fencing/lease status.
- Prototype `LeaseStore` is run-scope/per-repo with a lease id equal to the run id; it has no project/task/worker/owner/allowlist/binding/fencing/heartbeat/expiry/status semantics. The L2a `lease_repos` extension is a deterministic simulation guard, not a production lease.

Semantic gap: run-scope lease cannot enforce project-wide writer exclusivity, allowlist binding, fencing generation, heartbeat expiry, or revocation. Recommended canonical additions: full lease schema/binding/fencing/expiry/revocation; explicit run-scope simulation label; no inference of production lease from simulation lease.

### F3 — Case/task authority and associations

Evidence:
- `case-record.schema.json:8-35`: authority is decision-only and `grants_execution_authority` is false.
- SWARM-CONSOLIDATION-004/005 reconcile cases/tasks and associations; association is not execution authority.
- Prototype manifest/workflow/report have no case/task/association fields.

Semantic gap: adding case/task IDs without the authority invariant could imply that a case or task grants execution. Recommended additions: case/task/association references; explicit `grants_execution_authority: false`/decision-only authority; report/plan references; no authorization inference from association.

### F4 — Provider capability, quota, spend, zero auto-spawn, keystore, billing gate

Evidence:
- `work-item.schema.json:107,110,117,124` includes quotaPool/evidenceRefs/decisionRefs/conflictRefs.
- `stridectl/README.md:7-10`: zero auto-spawn, profile compilation, isolated spawner, local BYOK key store.
- `stridectl/src/runtime/quota-policy.ts:9-150`: quota units/windows/hard limits/reserve policy/observation max age/unknown quota fail_closed/eligibility with billingAllowed and executorAvailable.
- `stridectl/src/adapters/contract.ts:10-107`: backend adapter contract/Stage 1 boundary; `policy.ts:8-21,66-133` permission policy.
- `.swarm-policy/defaults.json:34-39,61-64`: execution hold flags/resource gates and sync_remote off for simulation repos.
- Prototype has only `providers.mock.real=false`; no quota window/hard limit/reserve/unknown fail-closed/spend cap/zero-auto-spawn/keystore/billing gate.

Semantic gap: a mock provider is not a production provider; no spend/retry/quota budget can be enforced or audited from the prototype manifest/workflow/report. Recommended canonical additions: provider capability/quota policy/spend cap/zero-auto-spawn/keystore/billing gate/rollback/demotion; explicit L2a zero-speak/zero-write boundary; no live provider or quota claims from mock results.

### F5 — Worktree/integration/allowlist and evidence

Evidence:
- `.swarm-policy/WORKSPACE-POLICY.md:5-13` global read/isolated write/explicit integration; lines 15-17 dispatch contract with repository root/worktree/branch/base HEAD/role/allowed write scope and fail closed for main/outside/ambiguous; lines 25-27 evidence and separately authorized integration.
- `project-writer-lease.schema.json:1` allowlist/allowlist_sha256/binding_sha256; `swarm-execution-ledger.schema.json` allowlist/status/fencing.
- Prototype uses temporary git worktrees but has no allowlist/base HEAD/before-after status/changed paths/evidence or separate integration authorization.

Semantic gap: the prototype proves deterministic local worktree operations, not production worktree confinement/integration evidence. Recommended canonical additions: worktree/allowlist/base HEAD/status/evidence/integration gate; commit/push/merge separate; L2a remains isolated/synthetic.

### F6 — Console permission/ask-first/firewall

Evidence:
- `co-cli/AGENTS.md:6-9,42-46`: no silent automation; mutating operations require ai-guard/permission; verify is read-only.
- `co-cli/backend/co_backend.py:87-111`: permitted write roots and `require_write`; `swarm_control.py:7-9,177-213`: governed CLI primitives/strict action allowlisting.
- Prototype has no console action permission/approval/write-root/allowed-action model.

Semantic gap: prototype actions cannot represent console ask-first/firewall/permission scopes. Recommended additions: console action authorization/approval/write roots/allowed actions; explicit no-silent-mutation rule; L2a no production writes.

### F7 — Runtime profiles/spawner/keystore/quota/policy

Evidence:
- `stridectl/README.md:7-10`: zero auto-spawn, profile compiler, isolated spawner, local BYOK key store.
- `stridectl/src/adapters/contract.ts:10-107`, `src/runtime/policy.ts:8-21,66-133`, `src/runtime/quota-policy.ts:9-150`, `workspace.yaml:1-9`.
- Prototype has no adapter/runtime profile/policy/quota/keystore reference.

Semantic gap: the prototype cannot represent multi-engine profile compilation, isolated spawner/keystore, policy precedence, or quota eligibility. Recommended canonical additions: adapter/runtime profile/policy/quota/keystore contract and references; L2a mock only.

### F8 — Report/audit/provenance/rollback/demotion/quota

Evidence:
- MPW work item evidence/decision/conflict/quota refs at `work-item.schema.json:107,110,117,124`; execution ledger allowlist/fencing/status at `swarm-execution-ledger.schema.json:156-186,311-327,514-586`.
- Prototype report has execution/verification/disposition/synthetic/real/limitations, but no authorizationRef/lease/fencing/quota/evidenceRefs/decisionRefs/conflictRefs/policyVersion/rollback/demotion.

Semantic gap: the report proves a synthetic run but not production audit/quota/rollback/demotion. Recommended canonical additions: audit/provenance refs, lease/fencing, quota/spend, policy version, rollback/demotion, synthetic-vs-real, explicit limitations; L2a summary must state zero live spend/zero production writes and run-scope lease semantics.

## Duplicates and ownership

- Task/worktree/lease/authorization/quota/provider/rollback concepts overlap across MPW, stridectl, co-cli, and .swarm-policy. The plan's ownership map remains authoritative: MPW for task/file/worktree/state/lifecycle; agents for scheduler/roles/worktrees/guard; entry for entrypoint/facade; co-cli for console; curl-ai-bridge for provider/MCP; stridectl for runtime profiles/spawner/keystore/quota; .swarm-policy for launch/isolation/integration policy.
- The prototype must remain an adapter/simulation, not a duplicate production implementation. L2a synthetic co-cli/stridectl repos are fixtures, not production worktrees.

## Recommended canonical contract additions (for later reconciliation, not applied here)

1. Add authorization/permission/mutation/reversibility/policyVersion/authorizationRef to manifest/workflow/report; require explicit authorization for writes; lease/case/association never imply authorization.
2. Add project-wide fenced lease fields (allowlist/binding/fencing/heartbeat/expiry/status/revocation) and a separate run-scope simulation lease label.
3. Add case/task/association fields with decision-only authority/no execution authority.
4. Add provider capability/quota window/hard limit/reserve/unknown fail-closed/spend cap/zero-auto-spawn/keystore/billing gate/rollback/demotion.
5. Add worktree/allowlist/base HEAD/status/evidence/integration gate; commit/push/merge separate.
6. Add console action permission/approval/write-root/allowed-action model; no silent mutations.
7. Add report audit/provenance/quota/rollback/demotion/synthetic-vs-real/limitations; keep synthetic results labeled.

## L2a execution boundary

This diff is read-only. L2a will run in the isolated worktree with synthetic co-cli/stridectl repositories/worktrees, zero live provider calls, zero spend, zero production writes, and no changes to production repos or the plan. The L2a report will record the scenario matrix and any residual schema gaps. L2b remains blocked until L2a passes and explicit budget/retry caps are granted.

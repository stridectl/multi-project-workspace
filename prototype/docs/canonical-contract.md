# Canonical Contract — T1 Workspace Core (Prototype)

Status: Phase 0/1 design draft in an isolated prototype worktree. Not production code, not an authorization grant.

## Source designs and what they establish

| Source | Establishes |
| --- | --- |
| `multi-project-workspace/docs/operations/repository-architecture-map.md` | Repository inventory, responsibility layers, dispositions, service topology, integration contracts, gaps. |
| `entry/Docs/F1-control-plane-design-v1.0.0/.../README.md` | Federated workspace reliability: operation envelope, Git repository registry, artifact registry, cross-schema invariants, non-goals. |
| `TODO-LEDGER-002...md` | Separated readiness/authorization/execution/verification/disposition lifecycle; maturity is not authorization. |
| `SWARM-CONSOLIDATION-004/005` | Case/task reconciliation and bidirectional association/conversion contract; association does not grant execution authority. |
| `agents/README.md` | Roles/jobs/pools/scheduler/router/trust/worktrees/guard and portable workflow bridge. |
| `co-cli`, `curl-ai-bridge`, `stridectl` READMEs | Console, provider/MCP bridge, runtime profile compiler/spawner. |
| `multi-project-workspace/docs/architecture/ENV-LOADER-CONTRACT.md`, `HEADLESS-CLI-ADAPTER-REGISTRY-001.md` | Environment loader and headless CLI adapter contracts. |

## T1 ownership / overlap

| Capability | Canonical owner | Overlap treatment |
| --- | --- | --- |
| Task/file/worktree/state registry | `multi-project-workspace` | Canonical; other surfaces adapt/read-only. |
| Lifecycle dimensions/associations | `multi-project-workspace` + TODO-LEDGER-002/SWARM-005 | Adopt dimensions/link contract; no duplicate status. |
| Roles/jobs/pools/scheduler/worktrees/guard | `agents` | Canonical execution; `entry` is a facade. |
| Operator entrypoint/design | `entry` | Thin facade; no policy/state duplication. |
| Console | `co-cli` | Canonical console; MPW board is a read model/adapter if needed. |
| Provider/MCP bridge | `curl-ai-bridge` | Canonical provider/MCP; `stridectl`/`agents` adapt. |
| Runtime profiles/spawner/keys | `stridectl` | Canonical runtime CLI; no duplicate key stores. |
| Launch/isolation policy | `.swarm-policy` | Canonical guard/launchers; consumers honor it. |
| Domain simulations | `stridenet-*`, `stridenet-simulation-*`, `p2p-folder-chat` | T2 adapters/mocks; inventory first; no blind merge. |
| Governance evidence/legacy | `master-report`, `docs`, `stage-*`, `wp*`, `remediation-planning-v1`, `archive` | Preserve/evidence; archive/reference only after disposition. |

## Canonical contract rules

1. One owner per requirement/contract; overlapping implementations become adapters/facades or explicit deprecations.
2. Readiness/authorization/execution/verification/disposition remain separate dimensions; maturity never grants authorization.
3. Association/case links never grant execution authority or writer leases.
4. A lease does not create authorization; authorization does not imply a lease.
5. No operation infers authorization from a prior run or the existence of a lease alone.
6. Mutations require a scoped lease/fencing; leases are released on failure/crash recovery paths, with stale-lease inspection.
7. Synthetic/mock results are labeled separately from real measurements; a passing mock is not production capability.
8. Portable paths resolve from the executable/manifest, not the operator's home; no absolute paths in tracked contracts/tests.

## Manifest/workflow contract

- `manifest.json`: T1 repositories/roles/jobs, mock provider, synthetic simulation repos, evaluation levels, portability baseline. `path_hint` is relative; no absolute paths.
- `workflow/pilot.json`: ordered steps with dependencies; implement carries an idempotency key and change; measure carries the test command; failure preserves partial effects.
- `run-report.json`: run IDs, input hashes, per-step results, execution/verification/disposition, partial artifacts, synthetic/real flags, limitations, next steps.

## Evaluation/portability

- L0: manifest/workflow contract validation, valid and invalid fixtures, no vacuous passes.
- L1: single synthetic repo/local workflow; happy path, idempotency, missing dependency, review rejection, lease conflict, kill-switch, partial failure, test failure; portability smoke with copied tree, temporary HOME, alternate cwd.
- L2/L3: not evaluated here; require separate authorization/gates and real/multi-repo/overnight evidence.

## Open gaps / next

- Full T1 inventory for `stridenet-*`/`p2p` is T2 and is out of this T1 prototype scope.
- L2 multi-repo/worktree workflow and L3 live/overnight evaluation are not implemented.
- Formal role-lock for direct burn/relay paths remains a separate design; this prototype's lease is a run-scope execution guard, not a production role-lock.
- The production MPW/agents/entry/co-cli/curl/stridectl contracts are not modified by this prototype.

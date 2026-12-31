# Unified Workspace Prototype (T1)

Status: isolated mock prototype in a `multi-project-workspace` worktree. No production files, services, databases, cron jobs, provider calls, merges, or pushes were changed.

## What this demonstrates

- Synthesis of overlapping T1 designs into one manifest/workflow contract, with historical designs preserved as evidence.
- A deterministic mock/simulation core: synthetic repositories, worktrees, a fake provider, leases, kill-switch, idempotency, and failure injection.
- A reusable pilot workflow: discover -> plan -> implement -> review -> integrate -> measure -> handoff.
- Progressive evaluation at L0 (contract/mock) and L1 (single synthetic repo/local), with explicit limitations.
- A portability smoke test: run the harness from a copied tree with a temporary `HOME` and alternate cwd.

This is not the production control plane. It does not replace `multi-project-workspace`, `agents`, `entry`, `co-cli`, `curl-ai-bridge`, or `stridectl`, and it does not call real providers or spend quota.

## Source designs

- `multi-project-workspace/docs/operations/repository-architecture-map.md`
- `entry/Docs/F1-control-plane-design-v1.0.0/F1-control-plane-design/README.md`
- `tmp/opencode/baseline-2a/reports/workspace-inspections/TODO-LEDGER-002-canonical-lifecycle-design-2026-11-18T1856+0530.md`
- `multi-project-workspace/docs/architecture/SWARM-CONSOLIDATION-004.md` and `SWARM-CONSOLIDATION-005-BIDIRECTIONAL-CASE-TASK.md`
- `agents/README.md`, `co-cli/README.md`, `curl-ai-bridge/README.md`, `stridectl/README.md`
- `docs/canonical-contract.md` in this prototype records the T1 overlap/ownership inventory.

## Run

```sh
cd prototype
python3 -m unittest discover -s tests -v
python3 -m simulator.harness \
  --manifest manifest.json \
  --workflow workflow/pilot.json \
  --run-dir /tmp/unified-workspace-prototype-run \
  --run-id demo
```

The harness writes `run-report.json` in the run directory. Exit codes: 0 success, 1 failed/blocked, 2 contract error.

## Evidence and limitations

- Synthetic repositories/worktrees and a fake provider; no real provider, quota, spend, or overnight execution.
- L0 contract/mock and L1 single-repo/local only. L2 multi-repo/worktrees and L3 live/overnight require explicit authorization and separate gates.
- The portability smoke test covers relocation/cwd/HOME for the prototype, not full cross-OS production portability.
- The report labels synthetic results separately from real measurements.

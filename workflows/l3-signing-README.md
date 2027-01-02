# Portable L3 Signing

This is the canonical portable source for the L3 signing unit. The isolated L3
worktree remains a review mirror; this directory is the source of truth.

## Files

- `workflows/l3-signing-api.mjs` — local signing API; default documents are
  `../docs/governance`; records default to
  `~/.local/state/curl-ai-bridge/l3-signing`.
- `workflows/l3-signing-api.test.mjs` — API test suite.
- `workflows/l3-signing-operator.py` — starts the API with an ephemeral token,
  records ratification and authorization receipts, prints them, and stops the
  API. It does not store the token and does not execute L3.
- `workflows/l3-signing-preflight.py` — read-only preflight: required files,
  tool availability, document hashes, optional BYOK keystore presence/mode,
  and the API test suite.
- `workflows/l3-signing-preflight.json` — reusable read-only workflow.

## Secrets

Provider API keys remain in the existing BYOK store:
`~/.stridectl/keys.json` (mode 0600), managed with `stridectl keys`. The L3
signing API itself does not call a provider and does not need a provider key.
The signing token is generated per run by the wrapper and is not stored. If you
run the API manually and need a persistent token, use the OS keychain or another
named secret store; do not put it in the repository or portable bundle.

## Preflight

```sh
python3 workflows/l3-signing-preflight.py
```

This checks required files, tools, document hashes (including the checklist's
contract SHA-256 binding), the contract's known draft-hygiene text, the optional
BYOK keystore presence/mode, and the API test suite. It does not sign or execute
L3.

The JSON workflow is explicitly marked `registered: true` for repository
fallback discovery. It can be dry-run from any working directory:

```sh
# From repository checkout
node scripts/swarm-workflow.mjs run l3-signing-preflight

# From portable bundle
node workflows/swarm-workflow.mjs run l3-signing-preflight
```

Workflows may opt into the repository root with `"cwd": "."` (the preflight JSON
does this); other workflows retain the caller's cwd. Executed steps with
`evidence: "ledger"` derive `run-ledger.jsonl` under the resolved workflow state
directory, preserving canonical/legacy layout selection; dry-runs do not write it.

## Sign

```sh
python3 workflows/l3-signing-operator.py \
  --operator 'Operator Name' \
  --role 'L3 Operator' \
  --ratification-signature 'typed ratification' \
  --authorization-signature 'typed authorization' \
  --authorization-id 'L3-RUN-001' \
  --scope 'Run scope summary' \
  --budget 'Run budget summary' \
  --quota hold \
  --scope-approved \
  --ceilings-approved \
  --amendments 'none'
```

The scope/ceiling approval flags and nonempty `--amendments` value are required;
the wrapper refuses to invent those decisions or record an unmarked checklist as
approved. Use `none` only when that is the operator's explicit decision.

Use the narrowest real values. `--quota authorized-readonly` only with separate
authorization. The wrapper prints both receipts and the records directory.
Ratification is bound to the exact checklist hash; a changed checklist requires
re-ratification before an authorize request can be recorded. The wrapper pins
the API to this checkout's `docs/governance` directory and verifies the API's
document hashes before recording either receipt.

An authorize request is recorded as an **attestation only**, not as approval
evidence. Its receipt has `receiptSemantics: "attestation-only-not-l3-approval"`,
`approvalEvidence: false`, and `authorizationStatus: "pending-separate-gates"`.
The API does not verify external reviewer, task, base/head, quota, or
pre-execution gates; those remain separate governance gates. The API and wrapper
do not execute L3; L3 remains held until the separate L3 task/run gates are met.

## Portability

Requires Python 3 and Node. The wrapper and preflight use stdlib only and
relative paths; the API uses Node. They work on Linux, macOS, and Windows
(subject to the local Python/Node installs). Workflow execution uses `python3`
on POSIX and `py` on Windows by default; set `PYTHON` to override the executable.
Direct preflight checks accept `python3`, `python`, or `py`. The portable bundle
excludes or redacts secret-bearing files; the workflow uses the secret store at
runtime, not inside the bundle.
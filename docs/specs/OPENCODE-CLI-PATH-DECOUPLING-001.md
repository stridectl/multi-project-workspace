# OPENCODE-CLI-PATH-DECOUPLING-001

> **SUPERSEDED — HISTORICAL ONLY (2026-12-13).** This document's former `stridectl_sandbox`-before-PATH rule was the direct source of the private OpenCode resolution/provisioning behavior that conflicted with the later Co-CLI architecture. It is not normative and must not be used to implement or deploy OpenCode resolution. The active contract is [NATIVE-CLI-OWNERSHIP-001](NATIVE-CLI-OWNERSHIP-001.md): explicit `OPENCODE_BIN` → user `PATH` → `~/.opencode/bin/opencode` fallback; no StrideCtl-private OpenCode candidate or PATH prefix.

**Status:** SUPERSEDED; retained for historical provenance only
**Contract:** `opencode-resolver/v1`
**Baseline commit:** `ae63c36a4f2a22a2afbc96076f819e3e8130c769`

## 1. Purpose

Decouple OpenCode CLI discovery from machine-specific installation paths while preserving the OpenCode backend and the legacy installation during a staged migration. Consumers will ultimately use one deterministic resolver rather than embedding a user-specific path or independently searching PATH.

This slice delivers only the canonical resolver and deterministic tests. Consumer integrations, PATH profile verifier changes, systemd migration, and legacy-binary retirement remain separate R2–R7 slices.

## 2. Scope

### In scope (R0 + R1)
- Define `opencode-resolver/v1` precedence and failure behavior.
- Add `scripts/opencode-resolver.mjs`.
- Add `apps/api/test/opencode-resolver.test.js`.
- Provision dedicated R0 and R1 Git worktrees from the verified baseline.

### Out of scope
- Changes to `swarm-cli.sh`, `swarm-relay.mjs`, CURL AI Bridge, StrideCtl, or toolchain verification.
- Shell profile, systemd, service, credential, provider, or quota changes.
- Removing or moving `~/.opencode/bin/opencode`.
- Commit, push, merge, release, dispatch, or live provider requests.

## 3. Canonical resolver contract: opencode-resolver/v1

### 3.1 Resolution precedence

1. **Explicit override — `OPENCODE_BIN`.** If set and non-empty after trimming, it is authoritative. It must resolve to a regular file and pass executable permission validation (`X_OK`). Invalid override fails closed with `invalid_opencode_bin`, exit code 2. Never fall through.
2. **StrideCtl sandbox binary.** Check `$STRIDECTL_HOME/bin/opencode` when `STRIDECTL_HOME` is set; otherwise check `$HOME/.stridectl/bin/opencode`. It must be an executable regular file.
3. **PATH.** Walk PATH entries left-to-right, skip empty entries, and resolve each `opencode` candidate. Invalid candidates are skipped with structured diagnostics. Do not select a self-referential candidate.
4. **Legacy fallback.** Check `$HOME/.opencode/bin/opencode`. Retain until the separately gated R1–R7 migration completes.

If no candidate resolves, return `opencode_not_found` and shell exit code 127. Never substitute a different provider, model, or executable.

### 3.2 Node result envelope

Success:
```js
{
  ok: true,
  binPath: '/absolute/requested/path',
  realPath: '/canonical/real/path',
  source: 'override' | 'stridectl_sandbox' | 'path' | 'legacy_fallback',
  skipped: []
}
```

Failure:
```js
{
  ok: false,
  reason: 'invalid_opencode_bin' | 'self_referential_wrapper' | 'opencode_not_found',
  binPath: null,
  realPath: null,
  detail: '...',
  checked: [],
  skipped: []
}
```

`checked` is the ordered audit trail and records every candidate path inspected, in strict precedence order, including candidates that are missing, non-executable, broken, or self-referential. Each entry is `{ candidate, source }`. `skipped` contains only rejected PATH candidates and their structured rejection metadata (`not_executable`, `broken_or_loop`, or `self_referential_wrapper`). A PATH candidate therefore appears in both arrays when rejected; a selected candidate appears in `checked` but not `skipped`. This distinction is normative for all resolver bindings, including R2.

### 3.3 PATH diagnostics

For each non-matching PATH candidate:
- Missing, non-regular, or non-executable: `{ candidate, status: 'not_executable' }`.
- Broken symlink or symlink loop (`ENOENT` after link inspection or `ELOOP`): `{ candidate, status: 'broken_or_loop' }`.
- Self-referential wrapper: `{ candidate, realPath, status: 'self_referential_wrapper' }`.

A valid later PATH entry remains eligible after a skip; the regression test must assert that it resolves after an earlier self-referential wrapper. Every inspected candidate, including the sandbox and legacy tiers, is appended to `checked` before validation. If no candidate resolves and at least one self-referential wrapper was skipped, final reason is `self_referential_wrapper`; otherwise `opencode_not_found`.

Self-reference detection includes the caller script's canonical path, caller-supplied excluded canonical paths, and the known `opencode2` shell-wrapper signature that delegates to sibling `opencode`. Invalid explicit overrides fail closed rather than being skipped.

### 3.4 Path and validation rules
- `binPath` is the absolute candidate path used for selection; `realPath` is its canonical realpath.
- Selected targets must be regular files and executable.
- Symlinks to valid executables are accepted.
- Whitespace-only `OPENCODE_BIN` is treated as unset.
- PATH is searched left-to-right; empty segments are ignored.
- No shell interpolation or command-string construction is part of the resolver.

### 3.5 POSIX shell binding

R2 will expose `resolve_opencode_bin`: resolved path on stdout, exit 0 on success, 2 for invalid explicit override, and 127 when not found. R2 must consume this resolver contract rather than reimplement precedence.

## 4. Deterministic R1 test matrix

| ID | Fixture | Expected |
|---|---|---|
| T01 | Valid explicit override | `override`; canonical realPath |
| T02 | Missing explicit override while PATH is valid | `invalid_opencode_bin`; no fallthrough |
| T03 | Non-executable override (0644) | `invalid_opencode_bin` |
| T04 | Directory as override | `invalid_opencode_bin` |
| T05 | Whitespace-only override | Unset; Tier 2 considered |
| T06 | Sandbox and PATH binaries exist | Sandbox wins |
| T07 | Sandbox absent; valid PATH candidate | PATH wins |
| T08 | Sandbox and PATH absent; legacy exists | Legacy fallback wins |
| T09 | Candidate path contains spaces | Path preserved |
| T10 | Symlink loop / self-referential wrapper | Skipped with diagnostic; no hang |
| T11 | All tiers absent | `opencode_not_found` |
| T12 | npm-exec PATH ancestry classification | R6 verifier scope, not R1 |

R1 may add focused cases for `STRIDECTL_HOME`, PATH ordering, empty PATH entries, broken symlinks, and wrapper diagnostics.

## 5. Worktree and file ownership

| Slice | Worktree | Branch | Writable paths |
|---|---|---|---|
| R0 | `~/Code/wt-opencode-r0` | `docs/opencode-cli-path-decoupling-r0` | `docs/specs/OPENCODE-CLI-PATH-DECOUPLING-001.md` |
| R1 | `~/Code/wt-opencode-r1` | `feat/opencode-cli-path-decoupling-r1` | `scripts/opencode-resolver.mjs`, `apps/api/test/opencode-resolver.test.js` |

Both worktrees are based on `ae63c36a4f2a22a2afbc96076f819e3e8130c769`. Main checkout and all other worktrees are read-only for this slice. Do not overwrite or clean unrelated files.

## 6. Verification and exit criteria

- Unit tests use Node's built-in test runner; no network or external service.
- Resolver syntax and targeted tests pass.
- `git diff --check` passes in both worktrees.
- Only the three owned files are changed/untracked.
- Both worktrees remain uncommitted and unpublished.
- Main checkout and pre-existing worktrees remain unchanged by this slice.

## 7. Later authorization gates

R2 (shell binding), R3 (CURL AI Bridge runtime), R4 (MPW relay), R5 (StrideCtl), R6 (toolchain verifier), and R7 (systemd runbook) each require separate authorization. Legacy fallback retirement, PATH edits, systemd mutation/reload, and service activation require their own explicit gates. Completion of R0 + R1 grants no authority for those actions.

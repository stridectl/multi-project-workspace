# NATIVE-CLI-OWNERSHIP-001

**Status:** ACTIVE — normative Co-CLI ownership policy
**Effective date:** 2026-12-13
**Supersedes:** the sandbox-first OpenCode precedence in `OPENCODE-CLI-PATH-DECOUPLING-001` and conflicting deployment/runbook instructions.

## 1. Principle

OpenCode is an independently installed, user-owned native CLI backend. MPW/StrideCtl may discover, validate, supervise, and invoke it through supported interfaces. Co-CLI development is not authority to install, clone, fork, replace, relocate, wrap, or modify the OpenCode installation. This policy change is intentionally limited to OpenCode; it does not alter Codex or Goose provisioning.

## 2. OpenCode resolution contract

1. A non-empty explicit `OPENCODE_BIN` is authoritative; invalid values fail closed.
2. Otherwise search the user-provided `PATH` from left to right.
3. If PATH has no executable, check the conventional user installation `~/.opencode/bin/opencode`.
4. Never probe or select `~/.stridectl/bin/opencode`, `$STRIDECTL_HOME/bin/opencode`, or `~/.stridectl/tools/npm/opencode`.
5. Do not prepend `~/.stridectl/bin` to the OpenCode child PATH.

The selected executable must be a regular executable file. Valid symlinks may be canonicalized. Self-referential wrappers must be rejected. An invalid explicit override must not fall through.

## 3. Ownership boundaries

- OpenCode installation and upgrades belong to the user.
- OpenCode authentication, credential stores, sessions, database, cache, and user configuration remain owned by OpenCode.
- MPW/StrideCtl may keep its own orchestration state, adapter metadata, and workspace-level policy. It must not delete, migrate, or rewrite native user data as part of backend discovery or cleanup.
- `swarm-cli relay` may resolve OpenCode only when the selected roster includes OpenCode. It may export the resolved user-owned path as `OPENCODE_BIN`; it must not install or prioritize a private copy.
- Any installation, migration, PATH edit, configuration change, or service change requires separate explicit user authorization for that exact action.

## 4. Regression gates

- Resolver tests prove PATH wins even when a StrideCtl-private binary exists.
- Resolver diagnostics never include a StrideCtl-private candidate.
- The conventional home fallback is used only after PATH misses.
- Invalid explicit overrides fail closed.
- No install command provisions `opencode-ai` into a StrideCtl-managed directory.
- No service/runbook procedure requires a StrideCtl-private OpenCode binary.

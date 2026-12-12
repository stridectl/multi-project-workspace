# Swarm Overnight systemd OpenCode CLI migration runbook

**Status:** R7 documentation only; execution requires separate authorization
**Scope:** Replace the machine-specific OpenCode CLI lookup in the user service with the canonical resolver path established by OPENCODE-CLI-PATH-DECOUPLING-001.
**Target unit:** ~/.config/systemd/user/swarm-overnight.service
**Related drop-in:** ~/.config/systemd/user/swarm-overnight.service.d/10-agents-scheduler.conf

## 1. Safety boundary

This runbook documents a future cutover. Writing or reviewing this document does not authorize any operational step below.

Until a separate cutover authorization is given, do not:

- edit the installed service unit or any drop-in;
- run systemctl --user daemon-reload, restart, start, stop, enable, or disable;
- activate the draft service or scheduler;
- move, rename, archive, or remove ~/.opencode/bin, including opencode and opencode2;
- change shell profiles, credentials, provider configuration, queues, or swarm state;
- commit, push, merge, or release this worktree.

The installed unit and scheduler drop-in were inspected read-only while preparing this runbook. Their contents are not modified by R7. Preserve all unrelated unit settings, including the existing Node.js PATH entry, the Code/entry PATH entry, state and migration environment variables, ExecStart, output paths, conditions, ordering, and scheduler ExecStartPost commands.

## 2. Preconditions and authority gates

A cutover operator must verify all of the following before touching the installed unit:

1. R0–R6 are integrated into the intended deployment revision, not merely accepted in separate uncommitted worktrees. Record the exact commit/revision and test evidence for each slice.
2. R0–R5 resolver consumers and R6 verifier are present in that integrated revision. Run their documented focused suites and the relevant repository-wide checks.
3. The resolver contract remains opencode-resolver/v1:
   - a non-empty OPENCODE_BIN is authoritative and invalid values fail closed;
   - STRIDECTL_HOME/bin/opencode is preferred when STRIDECTL_HOME is set, otherwise HOME/.stridectl/bin/opencode;
   - PATH is searched left-to-right, skipping empty segments and invalid candidates;
   - HOME/.opencode/bin/opencode is the legacy fallback only;
   - valid symlinks are canonicalized and the known self-referential opencode2 wrapper is rejected.
4. The intended sandbox binary exists as a regular executable file and its canonical target is the expected OpenCode CLI. Record both the selected path and real path.
5. The service's actual execution identity, HOME, working directory, environment, and PATH are understood. Do not assume an interactive login shell environment is inherited by a systemd user service.
6. The current service and drop-in have been backed up with ownership, permissions, timestamps, and SHA-256 hashes recorded in a separately approved backup location. Do not overwrite an existing backup.
7. Existing service safety gates and migration prerequisites remain satisfied, including STOP_SWARM conditions, state-directory and log-file type checks, dispatch-state ownership/mode checks, and the immutable migration manifest/witness requirements already documented in the canonical service draft.
8. A maintenance window, rollback operator, and explicit authorization for unit/drop-in mutation, daemon reload, and service verification/activation have been approved separately.

If any precondition is unknown or fails, stop. Do not use the legacy fallback as proof that the new deployment is ready.

## 3. Pre-cutover resolver verification

Run tests from the integrated deployment revision, not from an arbitrary developer shell. The resolver must be exercised in a non-interactive environment with OPENCODE_BIN removed and a deliberately minimal PATH.

Example POSIX test environment:

    env -u OPENCODE_BIN \
      HOME="$HOME" \
      PATH=/usr/local/bin:/usr/bin:/bin \
      /bin/sh -c '...'

Within that controlled shell, invoke the installed resolver binding and capture its structured diagnostics or resolved path. The exact invocation depends on the integrated consumer entry point; use the command documented by that revision rather than inventing a new wrapper.

Required assertions:

- With the sandbox binary present, resolution succeeds from the stridectl_sandbox tier even though the minimal PATH omits its directory.
- The selected binPath and realPath identify the expected executable.
- A deliberately invalid, non-empty OPENCODE_BIN fails closed with invalid_opencode_bin and does not fall through. Perform this negative test only in an isolated test invocation; do not contaminate the service environment.
- With the sandbox binary intentionally absent in an isolated fixture, PATH resolution follows left-to-right order and skips invalid candidates.
- Legacy fallback is reported only when earlier tiers are unavailable. It must not silently mask a missing or broken intended sandbox installation during the cutover.
- A self-referential opencode2 wrapper is rejected and is never selected.
- No test invokes a different provider or model as a substitute.

Run the focused R1, R2, R3, R4, and R5 test suites and R6 verifier tests using the commands recorded by their integrated repository/package metadata. Record commands, exit codes, test counts, revision identifiers, and resolver source/path results. R6 should be run in the same environment class used for the service, with any transient npm PATH entries interpreted only through its ancestry-aware classification.

## 4. Cutover design choices

Choose one resolver discovery strategy and document the chosen strategy in the change record.

### Option A — dedicated StrideCtl bin directory on service PATH

Add the StrideCtl bin directory ahead of standard system paths while preserving required existing service PATH entries. For this service, do not discard the Node.js runtime path or the Code/entry path.

Prefer a systemd specifier for the home directory rather than shell tilde expansion. For example, the PATH value may use:

    Environment="PATH=%h/.stridectl/bin:/home/sunilkr/.nvm/versions/node/v24.22.2/bin:/home/sunilkr/Code/entry:/usr/local/bin:/usr/bin:/bin"

The example reflects the currently inspected service environment and must be revalidated at cutover time. Do not copy it blindly if the Node version, service identity, or required paths have changed.

### Option B — explicit OPENCODE_BIN

Set OPENCODE_BIN to the verified absolute path of the intended sandbox executable. This is authoritative under opencode-resolver/v1: if the file is missing, non-regular, or non-executable, resolution must fail closed rather than fall through.

Use this option only when the binary path is stable and managed as part of deployment. Do not set OPENCODE_BIN to the legacy ~/.opencode/bin path merely to make the service pass.

Do not combine options casually. If both are configured, the explicit override wins and PATH ordering does not determine the selected executable.

## 5. Backup, edit, and static validation procedure

These steps are a future procedure and require explicit operational authorization.

1. Confirm the exact unit and drop-in paths. The expected drop-in directory is swarm-overnight.service.d beneath the user unit directory; confirm the actual file before acting.
2. Record the current contents, metadata, owner, mode, and SHA-256 of:
   - swarm-overnight.service
   - 10-agents-scheduler.conf
3. Create immutable, uniquely named backups in the approved backup root. Verify backup hashes against the originals before editing.
4. Make the smallest possible change to the service PATH or add the approved OPENCODE_BIN setting. Do not rewrite the whole unit.
5. Preserve all unrelated directives and every scheduler ExecStartPost command in the drop-in. The drop-in is not expected to need an OpenCode path change unless a separately verified reference is found.
6. Review the exact diff and confirm only the authorized directive changed.
7. Run static validation against the candidate unit files before daemon reload. Use systemd-analyze --user verify with the candidate unit path and any required drop-in context. A successful syntax check does not prove that the service can resolve or launch OpenCode.
8. Stop on warnings or errors that are not understood. Do not use daemon-reload as a validation shortcut.

## 6. Post-change verification and controlled activation

Only after a separate authorization explicitly permits daemon reload and service operations:

1. Reload the user manager once, then inspect the effective unit configuration with systemctl --user cat and systemctl --user show. Confirm the intended PATH or OPENCODE_BIN value and all preserved directives.
2. Verify resolver selection in the same non-interactive service environment. Confirm source is stridectl_sandbox, path, or override as intentionally configured; reject an unexpected legacy_fallback result.
3. Run StrideCtl's doctor command in its documented non-interactive mode and record the OpenCode resolver result. Do not assume a doctor subcommand or output format that is absent from the deployed version.
4. Run the swarm-relay pre-spawn resolution check using the integrated revision's documented invocation. Verify that resolution occurs before process creation and that failure prevents spawning.
5. Verify the resolved executable's real path, executable bit, ownership, and version using approved read-only checks.
6. Run verify-tools.py and review the PATH profile result. Persistent PATH profiles must still match exactly; transient npm entries may be exempted only when R6 confirms genuine npm exec/npx ancestry.
7. Perform a service execution test only when separately authorized. Prefer a bounded, non-dispatching diagnostic mode if the service supports one. Do not trigger scheduler work, swarm dispatch, provider requests, or queue mutations as a side effect of validation.
8. Observe service result, exit status, journal output, and expected logs. Confirm no unexpected provider/model substitution, queue activity, or state mutation.

A successful resolver check alone is not permission to activate the overnight scheduler.

## 7. Rollback

Rollback also requires explicit operational authorization if it entails unit mutation or daemon reload.

1. Stop further cutover activity. If an authorized service operation is running, follow the separately approved stop procedure.
2. Restore the exact backed-up unit and drop-in bytes, ownership, and permissions. Do not reconstruct them from memory.
3. Verify restored hashes against the pre-cutover records.
4. Run systemd-analyze --user verify on the restored candidate files.
5. Only with explicit authorization, reload the user manager and verify the effective configuration.
6. Keep the new sandbox binary and legacy binary untouched during rollback. Do not delete or move either installation as part of rollback.
7. Record the failure, evidence, restored hashes, and final service state. Do not commit or push without separate authorization.

## 8. Legacy binary retirement — separate future gate

Do not retire ~/.opencode/bin as part of the PATH cutover. The legacy resolver tier exists as a compatibility fallback and must remain available until all consumers and service contexts have demonstrated successful resolution without it.

Before any retirement proposal:

- prove R0–R6 are integrated and deployed;
- verify all known consumers use the canonical resolver;
- verify interactive, non-interactive, systemd, and automation contexts resolve the intended non-legacy executable;
- run the toolchain verifier and inspect all remaining references;
- confirm no process, script, wrapper, or scheduled job depends on opencode or opencode2 under the legacy directory;
- preserve an approved recoverable archive with verified hashes.

Archiving, moving, or deleting the legacy directory requires a distinct explicit authorization. This runbook grants none.

## 9. Change record template

For an authorized future cutover, record:

- approved change/authorization identifier and operator;
- integrated revision and R0–R6 commit identifiers;
- backup root, original metadata, and SHA-256 hashes;
- selected discovery strategy (PATH or OPENCODE_BIN);
- before/after unit diff and effective systemd properties;
- systemd-analyze verification output;
- resolver source, binPath, and realPath in non-interactive context;
- StrideCtl doctor and swarm-relay pre-spawn verification evidence;
- R6 verifier output and PATH profile classification;
- service test/activation authorization and observed result;
- rollback decision, if any;
- explicit statement that legacy retirement remains separately gated.

## 10. R7 completion boundary

R7 is complete when this runbook is reviewed and accepted as documentation. It does not install, edit, reload, start, stop, enable, disable, or activate any systemd unit; does not change the scheduler drop-in; does not alter PATH profiles; does not archive or remove the legacy binary; and does not authorize commits, pushes, merges, releases, swarm dispatch, or checkpoints.

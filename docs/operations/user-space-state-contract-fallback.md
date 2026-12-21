# User-space canonical state-contract fallback

Status: implementation in the isolated MPW-STATE-CONTRACT-FALLBACK-001
worktree. This does not change the state-context contract or migration
specifications.

## Trigger

The fallback is considered only for the default live state root
($HOME/.local/state/curl-ai-bridge) when neither SWARM_STATE_LAYOUT nor
SWARM_MIGRATION_GENERATION was explicitly supplied and
systemctl --user show swarm-overnight.service is unavailable or returns an
empty environment.

A non-empty systemd environment remains authoritative. A custom state root,
partial explicit layout/generation, or incomplete explicit evidence-root pair
does not receive an inferred fallback.

## Resolution

1. Read active/.migration-cutover-v2.json from the selected state root.
2. Validate the marker's schema, generation, operation IDs and digest formats.
3. Use its parent_operation_id only to locate the candidate archive directory:
   $SWARM_WORKSPACE_ROOT/archive/curl-ai-bridge-migration-backups/<parent_operation_id>.
4. If both SWARM_MIGRATION_MANIFEST_ROOT and
   SWARM_MIGRATION_WITNESS_ROOT were explicitly supplied, use that pair
   instead; supplying only one is rejected.
5. Call the existing resolveVerifiedCanonicalContext implementation. It
   verifies the V1 parent authority, V2 marker/witness, migration manifest,
   reconciliation receipt and parent digest chain.
6. Confirm the returned generation, operation ID and manifest digest match the
   V2 marker before exporting the five state-contract variables.

The marker is a locator, not proof of authority. A missing, malformed,
stale, unverifiable or mismatched evidence chain fails closed with exit 78.
There is no automatic legacy/Gen-1 fallback and no marker-only authorization.

## Linked worktrees

swarm-cli.sh resolves the workspace root through the shared Git common
directory when SWARM_WORKSPACE_ROOT is not explicitly set. This keeps
migration archive discovery anchored to the primary MPW checkout when the CLI
is invoked from a linked worktree. The systemd drift checker uses the same
workspace-root rule.

## Safety properties

- Read-only: no state marker, manifest, witness, receipt or service-unit writes.
- No systemd unit modification or service restart.
- No provider/LLM call; swarm pack remains a local context-packing command.
- Explicit state-root and explicit mode behavior remain fail-closed.

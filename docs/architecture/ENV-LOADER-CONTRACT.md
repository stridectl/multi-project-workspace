# Workspace `.env` loader contract

The canonical variable names and declared legacy aliases live in
[`scripts/env-name-aliases.v4.json`](../../scripts/env-name-aliases.v4.json)
(the active default; v1–v3 remain loadable by pin). Update
that file when a name is renamed; loaders must not invent local aliases.
The same file declares loader profiles: root directory, default filename,
selector variable, key group, and source precedence. This is where path and
precedence disagreements are reconciled.

## Shared behavior

- Node entrypoints use `scripts/env.mjs`: one dotenv parser, process environment
  wins, file values fill missing names, and declared aliases normalize to their
  canonical spelling.
- The toolchain config loader uses the same parser, then applies its strict
  non-secret allowlist and precedence: process environment, `.env.local`,
  `.env`, discovery. It reports conflicting variable names and winning sources
  without returning values.
- Loader reports distinguish source-precedence collisions, repeated assignments
  in one file, case-only key collisions, and declared alias conflicts. They
  report names and source labels only.
- Cloudflare Python helpers use `entry/AI/cloudflare-ai/env_loader.py`; their
  canonical variable list comes from the same JSON contract and process values
  override the adjacent `.env` file.
- Swarm state variables (`SWARM_STATE_DIR`, `SWARM_STATE_LAYOUT`,
  `SWARM_MIGRATION_*`, `DISPATCH_STATE_DIR`) resolve through
  `resolveSwarmStateEnv()` in `scripts/env.mjs`. Entrypoints must not read
  those variables directly: the legacy `SWARM_STATE_ROOT` alias is declared in
  the JSON contract, the canonical-migration context requirement is reported
  once (diagnostics only, no values), and layout/generation validation lives
  in the shared resolver. State-path derivation stays in
  `scripts/swarm-state-paths.mjs`; migration-authority verification stays in
  `scripts/swarm-state-dual-resolver.mjs`; both consume the shared resolver.
- Python service startup and Bash loaders retain their runtime-native parsers.
  Keep their process-over-file precedence and make any new aliases reference the
  shared contract rather than adding another local rename table.
- The bridge's Node and Bash entrypoints resolve default and relative
  `BRIDGE_ENV_FILE` paths from the repository root. Absolute selectors remain
  absolute. The Node entrypoint falls back to Node's built-in loader when the
  workspace sibling is absent.

## Resolving a collision

Add the canonical spelling and old spelling(s) under `aliases` in the JSON
contract. The canonical spelling wins if both are present. Loader diagnostics
list the conflicting names and winning source, never the values. Contract
validation rejects a legacy spelling claimed by multiple canonical names,
invalid key names, and duplicate precedence sources. Add or update the shared
loader tests when changing precedence, paths, or aliases.

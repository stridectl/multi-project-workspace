# Workspace `.env` loader contract

The canonical variable names and declared legacy aliases live in
[`scripts/env-name-aliases.json`](../../scripts/env-name-aliases.json). Update
that file when a name is renamed; loaders must not invent local aliases.

## Shared behavior

- Node entrypoints use `scripts/env.mjs`: one dotenv parser, process environment
  wins, file values fill missing names, and declared aliases normalize to their
  canonical spelling.
- The toolchain config loader uses the same parser, then applies its strict
  non-secret allowlist and precedence: process environment, `.env.local`,
  `.env`, discovery. It reports conflicting variable names and winning sources
  without returning values.
- Cloudflare Python helpers use `entry/AI/cloudflare-ai/env_loader.py`; their
  canonical variable list comes from the same JSON contract and process values
  override the adjacent `.env` file.
- Python service startup and Bash loaders retain their runtime-native parsers.
  Keep their process-over-file precedence and make any new aliases reference the
  shared contract rather than adding another local rename table.

## Resolving a collision

Add the canonical spelling and old spelling(s) under `aliases` in the JSON
contract. The canonical spelling wins if both are present. Loader diagnostics
list the conflicting names and winning source, never the values. Add or update
the shared loader tests when changing precedence or aliases.

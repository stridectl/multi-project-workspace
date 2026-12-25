# State Context CLI Contract

Status: v1 draft with normative amendment N1-N7, 2026-12-17. No
implementation is authorized by this document.

Scope: the `swarm state-context` interface consumed by agents, co-cli,
curl-ai-bridge, entry shell scripts, and any future Python consumer.

The authoritative implementation is `multi-project-workspace/scripts/swarm-state-context.mjs`.
External consumers invoke it through the `swarm` CLI and never import MPW's
Python module.

## 1. Schema version

Contract identity: `state-context/v1`.

Required JSON field: `schemaVersion`, integer, value `1`.

Implementation gap: the current resolver does not emit `schemaVersion` in JSON
output. It must be added in a separately authorized change before external
consumers adopt this contract. The shell interface already carries
`SWARM_CTX_SCHEMA='1'`.

The contract version is independent of any Git revision or repository version.

## 2. CLI invocation

```
swarm state-context [OPTIONS]

  --json                 JSON envelope (default)
  --shell                Allowlisted scalar assignments only
  --print FIELD          One field or path key, raw, single line
  --null                 NUL-delimited KEY=value records
  --operation OP         diagnostic | read-state | read-sensitive | mutate
  --verify MODE          none | identify | authorize
  --allow-legacy         Permit an explicitly identified generation-1 read
  --state-root PATH      Explicit root override
  --state-layout NAME    canonical | legacy
  --migration-generation N  1 | 2
```

Defaults: `--json`, `--operation diagnostic`, `--verify identify`.

Output rules:

- Success writes to stdout and exits 0.
- A thrown resolver, validation, or argument error writes nothing to stdout,
  writes a stable error code to stderr, and exits 78.
- A policy-blocked non-diagnostic result exits 78 with `canProceed: false`.
  `--json`, `--print`, and `--null` still print the resolved context, while
  `--shell` prints nothing and reports `state_context_not_authorized`.
  Consumers must treat every exit 78 as unusable for authorization.
- `--shell` emits only the fixed `SWARM_CTX_*` scalar allowlist, each value
  single-quoted, with no paths and no free text.
- `--print` rejects NUL, CR, and LF in the value.
- `--null` emits `key=value` records terminated by NUL.

Required consumer pattern for shell:

```sh
ctx=
ctx=$(swarm state-context --shell) || exit 1
[ -n "$ctx" ] || exit 1
eval "$ctx"
```

## 3. JSON envelope

### 3.1 Required top-level fields

| Field | Type | Null | Allowed values |
| :--- | :--- | :--- | :--- |
| schemaVersion | integer | no | 1 |
| operation | string | no | diagnostic, read-state, read-sensitive, mutate |
| root | string | no | Absolute normalized path |
| layout | string | yes | canonical, legacy |
| generation | integer | yes | 1, 2 |
| source | string | no | cli, unit-env, unit-env-alias, env, env-alias, default, detected-marker, ambiguous |
| aliasUsed | boolean | no | true, false |
| provenance | object | no | See 3.2 |
| diagnostics | array | no | See 3.3 |
| authority | object | no | See 3.4 |
| paths | object | no | See 3.5 |
| legacy | object | no | See 3.6 |
| canProceed | boolean | no | true, false |
| requiredAction | string | yes | `^[a-z0-9-]+$` |

Consumers must ignore unknown top-level fields within v1.

### 3.2 provenance

| Field | Type | Null |
| :--- | :--- | :--- |
| systemd | boolean | no |
| invocationId | string | yes |

### 3.3 diagnostics

Each entry:

| Field | Type | Null | Allowed values |
| :--- | :--- | :--- | :--- |
| code | string | no | `^[a-z0-9_]+$` |
| severity | string | no | info, warning, error |
| detail | string | yes | Bounded free text |

Unknown diagnostic codes are warnings and must never upgrade authority.

### 3.4 authority

| Field | Type | Null | Allowed values |
| :--- | :--- | :--- | :--- |
| state | string | no | none, candidate, identified, verified |
| generation | integer | yes | 1, 2 |
| operationId | string | yes | UUID when present |
| manifestDigest | string | yes | 64 lowercase hex when present |

An absent or unparseable authority object is `none`. Consumers must never infer
`verified` from a marker's presence alone.

### 3.5 paths

All values are strings except the last three.

Required core keys:

```
root activeRoot ledgerRoot intakeRoot queueDir casesDir queueActiveDir
sessionsDir sessionsRegistryPath identityDir stopSwitchPath
orchestratorLockPath layout pathClassifications unresolvedPathKeys
```

`pathClassifications` is an object of enum strings. `unresolvedPathKeys` is an
array of strings. The remaining 30 path keys currently emitted are optional and
additive, including `relayDir`, `registriesDir`, `discoveriesDir`, `jobsDir`,
`workItemsDir`, `todosDir`, `wishlistDir`, `artifactsDir`, `overnightDir`,
`quotaLedgerDir`, `handoffsDir`, `notificationsDir`, `authorityStatePath`,
`supervisorSessionsPath`, `reportsDir`, `lessonsDir`, `repoCheckpointsDir`,
`backupsDir`, `sqliteBackupsDir`, `quarantineDir`, `ringStatePath`,
`orchestratorLockDir`, `checkpointLedgerPath`, `lifecycleTransitionsPath`,
`poolCallsPath`, `rotationPath`, `translationRegistryPath`,
`translationUsagePath`, `workflowsDir`, and `workspaceIndexPath`.

Every path value must be absolute, contain no NUL, CR, or LF, and contain no
`..` segment after normalization. See N5 for the normative rule, including
`--print` values used as paths.

### 3.6 legacy

| Field | Type | Null | Constraint |
| :--- | :--- | :--- | :--- |
| present | boolean | no | - |
| queueRecords | integer | no | >= 0 |

## 4. Exit codes

| Code | Meaning |
| :--- | :--- |
| 0 | Success |
| 78 | Resolver, validation, argument, or authorization failure (EX_CONFIG) |
| other non-zero | Unexpected failure, treat as fail-closed |

Current behavior uses 78 for both usage and policy failures. Consumers must read
the stderr code rather than relying on the exit code alone. The shell helper
returns 1 when it rejects output, and the Python wrapper raises
`StateContextError`. Both are fail-closed and are not exit-code 78. A future version may
split usage errors to 2, which requires a contract change.

## 5. Standard error codes

The first stderr line is a stable code. Principal codes:

```
state_context_argument_unknown
state_context_argument_missing
state_operation_invalid
state_verify_mode_invalid
state_root_invalid
state_root_not_absolute
state_root_unavailable
state_layout_invalid
state_generation_invalid
state_path_rejected
state_path_component_invalid
state_marker_invalid
state_marker_not_regular
state_witness_root_missing
canonical_migration_context_missing
invalid_v1_marker
invalid_v2_marker
v1_parent_authority_required
v2_parent_authority_mismatch
state_context_not_authorized
state_shell_value_rejected
state_print_field_required
state_print_field_unknown
state_output_mode_invalid
state_output_value_invalid
state_null_key_invalid
```

Authorization diagnostics carried in `diagnostics` include:

```
state_layout_required_under_systemd
state_layout_ambiguous
state_layout_generation_mismatch
state_alias_conflict
state_shadow_present
state_authority_missing
state_authority_ambiguous
state_marker_witness_mismatch
state_v1_cannot_authorize_generation2
```

## 6. Fail-closed validation rules

A consumer must discard the entire payload and stop when any of these hold:

1. Non-zero exit.
2. Empty stdout.
3. Invalid JSON.
4. Missing `schemaVersion` or a major version other than 1.
5. Missing required field, wrong type, or disallowed null.
6. Unknown value in `layout`, `authority.state`, or `source`.
7. `generation` outside 1 and 2.
8. Non-absolute root or path, or a path containing NUL, CR, LF, or `..`.
9. `canProceed` is not boolean.
10. Any diagnostic with severity `error` when the operation is not diagnostic.
11. Authority claimed as `verified` without an operation ID and manifest digest.

Consumers must never retry with an inferred alternate layout after a failure.
They must report the code and `requiredAction`.

Rules N1-N7 in section 10 are normative and apply in addition to the rules
above.

## 7. Authorization boundaries

| Operation | Minimum authority | Generation | Notes |
| :--- | :--- | :--- | :--- |
| diagnostic | Any | Any | Report only, never act |
| read-state | Identified layout | Any | Legacy requires `--allow-legacy` |
| read-sensitive | verified | 2 | Must pass `--verify authorize` |
| mutate | verified | 2 | Must pass `--verify authorize` plus a separate write protocol |

Consumers must not cache verified authority past an evidence change. A cached
result is valid only while the marker, witness, manifest, and receipt identities
are unchanged, with a bounded TTL for reads.

## 8. Compatibility and versioning

- Within v1, additive fields and new diagnostic codes are allowed.
- Consumers ignore unknown fields and treat unknown diagnostic codes as warnings.
- Removing or renaming a field, changing a type, or adding a value to
  `layout`, `source`, `operation`, or `authority.state` requires v2.
- `schemaVersion` in the JSON envelope is authoritative. If
  `swarm --version` reports a state-context contract, it must match.
- Git revisions are never used for compatibility decisions.
- Deprecated behavior is announced for one release cycle and then removed in
the next major version.
- Any semantic change to an existing field requires a new major version (N3).
  `requiredAction` is opaque and unknown values fail closed for operational
  use (N4).

## 9. Preconditions for S-3

1. Authorize the small resolver change that emits `schemaVersion: 1`.
2. Freeze a conformance fixture set for external validators.
3. Decide whether unknown enum values fail closed or are tolerated. This
   contract requires fail-closed for authorization-bearing fields.
4. Keep `swarm_state_context.py` internal to MPW.

No external consumer may adopt the interface before item 1 lands.

## 10. Normative amendment N1-N7

These requirements are normative. Where an earlier section is less strict, this
section prevails.

### N1. Optional diagnostic detail

`diagnostics[].detail` is optional. Producers may omit it when no detail
exists. Consumers must accept an absent field or a string, and must reject any
other type. Detail text must not be used for authorization.

### N2. Authorization input allowlist

Authorization decisions must use only:

```text
schemaVersion
operation
layout
generation
authority.state
canProceed
```

Consumers must ignore every other field for authorization, including additive
fields, diagnostic text, `requiredAction`, `source`, and `provenance`. No
unknown field may grant, widen, or bypass authorization.

### N3. Semantic compatibility

Any semantic change to an existing field requires a new major schema version.
This includes changed meaning, nullability, units, or relationships between
fields. Additive fields, new diagnostic codes, and informational path keys may
remain in v1 only when existing fields keep their exact meaning.

### N4. Opaque requiredAction

`requiredAction` is an opaque identifier. Consumers must not infer
authorization from it. For operational commands, an unknown value fails
closed. Diagnostic commands may report it verbatim.

### N5. Path constraints

Every value in `paths` must be a string, absolute after normalization, free of
`..` segments, and free of NUL, CR, and LF. The same constraints apply to any
`--print` result the consumer treats as a path. Consumers must classify the
requested field as a path before use.

### N6. Validator authority

This contract is the authority for external validators. The MPW-internal
Python wrapper is a convenience implementation and must not be treated as a
normative substitute. External consumers must implement independent validation
against this contract.

### N7. Internal wrapper disclosure

`apps/python/src/swarm_state_context.py` is MPW-internal. Its current
validation is weaker than this contract on `source`, `authority.state`,
`requiredAction`, `provenance`, and path constraints. It must either reach
parity or carry an explicit internal-only marker. External consumers must not
import it.

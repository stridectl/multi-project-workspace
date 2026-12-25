# Resolver Change Specification: `schemaVersion: 1`

Status: amended planning artifact, 2026-12-17. Implementation is not
authorized.

Related contract: `state-context-cli-contract.md`, sections 1, 2 and 10
(N1-N7).

## 1. Objective

Make the JSON envelope self-identifying by adding `schemaVersion: 1`, without
changing authority, path selection, authorization, or exit-code behavior.

## 2. Exact source scope

Exactly two edits in `scripts/swarm-state-context.mjs` are in scope.

### Edit 1, context construction

```js
const context = {
  schemaVersion: 1,
  operation,
  root,
  // existing 13 fields unchanged
}
```

### Edit 2, `flattenContext`

The function is an explicit allowlist, so the new field is added deliberately:

```js
const values = {
  schemaVersion: String(context.schemaVersion),
  root: context.root,
  // existing entries unchanged
}
```

No other source change is authorized. Resolver selection, marker and
witness verification, manifest and receipt verification, authorization, and
the Python wrapper remain untouched.

## 3. Output and blocked-result semantics

### 3.1 Successful result, exit 0

| Interface | Stdout |
| :--- | :--- |
| `--json` | 14-field envelope including `schemaVersion: 1` |
| `--shell` | The existing allowlisted scalars, `SWARM_CTX_SCHEMA='1'` unchanged |
| `--print schemaVersion` | `1` |
| `--print <other>` | Unchanged |
| `--null` | Allowlisted records including `schemaVersion=1` |

### 3.2 Thrown resolver, validation, or argument error, exit 78

| Interface | Stdout | Stderr |
| :--- | :--- | :--- |
| All modes | Empty | Stable error code |

### 3.3 Policy-blocked non-diagnostic result, exit 78

A blocked result is not a thrown error. `canProceed` is false.

| Interface | Stdout |
| :--- | :--- |
| `--json` | Full context with `canProceed: false` |
| `--print` | The requested value |
| `--null` | The allowlisted records |
| `--shell` | Empty, `state_context_not_authorized` on stderr |

Consumers must treat any exit 78 as unusable for authorization, whether or not
stdout carries a context.

## 4. Explicit non-goals

- No change to marker, witness, manifest, or receipt verification.
- No change to layout or generation selection.
- No change to `canProceed` computation or authorization policy.
- No change to exit codes.
- No change to the shell allowlist.
- No parity work on the MPW-internal Python wrapper (N7).
- No external consumer adoption (S-3).

## 5. Regression coverage

Update `tests/workspace-federation/swarm-state-context.test.mjs`:

1. JSON output has `schemaVersion === 1`.
2. JSON output has exactly the 14 expected top-level keys.
3. `--print schemaVersion` returns `1` with exit 0.
4. `--null` includes `schemaVersion=1`.
5. `--shell` still emits `SWARM_CTX_SCHEMA='1'` and no additional names.
6. A thrown resolver error emits empty stdout and exit 78.
7. A blocked `read-state` emits output with `canProceed: false` and exit 78
   for `--json`, `--print`, and `--null`.
8. A blocked `read-state` in `--shell` mode emits empty stdout and exit 78.
9. The independent validator accepts a valid payload.
10. The independent validator rejects a payload missing `schemaVersion`.
11. The independent validator rejects invalid enums, wrong types, unsafe paths,
    and an invalid `requiredAction`.
12. `authorizationInputs` rejects malformed payloads instead of projecting a
    partial object.
13. `authorizationInputs` returns exactly the six N2 inputs and excludes a
    malicious `authorityOverride` field.
14. The validator source imports neither the resolver nor the Python wrapper.
15. All existing conformance cases pass with only the additive field changed.

The golden fixture `tests/fixtures/swarm-state-context/golden.json` is updated
for the added field.

### 5.1 Independent validator

A JavaScript validator is added under the conformance tests, for example
`tests/helpers/state-context-contract-validator.mjs`, exporting:

```js
validateStateContextEnvelope(payload) -> { ok: boolean, errors: string[] }
```

It validates independently of `apps/python/src/swarm_state_context.py` and
does not import the resolver:

- `schemaVersion` is exactly 1.
- Required top-level fields are present with the contract's types.
- `layout`, `generation`, `source`, and `authority.state` are in their enums or
  allowed nulls.
- `canProceed` is boolean and `requiredAction` is null or matches
  `^[a-z0-9-]+$`.
- Every string-valued `paths` entry is absolute with no `..`, NUL, CR, or LF.
- `paths.layout` is `canonical` or `legacy`.
- `paths.pathClassifications` is an object whose values are one of
  `canonical_gen2`, `shared_root`, `legacy_only`, or `unresolved`. Unknown
  classifications fail closed.
- `paths.unresolvedPathKeys` is an array of unique strings. Each item must
  exist in `paths`, and its classification must be `unresolved`. Conversely,
  every `paths` key classified `unresolved` must appear in the array. The
  array is empty when no key is unresolved.
- Authorization uses only the N2 allowlist fields.

The validator is used by tests 9-11.

### 5.2 Authorization input projection

`authorizationInputs(payload)` validates before projecting. It returns a
frozen six-field object or throws `StateContextContractError`. It never
returns `undefined`, a partial object, or an object containing an unapproved
field.

```js
const AUTHORITY_STATES = new Set([
  "none",
  "candidate",
  "identified",
  "verified"
]);

export function authorizationInputs(payload) {
  const { ok, errors } = validateStateContextEnvelope(payload)
  if (!ok) {
    throw new StateContextContractError('state_context_contract_invalid', errors)
  }
  if (!AUTHORITY_STATES.has(payload.authority?.state)) {
    throw new StateContextContractError('state_context_authority_invalid')
  }
  return Object.freeze({
    schemaVersion: payload.schemaVersion,
    operation: payload.operation,
    layout: payload.layout,
    generation: payload.generation,
    authority: Object.freeze({ state: payload.authority.state }),
    canProceed: payload.canProceed
  })
}
```

Tests:

- Missing `authority` throws.
- `authority.state` of the wrong type throws.
- `canProceed` of the wrong type throws.
- A payload with `authorityOverride: "verified"` still projects exactly six
  fields, and the override is absent.

## 6. Acceptance criteria

- `node --test tests/workspace-federation/swarm-state-context.test.mjs` passes.
- `node --test tests/workspace-federation/swarm-state-dual-resolver.test.mjs`
  passes.
- `node --test tests/state-context-wrappers.test.mjs` passes.
- `npm run test:workspace-federation` passes.
- No behavioral diff beyond `schemaVersion` in JSON, `--null`, and
  `--print schemaVersion`.
- Error and blocked-result tests match section 3.

## 7. Risk and rollback

Risk is low. The change is additive. Rollback removes the two source edits and
restores the golden fixture.

Compatibility note: external consumers must reject a payload without
`schemaVersion`, so the field must land before S-3 adoption.

## 8. Authorization

```text
Specification:        AMENDED, FINAL CORRECTIONS APPLIED, READY FOR REVIEW
Implementation:       NOT AUTHORIZED
Conformance tests:    NOT STARTED
Independent validator: NOT IMPLEMENTED
S-3 adoption:         GATED
```

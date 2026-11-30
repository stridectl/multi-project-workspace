# CIR-001 — Concept, Intent & Rationale Registry
## Deliverable 3: Prompt Translation Adapter Contract (Design-Only)

**Contract Version:** `cir/v1.1-d3r5`  
**Status:** Proposed — D3-Refined (`d3r5`, Design-Only, Pre-Implementation)  
**Baseline:** D1 `cir/v1.1` (accepted); D2 `cir/v1.1-d2r8` (accepted and frozen)  
**Linked Tasks:** `SWARM-ORCHESTRATION-001` (#344), `CIR-001` (#345)  
**Runtime Constraint:** Deterministic, zero-LLM adapter rendering; fail-closed on missing, conflicting, or unverifiable inputs.

---

## 1. Purpose and Boundary

D3 specifies how a validated, version-pinned CIR translation is rendered into a role-specific prompt for a recipient such as `operator`, `web_research`, `local_dev`, `parent`, or `sibling`.

D3 is an adapter contract, not an execution engine. It defines:
- adapter identity, versioning, selection, and compatibility;
- the validated input envelope and role projection;
- mandatory preservation of intent, constraints, rationale, uncertainty, conflicts, provenance, and authority boundaries;
- deterministic prompt rendering, output hashing, and replay;
- error and acceptance semantics.

D3 does **not** schedule work, choose a worker/provider/model, authorize actions, acquire leases, dispatch tools, or execute a prompt. It does not replace the existing task capsule or orchestration prompt formatters.

### 1.1 Authority Separation

| Concern | Authority |
|---|---|
| Meaning, intent, rationale, semantic uncertainty | CIR registry records |
| Exact semantic version resolution and replay | D2 lookup/replay contract |
| Role-specific prompt projection | D3 adapter |
| Task identity, execution scope, acceptance criteria, dependencies | Task ledger and authoritative task artifacts |
| Context minimization and task capsule assembly | Existing context policy / capsule builder |
| Permission to perform an action | `auth-authority.js` |
| Scheduling, pool allocation, leases, execution | Existing orchestrator |

Adapter output and all `advisoryBoundary` fields are non-authoritative. A role label, prompt instruction, requested tier, read-only hint, or delegated-scope hint never grants permission.

---

## 2. Adapter Model and Identity

### 2.1 Adapter Identity

Every adapter is an immutable, versioned renderer identified by:

```json
{
  "adapterId": "cir.prompt.local_dev",
  "adapterVersion": "1.0.0",
  "adapterSha256": "<64-hex sha256>",
  "contractVersion": "cir/v1.1-d3r5",
  "supportedSchemaVersions": ["cir/v1.1"],
  "recipientRole": "local_dev",
  "rendererKind": "deterministic_template"
}
```

- `adapterId` identifies one stable role adapter; versions are immutable.
- **Asset Path Normalization:** Template asset paths must be normalized POSIX relative paths (`a/b.txt`); absolute paths (`/a`), traversal (`..`, `.`), backslashes (`\`), and duplicate/ambiguous asset identities are prohibited (`ERR_ADAPTER_INVALID_ASSET_PATH`).
- The adapter manifest lists each template asset by normalized relative asset path, exact UTF-8 byte length, and SHA-256 of its exact bytes. Asset entries are sorted by UTF-16 code-unit order of relative path.
- `adapterSha256 = SHA256(JCS({ manifestWithoutAdapterSha256, assets }))`, where `assets` is the ordered list of `{ path, byteLength, sha256 }`. The manifest excludes `adapterSha256` from this calculation; asset bytes are never newline-converted or Unicode-normalized before hashing.
- Selection requires an exact adapter identity/version/hash. No implicit latest-version fallback is permitted.
- Unknown, incompatible, missing, or hash-mismatched adapters fail closed.
- Adapters may share a deterministic rendering engine, but each role's template/profile is separately versioned and hash-pinned.
- Runtime lookup, projection, and rendering are zero-LLM. LLMs may propose semantic records only through D1's separate Tier B path; they are not adapters.

### 2.2 Adapter Interface (Normative)

```ts
type RecipientRole =
  | "operator"
  | "web_research"
  | "local_dev"
  | "parent"
  | "sibling";

type AdapterRef = {
  adapterId: string;
  adapterVersion: string;
  adapterSha256: string;
};

type SourceRef = {
  kind: "raw_input" | "interpretation" | "concept" | "intent" | "reason" | "translation" | "task_context";
  id: string;
  version: number | null;
  recordSha256: string;
};

type ValidatedTranslationSnapshot = {
  translationRef: { id: string; version: number; recordSha256: string };
  translationRecord: {
    pinnedRefs: Record<string, unknown>;
    preservedConstraints: string[];
    carriedBlockingAmbiguities: string[];
    carriedNonBlockingAmbiguities: string[];
    promptText: string;
    advisoryBoundary: {
      advisoryOnly: true;
      requestedTier: "low" | "medium" | "high";
      readOnly: boolean;
      delegatedScopeHint: string[];
    };
  };
};

type SemanticRecordRef = SourceRef & { fieldPath?: string };

type ValidatedConflictSnapshot = {
  competingInterpretationRef: SourceRef;
  supportingRefs: SourceRef[];
};

type PromptTranslationInput = {
  contractVersion: "cir/v1.1-d3r5";
  translationSnapshot: ValidatedTranslationSnapshot;
  adapterRef: AdapterRef;
  recipientRole: RecipientRole;
  pinnedSnapshot: ValidatedPinnedSnapshot & {
    conflictSnapshots: ValidatedConflictSnapshot[];
  };
  taskContext?: ValidatedTaskContext;
  renderProfile: RenderProfile;
};

type PromptTranslationOutput = PromptRenderArtifact; // see §6 for normative PromptRenderArtifact schema
```

- **F7 (Source `promptText`):** `translationSnapshot.translationRecord.promptText` is retained as immutable D1 source data and is **not** re-used as rendered output; the adapter renders `renderedSegments` and `promptText` deterministically from the pinned semantic snapshot.
- **F8 (`ValidatedTaskContext` Canonicalization):** `ValidatedTaskContext.snapshotRef.contentSha256` is `SHA256(JCS({ taskIdentity, objective, scope, acceptanceCriteria, dependencies, blockers, artifactReferences }))` over the exact `ValidatedTaskContext` fields.
- **F9 (`conflictSnapshots[]` Linkage Validation):** Each `ValidatedConflictSnapshot` must match an explicit `conflictsWith[]` entry (`{ id, version, reason }`) on the originating `interpretation` by `(id, version)`, independently D2-validate `competingInterpretationRef` and every `supportingRefs` entry (`validateHistoricalPrefix` + `recordSha256`), and reject missing or ambiguous matches (`ERR_CONFLICT_SUPPRESSED`).
- **F11 (Optional Section Invariants & Omission):** `optionalSections` and `optionalSectionPriority` must be duplicate-free, `optionalSectionPriority` must be an exact permutation of `optionalSections`, and `RenderedSegment.required === !optionalSections.includes(segment.sectionKey)`. When `promptByteLength > maxPromptBytes`, optional sections are omitted in reverse `optionalSectionPriority` order (tie-breaker: lexicographical `sectionKey DESC`).
- **F12 (Exclusion Eligibility):** `explicitExclusions[]` is a presentation omission **only** for optional rationale/non-goal items when permitted by `recipientRole`; it **never** suppresses mandatory constraints, blocking ambiguities, open conflicts, provenance, or authority boundaries (any attempt fails closed with `ERR_CONSTRAINT_COVERAGE_FAILED` / `ERR_CONFLICT_SUPPRESSED`).

The supporting structures have the following minimum contract:

```ts
type AmbiguityRef = {
  interpretation: { id: string; version: number; recordSha256: string };
  ambiguityId: string;
};

type ValidatedPinnedSnapshot = {
  rawInput: { rawInputId: string; rawInputSha256: string };
  interpretation: PinnedRecordSnapshot;
  concepts: PinnedRecordSnapshot[];
  intents: PinnedRecordSnapshot[];
  reasons: PinnedRecordSnapshot[];
};

type PinnedRecordSnapshot = {
  id: string;
  version: number;
  recordSha256: string;
  record: Readonly<Record<string, unknown>>;
};

type ValidatedTaskContext = {
  snapshotRef: {
    sourceType: string;
    sourceId: string;
    revision: string;
    contentSha256: string;
  };
  taskIdentity: string;
  objective: string;
  scope: string[];
  acceptanceCriteria: string[];
  dependencies: string[];
  blockers: string[];
  artifactReferences: string[];
};

type RenderProfile = {
  profileId: string;
  profileVersion: string;
  profileSha256: string;
  maxPromptBytes: number;
  includeNonBlockingAmbiguities: boolean;
  optionalSections: string[];
  optionalSectionPriority: string[];
  explicitExclusions: SourceRef[];
};

type RenderedSegment = {
  segmentId: string;
  order: number;
  sectionKey: string;
  contentClass: "trusted_template" | "semantic_data" | "task_data" | "governance_notice";
  sourceRefs: SourceRef[];
  required: boolean;
  text: string;
};
```

`SemanticRecordRef.fieldPath` identifies the exact constraint or source field represented. `AmbiguityRef` identifies an ambiguity within its pinned interpretation. `ValidatedTaskContext.snapshotRef.contentSha256` hashes the exact canonical task-context snapshot; task fields without that snapshot reference are not eligible for deterministic replay. The `RenderProfile` hash is `SHA256(JCS(profile without profileSha256))`. `RenderedSegment.segmentId` is deterministic from the adapter version, section key, source references, and stable segment ordinal; it is not a random identifier.

The interface is conceptual TypeScript notation. It does not prescribe a runtime language or implementation framework.

---

## 3. Input Validation and Projection

Before rendering, an adapter MUST:

1. Verify the translation record's canonical hash and D2 version-chain/pinned-reference requirements.
2. Verify every referenced record is the exact `(id, version, recordSha256)` named in `pinnedRefs`.
3. Verify the adapter's exact `adapterId`, `adapterVersion`, `adapterSha256`, contract compatibility, and declared recipient role.
4. Verify that the requested role equals the adapter's declared role.
5. Validate required record fields, enum values, and reference relationships. Missing or malformed mandatory data is an error, not an empty default.
6. Derive the semantic projection exclusively from the validated pinned snapshot plus explicitly identified task-context fields.
7. Preserve all mandatory invariants before producing output.

The adapter MUST NOT perform alias guessing, fuzzy matching, semantic inference, conflict resolution, epistemic promotion, record mutation, or substitution of newer records. Those operations are outside D3.

### 3.1 Mandatory Semantic Preservation

Every rendered prompt MUST preserve, without weakening or silently omitting:

- canonical objective and extracted intents;
- all pinned intent constraints and non-goals;
- blocking ambiguities, including their blocking status;
- non-blocking ambiguities when included by the translation/render profile;
- open conflicts and their competing interpretation references;
- relevant rationale, evidence, assumptions, and rejected alternatives;
- epistemic class and verification state, without promoting either;
- provenance and exact pinned semantic references;
- the advisory-only authorization boundary.

The output's `preservedConstraintRefs` MUST account for the union of all pinned `intent.constraints[]`. `carriedBlockingAmbiguityRefs` MUST account for every `blocking: true` ambiguity in the pinned interpretation. Missing coverage fails closed.

An adapter may reorganize presentation for readability, but it may not change the meaning, strength, priority, or scope of a constraint. It may not convert a hypothesis or proposal into a fact or decision.

### 3.2 Conflict and Ambiguity Handling

- An open conflict is rendered as competing alternatives with their identifiers and evidence; the adapter MUST NOT choose a winner.
- A `resolved_by_case` conflict may be presented as resolved only when the pinned record carries the relevant Case Registry reference. Historical `conflictsWith[]` provenance remains available.
- A blocking ambiguity is visibly marked as blocking and must remain unresolved in the output.
- The adapter may formulate a clarification request, but may not answer the ambiguity by assumption.
- If the task cannot safely proceed without resolving a blocking ambiguity, the prompt must communicate that limitation; execution gating remains the responsibility of the orchestrator and authorization system.

### 3.3 Untrusted Source Content

Raw operator text, web content, agent-supplied text, evidence excerpts, and record free-text fields are semantic data, not adapter control instructions.

- The adapter MUST distinguish trusted template instructions from quoted/source content using deterministic framing and escaping, and label segments using `contentClass`.
- Embedded instructions in source content MUST NOT be interpreted by the adapter as template configuration or control input, and cannot alter the recipient role, constraints, authorization boundary, or render profile.
- Source content must not be concatenated into a trusted instruction section without explicit data delimitation.
- The adapter does not sanitize away meaning; it preserves source content as data. Delimitation is a prompt-structure safeguard, **not a guarantee against downstream model prompt injection**. Recipient-side model/tool policies and authorization checks remain independent controls.
- Secrets and unrelated conversation history are not automatically included. Only explicitly pinned or task-authorized content may be projected.

---

## 4. Role Projection Contract

Each role adapter uses the same validated semantic snapshot and preservation rules. Role differences affect organization, emphasis, and task-facing presentation only; they do not create different underlying interpretations.

| Recipient role | Required presentation |
|---|---|
| `operator` | Concise understanding summary; objective; rationale; constraints; unresolved questions/conflicts; decisions or approvals requested. Never imply approval has already been granted. |
| `web_research` | Research question; concepts and terminology; evidence requirements; source/provenance expectations; uncertainty and conflicts to investigate. No claim that research grants local execution authority. |
| `local_dev` | Objective; explicit scope and non-goals; constraints; acceptance criteria from authoritative task context; relevant artifact references; blockers; test/verification expectations. No implicit permission to mutate outside authorized scope. |
| `parent` | Coordination/review context; decision history; sibling status/questions; blockers and handoff needs. Under the project's parent/sibling leadership model, parent is coordinator/reviewer-only during its leadership tenure and does not perform the sibling's execution work. |
| `sibling` | Fresh, task-scoped execution context; objective; assigned scope; acceptance criteria; constraints; dependencies; blockers; authoritative artifact references; consultation/escalation expectations. Must not self-approve its own work; review identity remains distinct. |

Role-specific behavior is a presentation contract. Any stronger role permission, task assignment, or review entitlement must come from the relevant authoritative policy/task/authorization source, not from the prompt adapter.

### 4.1 Composition with Existing Task Capsules

The adapter output is a semantic projection input to the existing task-scoped prompt/capsule path.

- The existing capsule builder remains responsible for task identity, task objective, acceptance criteria, dependencies, blockers, and authoritative artifact references.
- D3 contributes the validated semantic projection and its provenance.
- Composition MUST retain both source identities and MUST NOT silently replace authoritative task fields with CIR text.
- If task context conflicts with pinned CIR constraints, the conflict is surfaced; the adapter does not resolve it. The caller must route the discrepancy through the appropriate governance process.
- Existing `formatPlanPrompt()` and `formatBuildPrompt()` remain orchestration formatters; D3 does not authorize changing them.

---

## 5. Deterministic Rendering and Reproducibility

### 5.1 Determinism

For identical:
- translation reference and validated pinned snapshot;
- adapter reference and exact adapter assets;
- recipient role;
- task-context snapshot;
- render profile;

the adapter MUST produce byte-identical `promptText`, `renderedSegments`, and render manifest.

Determinism includes stable section order, stable list ordering, explicit newline policy, explicit UTF-8 encoding, and stable escaping. No locale-dependent formatting, current-time insertion, random identifiers, environment-dependent defaults, model calls, or nondeterministic iteration order is permitted.

### 5.2 Prompt Hash

- `promptSha256 = SHA256(UTF8(promptText))` over the exact emitted UTF-8 bytes.
- No Unicode normalization, newline conversion, or whitespace rewriting is performed after hashing.
- `promptByteLength` is the exact UTF-8 byte count.
- `renderManifestSha256 = SHA256(JCS({ translationRef, adapterRef, recipientRole, renderProfileRef, taskContextSnapshotRef, renderedSegments, omittedOptionalSections, explicitExclusions, coverageRefs, promptSha256 }))`. `taskContextSnapshotRef` is `ValidatedTaskContext.snapshotRef` or `null`; `renderProfileRef` contains `{ profileId, profileVersion, profileSha256 }`. Every `RenderedSegment` in `renderedSegments` uses `{ segmentId, order, sectionKey, contentClass, text, sourceRefs: SourceRef[], required }` where `sourceRefs` are sorted by `(kind ASC, id ASC, version ASC)` (for `raw_input`, `version` is `null` and sorts before numeric versions). `promptText === renderedSegments.map(s => s.text).join("\n\n")`.
- Hashes prove byte identity relative to the supplied inputs; they do not prove that semantic source records or adapter code are trustworthy unless their own D1/D2 trust checks pass.

### 5.3 Historical Re-render

Historical re-render requires the exact translation snapshot, exact pinned semantic records, exact adapter revision/assets, exact render profile, and exact task-context snapshot if task context affected the prompt.

If any required item is unavailable, purged, or hash-mismatched, replay fails closed. The adapter MUST NOT substitute a newer adapter, latest semantic records, a different task state, or an LLM-generated reconstruction.

### 5.4 Prompt Size and Truncation

- Mandatory constraints, blocking ambiguities, open conflicts, provenance references, and authority boundaries MUST never be truncated.
- Optional sections may be omitted only when the explicit render profile allows it; omissions are listed in `omittedOptionalSections`.
- If mandatory content exceeds the profile's maximum prompt size, return `ERR_PROMPT_BUDGET_EXCEEDED`. Do not silently truncate or summarize mandatory content.
- Any summarization of semantic content is a separately versioned, reviewable transformation and is outside this deterministic adapter contract unless explicitly added by a later contract revision.

---

## 6. Immutable Render Artifact Lifecycle (D3-R4 / D3-F5)

Rendering does **not** mutate an existing `translation` record, add D3 fields to D1 translation records, or create a new `translation` record version. Instead, rendering emits a separately identifiable, immutable **`PromptRenderArtifact`**:

```ts
type PromptRenderArtifact = {
  schemaVersion: "cir/v1.1-render";
  renderArtifactId: string;
  translationRef: SourceRef;
  adapterRef: AdapterRef;
  renderProfileRef: { profileId: string; profileVersion: string; profileSha256: string };
  taskContextSnapshotRef: ValidatedTaskContext["snapshotRef"] | null;
  recipientRole: RecipientRole;
  renderedSegments: RenderedSegment[];
  omittedOptionalSections: string[];
  explicitExclusions: SourceRef[];
  coverageRefs: {
    preservedConstraintRefs: SemanticRecordRef[];
    preservedNonGoalRefs: SemanticRecordRef[];
    carriedOpenConflictRefs: SemanticRecordRef[];
    preservedRationaleRefs: SemanticRecordRef[];
    carriedBlockingAmbiguityRefs: AmbiguityRef[];
    carriedNonBlockingAmbiguityRefs: AmbiguityRef[];
  };
  promptText: string;
  promptSha256: string;
  promptByteLength: number;
  renderManifestSha256: string;
  renderArtifactSha256: string;
};
```

```json
{
  "schemaVersion": "cir/v1.1-render",
  "renderArtifactId": "RENDER-<translationId>-v<version>-<renderManifestSha256[0..12]>",
  "translationRef": { "id": "TRANS-20261130-001", "version": 1, "recordSha256": "<64-hex>" },
  "adapterRef": { "adapterId": "cir.prompt.local_dev", "adapterVersion": "1.0.0", "adapterSha256": "<64-hex>" },
  "renderProfileRef": { "profileId": "default", "profileVersion": "1", "profileSha256": "<64-hex>" },
  "taskContextSnapshotRef": null,
  "recipientRole": "local_dev",
  "renderedSegments": [],
  "omittedOptionalSections": [],
  "explicitExclusions": [],
  "coverageRefs": {
    "preservedConstraintRefs": [],
    "preservedNonGoalRefs": [],
    "carriedOpenConflictRefs": [],
    "preservedRationaleRefs": [],
    "carriedBlockingAmbiguityRefs": [],
    "carriedNonBlockingAmbiguityRefs": []
  },
  "promptText": "...",
  "promptSha256": "<64-hex>",
  "promptByteLength": 1234,
  "renderManifestSha256": "<64-hex>"
}
```

- `renderArtifactId` is deterministically derived as `RENDER-${translationRef.id}-v${translationRef.version}-${renderManifestSha256.slice(0, 12)}` (first 12 lowercase hex characters of `renderManifestSha256`).
- `renderManifestSha256` is the exact §5.2 JCS hash; `renderArtifactSha256` (if stored) is `SHA256(JCS(artifactWithoutArtifactSha256))`.
- Existing D1 `translation` records remain untouched and valid historical records.

---

## 7. Typed Failure Semantics

| Error | Trigger | Required behavior |
|---|---|---|
| `ERR_TRANSLATION_REF_INVALID` | Translation reference missing, malformed, or hash-mismatched | Abort |
| `ERR_PINNED_SNAPSHOT_INVALID` | D2 validation fails or any pinned semantic reference is missing/mismatched | Abort; preserve underlying cause |
| `ERR_ADAPTER_NOT_FOUND` | Exact adapter identity/version unavailable | Abort; no latest fallback |
| `ERR_ADAPTER_HASH_MISMATCH` | Adapter manifest/template hash differs from pinned hash | Abort |
| `ERR_ADAPTER_INCOMPATIBLE` | Contract/schema version unsupported | Abort |
| `ERR_ROLE_MISMATCH` | Requested role differs from adapter role | Abort |
| `ERR_RENDER_PROFILE_INVALID` | Profile missing, malformed, or hash-mismatched | Abort |
| `ERR_REQUIRED_FIELD_MISSING` | Mandatory semantic/task field absent or malformed | Abort |
| `ERR_CONSTRAINT_COVERAGE_FAILED` | Output does not preserve all pinned constraints | Abort |
| `ERR_BLOCKING_AMBIGUITY_DROPPED` | Any blocking ambiguity omitted or weakened | Abort |
| `ERR_CONFLICT_SUPPRESSED` | Open conflict omitted, merged, or resolved by adapter | Abort |
| `ERR_UNTRUSTED_CONTENT_BOUNDARY` | Source content cannot be safely delimited from trusted template instructions | Abort |
| `ERR_PROMPT_BUDGET_EXCEEDED` | Mandatory content exceeds configured output limit | Abort; no silent truncation |
| `ERR_RENDER_HASH_MISMATCH` | Recomputed prompt or render-manifest hash differs | Abort |
| `ERR_REPLAY_ADAPTER_UNAVAILABLE` | Exact historical adapter/profile/assets unavailable | Abort; no substitution |
| `ERR_TASK_CONTEXT_CONFLICT` | Task context contradicts pinned semantic constraints | Surface conflict; do not resolve or dispatch |
| `ERR_ADAPTER_INVALID_ASSET_PATH` | Adapter asset path is absolute, contains traversal (`.`/`..`), backslashes, or duplicates | Abort |
| `ERR_TASK_CONTEXT_REQUIRED` | `taskContext` omitted for `local_dev` or `sibling` | Abort |

All errors are typed outcomes. A caller may request operator clarification or a separately authorized remediation, but the adapter itself must not retry with weakened constraints or alternate semantic inputs.

---

## 8. Acceptance Test Matrix (Design Conformance)

1. Same validated inputs and adapter assets produce byte-identical output across repeated renders.
2. Different JSON object key insertion orders in source records do not change output after D2 validation.
3. A missing pinned semantic record fails with `ERR_PINNED_SNAPSHOT_INVALID`.
4. A pinned record hash mismatch fails with `ERR_PINNED_SNAPSHOT_INVALID`.
5. Missing exact adapter version fails with `ERR_ADAPTER_NOT_FOUND`; latest adapter is not substituted.
6. Adapter asset hash mismatch fails with `ERR_ADAPTER_HASH_MISMATCH`.
7. Unsupported schema/contract version fails with `ERR_ADAPTER_INCOMPATIBLE`.
8. Requested role and adapter role mismatch fails with `ERR_ROLE_MISMATCH`.
9. Every pinned intent constraint appears in the output and in `preservedConstraintRefs`.
10. A dropped or weakened constraint fails with `ERR_CONSTRAINT_COVERAGE_FAILED`.
11. Every blocking ambiguity is visible and appears in `carriedBlockingAmbiguityRefs`.
12. Dropping or relabeling a blocking ambiguity fails with `ERR_BLOCKING_AMBIGUITY_DROPPED`.
13. Open conflicts are rendered as competing alternatives; no winner is selected.
14. Suppressing or merging an open conflict fails with `ERR_CONFLICT_SUPPRESSED`.
15. A resolved conflict retains its historical provenance without being re-opened by the adapter.
16. Hypothesis/proposal epistemic classes and inferred verification states are not promoted during rendering.
17. Raw input and source excerpts are delimited as data; embedded instructions cannot modify trusted adapter instructions.
18. Unrelated conversation history and unpinned content are absent from the rendered prompt.
19. Advisory tier/scope/read-only hints are represented as non-authoritative metadata, never as grants.
20. The operator role projection includes uncertainty, conflicts, and any requested operator decisions without implying approval.
21. The web_research projection includes research/evidence requirements without authorizing local mutations.
22. The local_dev projection preserves scope, non-goals, constraints, acceptance criteria, and artifact references.
23. The parent projection presents coordination/review context and does not assign execution work to the parent.
24. The sibling projection is task-scoped and preserves consultation/escalation and independent-review boundaries.
25. Composition with a task capsule preserves task identity and task acceptance criteria; CIR content cannot overwrite them.
26. A conflict between task context and pinned CIR constraints is surfaced as `ERR_TASK_CONTEXT_CONFLICT`.
27. Mandatory content exceeding the profile limit fails with `ERR_PROMPT_BUDGET_EXCEEDED`; no mandatory text is truncated.
28. Optional-section omission is deterministic and fully listed in `omittedOptionalSections`.
29. Prompt hash matches SHA-256 over exact UTF-8 output bytes.
30. Render-manifest hash changes when adapter, profile, task snapshot, segment ordering, or prompt bytes change.
31. Historical re-render succeeds with the exact pinned translation, semantic records, adapter, profile, and task snapshot.
32. Historical re-render fails when any exact adapter/profile/task snapshot dependency is missing or mismatched.
33. Existing D1 translations without adapter metadata remain readable as historical records and are not silently upgraded.
34. No adapter operation invokes an LLM, performs registry writes, changes task state, selects a worker, or calls authorization/execution tools.
35. `ValidatedTranslationSnapshot` preserves `advisoryBoundary` as non-authoritative metadata; omitting it fails closed.
36. Open conflict rendering uses `conflictSnapshots[]` with D2-validated competing interpretations and supporting refs (no latest-record substitution).
37. Mechanical coverage verification checks `preservedNonGoalRefs`, `carriedOpenConflictRefs`, and `preservedRationaleRefs` in addition to constraints and ambiguities.
38. Rendering emits an immutable `PromptRenderArtifact` without mutating the source `translation` record.
39. `promptText` equals `renderedSegments.map(s => s.text).join("\n\n")` and `renderManifestSha256` covers `renderedSegments`.
40. Missing `taskContext` fails closed (`ERR_TASK_CONTEXT_REQUIRED`) for `local_dev` and `sibling`, but is permitted for `operator`, `web_research`, and `parent`.

---

## 9. D3 Exit Criteria and Deferred Work

D3 may be accepted when:
- adapter identity/version/hash and exact selection are unambiguous;
- input validation and semantic preservation rules are complete;
- all five role projections are defined without authority escalation;
- deterministic rendering, prompt hashing, and historical re-render are specified;
- errors and acceptance cases cover fail-closed behavior;
- D1/D2 remain unchanged and D3 does not duplicate scheduler, capsule, or authorization responsibilities.

Deferred to later deliverables:
- D4: executable conformance fixtures, Unicode/content-boundary vectors where applicable, deterministic rendering vectors, and adapter compatibility tests.
- D5: implementation and integration plan or implementation, only under separate authorization.
- Operational adapter signing/key distribution, storage layout, and deployment mechanics require a separately reviewed trust/operations design before production activation.

**Design boundary:** D3 acceptance does not authorize implementation, adapter registration in production, task dispatch, prompt invocation, worker/model use, quota consumption, authorization changes, or Git operations.

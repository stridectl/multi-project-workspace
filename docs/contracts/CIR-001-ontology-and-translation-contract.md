# CIR-001 — Concept, Intent & Rationale Registry
## Deliverable 1: Shared Ontology, Record Schemas & Prompt Translation Contract

**Status:** Proposed — D1-Refined (Design Contract — Pre-Implementation)  
**Schema Version:** `cir/v1.1`  
**Linked Task:** `SWARM-ORCHESTRATION-001` (`#344`), `CIR-001` (`#345`)  
**Authority Boundary:** CIR-001 is the **semantic source of understanding**, never the source of execution authority.

---

## 1. Architectural Boundaries & Non-Negotiable Invariants

| Layer | Responsibility | Authoritative Source |
|---|---|---|
| **CIR-001** | Understand what terms mean, what is intended, and why | CIR Registry (this contract) |
| **Case Registry** | Governed architectural decisions & trade-offs | `~/.local/state/curl-ai-bridge/cases/` |
| **Authorization Engine** | Determine what operations are permitted | `auth-authority.js` |
| **Task Ledger** | Track execution state, queue, and lifecycle | `workspace.sqlite` + `queue/active/` |
| **Context Policy** | Build lean, task-scoped capsules | `DEFAULT_CONTEXT_POLICY` |
| **CACL** | Rotate Parent/Sibling leadership across fresh sessions | `RotatingLeadershipManager` |

### Core Governance Rules
1. **Original input is immutable:** Store raw input once in the immutable `raw_input` store; reference it everywhere by `(rawInputId, rawInputSha256)`. Never duplicate or overwrite raw operator wording.
2. **Interpretation is not fact:** Always distinguish `fact`, `hypothesis`, `proposal`, and `decision` via `epistemicClass` and guarded transitions.
3. **Ideas are not decisions:** A `proposal` or `hypothesis` can never auto-promote to `decision` or `verified` without explicit operator or Case Registry confirmation.
4. **Rationale is preserved:** Record supporting reasons, evidence, assumptions, and rejected alternatives.
5. **Uncertainty & conflicts survive translation:** Unresolved ambiguities (`ambiguities[]`) and competing interpretations (`conflictsWith[]`) must remain visible; silent merging is prohibited.
6. **Authority is preserved:** CIR records carry **advisory metadata only**; `auth-authority.js` computes the exclusive, fail-closed authorization decision.
7. **Tamper-detecting & reproducible:** Every record is hash-chained (`recordSha256` + `previousVersionHash`) so verification detects tampering, and every `translation` pins exact semantic record versions so historical translations remain deterministically reproducible.
8. **Deterministic zero-LLM runtime:** Lookup, validation, hash-chain verification, and role projection are strictly zero-LLM; optional LLM-assisted proposals are isolated and always tagged `status: "proposed"` and `verificationState: "inferred"`.

---

## 2. Shared Ontology

```text
raw_input (immutable root: rawInputId + rawInputSha256)
   ├──> interpretation (references rawInputId + rawInputSha256; carries ambiguities[] & conflictsWith[])
   │        ├──> concept[]  (canonical terminology, definitions, aliases)
   │        ├──> intent[]   (desired outcome, constraints[], nonGoals[])
   │        └──> reason[]   (rationale, evidence, assumptions, rejectedAlternatives[])
   ├──> translation (role-adapted projection; pins exact versions + hashes of all referenced records)
   └──> semantic_discrepancy (immutable correction link to a specific targetRecordId + targetVersion)
```

### 2.1 Common Envelope (Required on All Versioned CIR Records)
```json
{
  "schemaVersion": "cir/v1.1",
  "id": "CONCEPT-CONTEXT-ASYMMETRY-001",
  "type": "concept | intent | reason | interpretation | translation | semantic_discrepancy",
  "version": 1,
  "recordSha256": "<64-hex sha256 of canonical JSON excluding recordSha256>",
  "supersedesId": "string | null",
  "previousVersionHash": "<64-hex sha256 of prior version | null>",
  "status": "proposed | verified | deprecated | superseded",
  "epistemicClass": "fact | hypothesis | proposal | decision",
  "verificationState": "unverified | inferred | operator_confirmed | rejected",
  "conflictState": "none | open | resolved_by_case",
  "conflictsWith": [
    { "id": "INTERP-20261130-002", "version": 1, "reason": "competing scope interpretation" }
  ],
  "provenance": {
    "sourceType": "operator | web_agent | local_agent | parent_agent | case_registry",
    "sourceReference": "string (conversation/file/case ID)",
    "agentId": "string | null",
    "sessionId": "string | null",
    "epochId": "string | null",
    "rawInputId": "RAW-20261130-001 | null",
    "rawInputSha256": "<64-hex sha256> | null"
  },
  "relationships": {
    "relatedConcepts": [],
    "relatedIntents": [],
    "relatedReasons": [],
    "caseRefs": []
  },
  "createdAt": "ISO-8601 UTC",
  "updatedAt": "ISO-8601 UTC"
}
```

### 2.2 Guarded Epistemic & Status Transitions
- Allowed `epistemicClass` promotions require explicit authorization:
  - `hypothesis -> fact`: requires empirical evidence + `operator_confirmed`.
  - `proposal -> decision`: requires linked `caseRefs[]` (Case Registry) or explicit `operator_confirmed`.
  - Any LLM-generated record **must** start with `status: "proposed"`, `verificationState: "inferred"`, and `epistemicClass` in `{"hypothesis", "proposal"}`.
- **Conflict preservation rule:** Two `interpretation` records referencing the same `rawInputSha256` with incompatible intents or constraints must record mutual `conflictsWith[]` entries and `conflictState: "open"`. Silent merging is prohibited until resolved via a Case Registry reference (`conflictState: "resolved_by_case"`).
- **Hash-chain verification rule:** Readers and validators must recompute `recordSha256` over canonical JSON and verify `previousVersionHash` against the prior version's `recordSha256` to detect tampering, not merely check that IDs exist.

---

## 3. Record-Specific Schemas

### 3.0 `raw_input` (Immutable Store Entry — Stored Once)
```json
{
  "schemaVersion": "cir/v1.1",
  "rawInputId": "RAW-20261130-001",
  "rawInputSha256": "<64-hex sha256 of rawText>",
  "rawText": "Parent should hold accumulated context while the sibling gets a fresh session. Rotate them periodically.",
  "sourceType": "operator",
  "sourceReference": "conversation:653f38ab",
  "capturedAt": "ISO-8601 UTC"
}
```

### 3.1 `concept`
```json
{
  "type": "concept",
  "name": "Context-Asymmetric Cyclic Leadership",
  "aliases": ["CACL", "Parent-Sibling Rotation"],
  "definition": "Every agent alternates between coordination (Parent) and execution (Sibling) roles across fresh sessions, while authoritative knowledge survives independently of session lifetimes."
}
```

### 3.2 `intent`
```json
{
  "type": "intent",
  "summary": "Minimize sibling context overhead while preserving parent decision continuity",
  "expectedOutcomes": ["Lean sibling sessions via task capsule", "Warm parent context rotated before bloat"],
  "constraints": ["Separate agent_id from session_id + epoch_id", "No self-approval across epochs"],
  "nonGoals": ["Replacing /compact or persistent ledgers"]
}
```

### 3.3 `reason`
```json
{
  "type": "reason",
  "claim": "Monolithic long sessions burn quota faster and degrade execution focus",
  "evidence": ["Empirical observation under SWARM-ORCHESTRATION-001 (#344)"],
  "assumptions": ["Authoritative decisions are persisted outside conversational memory"],
  "rejectedAlternatives": [
    { "option": "Permanent parent session", "whyRejected": "Unbounded context growth and rising token cost" }
  ]
}
```

### 3.4 `interpretation`
```json
{
  "type": "interpretation",
  "rawInputId": "RAW-20261130-001",
  "rawInputSha256": "<64-hex sha256>",
  "resolvedConcepts": [{ "id": "CONCEPT-CONTEXT-ASYMMETRY-001", "version": 1, "recordSha256": "<64-hex>" }],
  "extractedIntents": [{ "id": "INTENT-CACL-001", "version": 1, "recordSha256": "<64-hex>" }],
  "extractedReasons": [{ "id": "REASON-SESSION-BLOAT-001", "version": 1, "recordSha256": "<64-hex>" }],
  "ambiguities": [
    { "id": "AMB-1", "question": "What exact token/turn threshold triggers parent retirement?", "blocking": false }
  ]
}
```

### 3.5 `translation`
```json
{
  "type": "translation",
  "recipientRole": "operator | web_research | local_dev | parent | sibling",
  "pinnedRefs": {
    "rawInputId": "RAW-20261130-001",
    "rawInputSha256": "<64-hex>",
    "interpretation": { "id": "INTERP-20261130-001", "version": 1, "recordSha256": "<64-hex>" },
    "concepts": [{ "id": "CONCEPT-CONTEXT-ASYMMETRY-001", "version": 1, "recordSha256": "<64-hex>" }],
    "intents": [{ "id": "INTENT-CACL-001", "version": 1, "recordSha256": "<64-hex>" }],
    "reasons": [{ "id": "REASON-SESSION-BLOAT-001", "version": 1, "recordSha256": "<64-hex>" }]
  },
  "preservedConstraints": ["Separate agent_id from session_id + epoch_id", "No self-approval across epochs"],
  "carriedBlockingAmbiguities": [],
  "carriedNonBlockingAmbiguities": ["AMB-1"],
  "promptText": "Role-tailored instruction text preserving canonical intent, constraints, and ambiguities.",
  "advisoryBoundary": {
    "advisoryOnly": true,
    "requestedTier": "low | medium | high",
    "readOnly": true,
    "delegatedScopeHint": ["docs/contracts/**"]
  }
}
```

### 3.6 `semantic_discrepancy` (Correction Provenance Record)
```json
{
  "type": "semantic_discrepancy",
  "targetRecord": { "id": "INTERP-20261130-001", "version": 1, "recordSha256": "<64-hex>" },
  "rawInputId": "RAW-20261130-001",
  "rawInputSha256": "<64-hex>",
  "discrepancyKind": "misinterpreted_term | dropped_constraint | unauthorized_scope | conflicting_intent | other",
  "operatorNote": "Exact correction or clarification provided by the operator.",
  "proposedReplacement": { "id": "INTERP-20261130-001", "version": 2, "recordSha256": "<64-hex> | null" },
  "resolutionState": "open | proposed | approved | rejected"
}
```

---

## 4. Prompt Translation Contract (Adapter Interface)

### 4.1 Strict Separation of Deterministic vs. LLM-Assisted Operations
- **Tier A — Deterministic Zero-LLM Operations (Always Used at Runtime):**
  1. Immutable `raw_input` capture and `rawInputSha256` hashing.
  2. Exact ID/alias lookup, schema validation, and hash-chain tamper verification (`recordSha256` / `previousVersionHash`).
  3. Version-pinned `translation` projection for each `recipientRole` and invariant verification (`preservedConstraints` ⊇ union of pinned `intent.constraints[]`; `carriedBlockingAmbiguities` ⊇ all `blocking: true` ambiguities).
  4. Reproducing any historical `translation` deterministically from its `pinnedRefs`.
- **Tier B — Optional LLM-Assisted Proposals (Never Auto-Authoritative):**
  - May draft candidate `concept`, `intent`, `reason`, or `interpretation` records when deterministic lookup finds unmapped terms.
  - Must always be tagged `status: "proposed"`, `verificationState: "inferred"`, and `epistemicClass` in `{"hypothesis", "proposal"}`.

### 4.2 Role Projection & Fail-Closed Authorization Handoff
1. **Role Projection:** Render `translation.promptText` tailored to `recipientRole` (`operator`, `web_research`, `local_dev`, `parent`, `sibling`) while strictly preserving `preservedConstraints` and `carriedBlockingAmbiguities`.
2. **Authorization Gate (Fail-Closed):** `translation.advisoryBoundary` is **non-authoritative metadata**. Before any execution, the orchestrator passes the target action and context to `auth-authority.js`, which independently determines whether execution is permitted or requires operator approval.
3. **Semantic Learning Loop:** Operator corrections never mutate `raw_input` or prior versions; they append an immutable `semantic_discrepancy` record linked to `(targetRecord.id, targetRecord.version, targetRecord.recordSha256)` and propose `version + 1` with `supersedesId` and `previousVersionHash`.

---

## 5. D1-Refinement Change Record (Reconciled 11-Item Audit)

*Bookkeeping note:* The D1-Review summary stated "9 gaps", while the 6-area table (8 distinct items) plus the 3 additional design requirements enumerated **11 distinct refinements**. All 11 refinements plus both additional safeguards are reconciled below:

| # | Audit Item | Resolution in `cir/v1.1` |
|---|---|---|
| 1 | Immutable `raw_input` root (Ontology 1a) | Added §3.0 `raw_input`; `interpretation` references `(rawInputId, rawInputSha256)` only |
| 2 | Explicit `semantic_discrepancy` schema (Ontology 1b) | Added §3.6 `semantic_discrepancy` with target version/hash links |
| 3 | CACL `epochId` provenance (Provenance 2a) | Added `provenance.epochId` to Common Envelope (§2.1) |
| 4 | Version chain fields (Provenance 2b) | Added `supersedesId`, `previousVersionHash`, and `recordSha256` (§2.1) |
| 5 | Epistemic integrity & guarded transitions (Semantic Integrity 3) | Added `epistemicClass` + guarded transition rules (§2.1, §2.2) |
| 6 | Translation constraint & ambiguity preservation (Translation 4) | Added `preservedConstraints`, `carriedBlockingAmbiguities`, and invariant check (§3.5, §4.1) |
| 7 | Advisory-only authorization metadata (Authorization 5) | Replaced `requiresOperatorApproval` with `advisoryBoundary` (`advisoryOnly: true`); `auth-authority.js` exclusive (§3.5, §4.2) |
| 8 | Deterministic vs. LLM-assisted split (Determinism 6) | Split §4.1 into Tier A (zero-LLM) and Tier B (optional proposed/inferred) |
| 9 | Semantic version pinning (Req 1 / Safeguard B) | Added `pinnedRefs` with `{ id, version, recordSha256 }` on `translation` (§3.5, §4.1) |
| 10 | Conflict preservation (Req 2) | Added `conflictState` + `conflictsWith[]` and prohibited silent merging (§2.1, §2.2) |
| 11 | Correction provenance & tamper detection (Req 3 / Safeguard A) | Linked immutable `semantic_discrepancy` to pinned target versions + required full hash-chain verification (§2.2, §3.6, §4.2) |

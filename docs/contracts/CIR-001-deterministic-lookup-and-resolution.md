# CIR-001 — Concept, Intent & Rationale Registry
## Deliverable 2: Deterministic Registry Lookup & Resolution Design (`cir/v1.1-d2r8`)

**Status:** Proposed — D2-Refined (`d2r8`, Design-Only — Pre-Implementation)  
**Baseline Contract:** `CIR-001-ontology-and-translation-contract.md` (`cir/v1.1`, accepted)  
**Linked Task:** `SWARM-ORCHESTRATION-001` (`#344`), `CIR-001` (`#345`)  
**Runtime Constraint:** Strictly **zero-LLM**, deterministic, and fail-closed.

---

## 1. Scope, Identity Model & Canonical Serialization

### 1.1 Identity Model (Model A: Stable Logical Identity)
- **Logical Record Identity (`id`):** Stable identifier shared across all versions of a semantic entity (e.g., `CONCEPT-CONTEXT-ASYMMETRY-001`).
- **Version Identity (`(id, version)` + `recordSha256`):** Unique immutable snapshot of a specific version of `id`.
- **Strict Same-ID Supersession:**
  - For `version === 1`: `supersedesId === null` AND `previousVersionHash === null`.
  - For `version > 1`: `supersedesId` is **required** and **must** equal `id` (the same logical record ID). Cross-logical-ID supersession is **prohibited** in `cir/v1.1-d2r3`.

### 1.2 Canonical JSON Serialization (RFC 8785 JCS) & Raw-Input Byte Hashing
- **Record & Checkpoint Hashing:** All structured hashes use **JSON Canonicalization Scheme (RFC 8785 / JCS)**: keys sorted lexicographically by UTF-16 code units, no insignificant whitespace, deterministic IEEE-754 numbers, and minimal UTF-8 JSON escaping. `recordSha256` is computed as `sha256(jcs(r without "recordSha256"))`.
- **Raw-Input Hashing:** `rawInputSha256` is `sha256(utf8Bytes(rawText))` over the **exact stored UTF-8 bytes**, with no implicit Unicode normalization, whitespace collapsing, or newline conversion.

### 1.3 Core Invariants
- **Zero-LLM:** No model calls, fuzzy embeddings, or heuristic rewriting during lookup or replay.
- **Fail-Closed:** Any tampered, broken, missing, or ambiguous pinned reference halts resolution with a typed error (`CIRLookupError`) rather than falling back to a newer or approximate record.
- **No Silent Merging:** Competing records (`conflictState: "open"`) are returned as explicit conflict sets, never collapsed.
- **Deterministic Ordering:** Identical registry state + query inputs always produce byte-identical output ordering.

---

## 2. D2-R1 — Complete Hash-Chain Validation & Trusted Checkpoint

### 2.1 Independently Trusted Per-ID Checkpoint Log
To detect **tail deletion** and **rollback**, current-chain validation uses an independently protected, **per-`logicalId` append-only checkpoint log** (separate from the mutable record store, writable only by the authorized registry committer):
```json
{
  "checkpointDomain": "cir/v1.1-checkpoint",
  "logicalId": "CONCEPT-CONTEXT-ASYMMETRY-001",
  "checkpointSeq": 3,
  "expectedHeadVersion": 3,
  "expectedHeadSha256": "<64-hex sha256>",
  "previousCheckpointSha256": "<64-hex sha256 | null>",
  "signedAt": "ISO-8601 UTC",
  "trustKeyId": "key-id-string",
  "trustProof": "<signature/HMAC over jcs({checkpointDomain, logicalId, checkpointSeq, expectedHeadVersion, expectedHeadSha256, previousCheckpointSha256, signedAt, trustKeyId})>",
  "checkpointSha256": "<64-hex jcs sha256 excluding checkpointSha256>",
  "updatedAt": "ISO-8601 UTC"
}
```
- **Independent Checkpoint-Log Head Anchor:** To prevent presenting a validly signed but **truncated** checkpoint log (e.g., checkpoints 1–2 when 3 exists), `validateCurrentChain` requires an independently retained external **Log-Head Anchor**:
  ```json
  {
    "anchorDomain": "cir/v1.1-anchor",
    "logicalId": "CONCEPT-CONTEXT-ASYMMETRY-001",
    "expectedCheckpointSeq": 3,
    "expectedCheckpointSha256": "<64-hex sha256>",
    "anchorEpoch": 3,
    "trustKeyId": "anchor-key-01",
    "trustProof": "<signature over jcs({anchorDomain, logicalId, expectedCheckpointSeq, expectedCheckpointSha256, anchorEpoch, trustKeyId})>",
    "anchorSha256": "<64-hex jcs sha256 of anchor excluding anchorSha256>"
  }
  ```
  - **Domain Separation & Trust Root:** `trustProof` is domain-separated (`"cir/v1.1-anchor"` vs. checkpoint `"cir/v1.1-checkpoint"` vs. issuance `"cir/v1.1-issuance"`) and verified against `trustKeyRegistry` (a separate, read-only root-of-trust store independent of the checkpoint log).
  - **Anchor Freshness & Mandatory Rollback-Resistant Accepted-Anchor State:** The verifier must retain per-`logicalId` rollback-resistant, integrity-protected state `{ logicalId, highestAcceptedAnchorEpoch, acceptedAnchorSha256, acceptedCheckpointSeq, acceptedCheckpointSha256, acceptedRegistryHeadVersion, acceptedRegistryHeadSha256 }`, updated **atomically** upon successful anchor acceptance. **Crash-recovery semantics:** crash before commit leaves previous accepted state authoritative; crash after commit leaves complete new state authoritative; partial/ambiguous state or backup-rollback fails closed (`ERR_ANCHOR_STATE_UNTRUSTED`). Rules (checked before updating state):
    - Unavailable, corrupted, or unverifiable state → `ERR_ANCHOR_STATE_UNTRUSTED`.
    - Lower `anchorEpoch` → `ERR_STALE_ANCHOR`.
    - Equal `anchorEpoch` with identical `anchorSha256` → idempotent acceptance.
    - Equal `anchorEpoch` with different `anchorSha256` → `ERR_STALE_ANCHOR`.
    - Higher `anchorEpoch` with lower `expectedCheckpointSeq`, or equal `expectedCheckpointSeq` with different `expectedCheckpointSha256` → `ERR_HEAD_CHECKPOINT_ROLLBACK`.
    - **Registry-head monotonicity across anchor epochs:** resolve the referenced checkpoint and enforce `new.expectedHeadVersion >= state.acceptedRegistryHeadVersion` (and if equal, `new.expectedHeadSha256 === state.acceptedRegistryHeadSha256`), else fail with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
  - **Anchor Issuance & Retention Protocol:** Only the authorized anchor authority may issue a new anchor after appending a checkpoint; the anchor is retained in an independent append-only/WORM store separate from the mutable record and checkpoint files.
  - Any checkpoint log whose latest entry does not match `(expectedCheckpointSeq, expectedCheckpointSha256)` fails closed (`ERR_CHECKPOINT_ANCHOR_MISMATCH` / `ERR_MISSING_HEAD_CHECKPOINT`).
- **Key Lifecycle & Historical Verification (`trustKeyRegistry`):**
  - Each key in `trustKeyRegistry` has `status: "active" | "retired" | "revoked_compromised"`, `validFrom`, and `retiredAt`/`revokedAt`.
  - **`active`:** Valid for new and historical signatures.
  - **`retired` (normal rotation):** Valid **only** for **historical predecessor checkpoints** signed before `retiredAt`, established via an **independently authenticated issuance record** `{ issuanceDomain: "cir/v1.1-issuance", logicalId, checkpointSeq, checkpointSha256, trustKeyId, signedAt, issuanceSequence, authorityKeyId, anchorAuthorityProof }` where `anchorAuthorityProof` is a JCS signature over `{ issuanceDomain, logicalId, checkpointSeq, checkpointSha256, trustKeyId, signedAt, issuanceSequence, authorityKeyId }` verified against an `active` authority key in `trustKeyRegistry` with monotonically increasing `issuanceSequence`, placing `signedAt < retiredAt` (uncorroborated/backdated `signedAt` fails with `ERR_UNTRUSTED_CHECKPOINT`). Rejected for current anchors, current head checkpoints, or any checkpoint at/after `retiredAt`.
  - **`revoked_compromised`:** Rejected unconditionally for **all** checkpoints and anchors (historical and current) (`ERR_UNTRUSTED_CHECKPOINT`).
  - Unknown keys are rejected (`ERR_UNTRUSTED_CHECKPOINT`).
- **Authoritative Log-Head Invariant:** The **current anchor** and **current head checkpoint** must verify under an **`active`** key in `trustKeyRegistry`; **historical predecessor checkpoints** may verify under an `active` or `retired` key (subject to the issuance-record contract above); the checkpoint predecessor chain from genesis (`checkpointSeq === 1`, `previousCheckpointSha256 === null`) must be intact and match the independent **Log-Head Anchor**.
- **Anti-Rollback Rules:**
  1. `trustProof` must verify over the **exact §2.1 JCS payload** for the anchor (`anchorDomain`) or checkpoint (`checkpointDomain`, including `signedAt`). Unverified `checkpointSha256` alone is rejected (`ERR_UNTRUSTED_CHECKPOINT`).
  2. Monotonic registry head version: `current.expectedHeadVersion >= previous.expectedHeadVersion`; if equal, `current.expectedHeadSha256 === previous.expectedHeadSha256`. Violation fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
  3. Validly signed but superseded checkpoints (`checkpointSeq < latestCheckpointSeq`) are rejected (`ERR_SUPERSEDED_CHECKPOINT`).
  4. Missing or unverifiable checkpoint-log head/anchor fails closed (`ERR_MISSING_HEAD_CHECKPOINT` / `ERR_UNTRUSTED_CHECKPOINT`).

### 2.2 Two Separate Validation Operations
1. **`validateHistoricalPrefix(id, records, targetVersion)`** (used by Historical Replay):
   - Walks `version = 1 .. targetVersion` only; does not require the current head checkpoint.
2. **`validateCurrentChain(id, records, checkpointLogForId, trustedLogHeadAnchor, trustKeyRegistry)`** (used by Current Registry Integrity & Head Lookup):
   - Authenticates `trustedLogHeadAnchor` against `trustKeyRegistry` and monotonic `anchorEpoch`, validates `checkpointLogForId` to obtain the authoritative latest checkpoint matching the anchor, walks `version = 1 .. n`, and verifies the computed head against it.

### 2.3 Step-by-Step Chain Validation Rules
1. **Canonical Hash Verification (every record `r`):**
   - Recompute `expected = sha256(jcs(r without "recordSha256"))`.
   - If `expected !== r.recordSha256` → fail with `ERR_HASH_MISMATCH`.
2. **Bidirectional Genesis Invariant:**
   - `version === 1` **iff** `previousVersionHash === null` **AND** `supersedesId === null`.
   - `version === 1` with non-null `previousVersionHash` or non-null `supersedesId` → `ERR_INVALID_GENESIS`.
   - `version > 1` with `previousVersionHash === null` → `ERR_INVALID_GENESIS`.
   - `version > 1` with `supersedesId === null` → `ERR_INVALID_SUPERSEDES`.
   - Missing `version === 1` → `ERR_MISSING_GENESIS`.
3. **Contiguous Version Progression & Linkage (`i = 2..k`):**
   - Sort supplied records by `version` ascending (physical storage order is normalized deterministically; link tampering is what fails validation).
   - Duplicate `version` → `ERR_DUPLICATE_VERSION`.
   - `current.version !== previous.version + 1` → `ERR_MISSING_VERSION`.
   - `current.previousVersionHash !== previous.recordSha256` → `ERR_BROKEN_CHAIN`.
   - `current.supersedesId !== id` → `ERR_INVALID_SUPERSEDES`.
4. **Trusted Head Checkpoint Verification (`validateCurrentChain` only):**
   - Verify checkpoint log genesis, contiguous `checkpointSeq`, `previousCheckpointSha256` links, `checkpointSha256`, and `trustProof` → `ERR_UNTRUSTED_CHECKPOINT` on any break.
   - Reject any supplied checkpoint with `checkpointSeq < latestCheckpointSeq` → `ERR_SUPERSEDED_CHECKPOINT`.
   - Verify `head.version === latest.expectedHeadVersion` and `head.recordSha256 === latest.expectedHeadSha256` → `ERR_HEAD_CHECKPOINT_MISMATCH`.

---

## 3. D2-R2 — Fail-Closed Historical Replay

Given a `translation` record with `pinnedRefs`, `replayTranslation(translation, registry)` must:

1. **Raw Input Verification:**
   - Fetch `rawInputId`. If missing → `ERR_REPLAY_RAW_INPUT_UNAVAILABLE`.
   - Verify `sha256(utf8Bytes(rawInput.rawText)) === pinnedRefs.rawInputSha256`. If mismatch → `ERR_REPLAY_HASH_MISMATCH`.
2. **Pinned Reference Verification:**
   - For every pinned reference `{ id, version, recordSha256 }` in `pinnedRefs.interpretation`, `pinnedRefs.concepts[]`, `pinnedRefs.intents[]`, and `pinnedRefs.reasons[]`:
     - Fetch exact `(id, version)`. If missing/purged → `ERR_REPLAY_PINNED_REF_FAILED` (`cause: "missing_pinned_record"`).
     - Run `validateHistoricalPrefix(id, allVersionsOfId, version)`. If chain validation fails → `ERR_REPLAY_PINNED_REF_FAILED` preserving the underlying chain error code as `cause`.
     - Verify `record.recordSha256 === ref.recordSha256`. If mismatch → `ERR_REPLAY_PINNED_REF_FAILED` (`cause: "pinned_hash_mismatch"`).
3. **Prohibited Fallbacks:** Never substitute `latest`, `status: "verified"`, an approximate alias, or an LLM-regenerated interpretation.

---

## 4. Deterministic Lookup, Alias Resolution & Version Selection

### 4.1 Portable Unicode Alias Normalization (Pinned to Unicode 15.1.0)
`normalizeAlias(s)` uses **Unicode 15.1.0** data (`NFKC`, Default Case Folding, and `White_Space` property). Implementations **must** either bundle Unicode 15.1.0 tables or pass the shared D4 conformance suite (never rely on host-locale behavior):
1. Reject non-strings or strings containing unpaired UTF-16 surrogates (`ERR_INVALID_UNICODE`).
2. Apply Unicode 15.1.0 **`NFKC`** normalization.
3. Apply **Unicode 15.1.0 Default Case Folding** (full case folding per `CaseFolding-15.1.0.txt`, locale-independent; `toLocaleLowerCase()` is prohibited).
4. Collapse all Unicode 15.1.0 `White_Space` sequences to a single ASCII space (`U+0020`) and trim leading/trailing `U+0020`.
5. If result is `""` (empty), ignore/skip during indexing; querying an empty alias returns `ERR_ALIAS_NOT_FOUND`.

### 4.2 Alias Version Participation
- Alias lookup indexes **only the selected active current version** of each `concept` (excluding `deprecated` and `superseded` versions). Historical/deprecated aliases remain accessible only via `resolveById(id, { version })`.

### 4.3 Exact ID & `preferVerified` Version Selection
- **Authoritative Verification Precedence:** `verificationState === "operator_confirmed"` is the **sole authoritative** verification signal (`status === "verified"` is treated as derived/legacy metadata; if they disagree, `verificationState` wins).
- `resolveById(id, { version, preferVerified = false })`:
  - If `version` is specified: validate historical prefix up to `version` and return exact `(id, version)` or `ERR_NOT_FOUND`.
  - If `version` is omitted: validate current chain, filter out `deprecated` and `superseded` versions:
    - `preferVerified === false` (default): select highest `version`.
    - `preferVerified === true`: **verification status first, then version** — select highest `version` among `verificationState === "operator_confirmed"`. If none exist, fall back to highest `version` among remaining active versions and tag `fallbackToUnverified: true`.

### 4.4 Ambiguous Alias Result
- `resolveByAlias(alias)` returns a **structured result** when >1 distinct `concept.id` matches:
  `{ resolutionState: "ambiguous_alias", matches: [...sorted by id ASC, version ASC] }`.
- Single match returns `{ resolutionState: "resolved", match }`. Zero matches returns `ERR_ALIAS_NOT_FOUND`.

### 4.5 Conflict Preservation & Mechanical Incompatibility
- **Resolved-conflict rule:** `hasOpenConflicts` is `true` **only** when:
  1. At least one active interpretation has `conflictState === "open"`, **OR**
  2. Two or more active (`!deprecated && !superseded`) interpretations for the same `rawInputSha256` are **mechanically incompatible** (compared using **canonicalized sets**: deduplicated, exact identifier match, constraint strings normalized using Unicode 15.1.0 `White_Space` collapse to `U+0020` + trim, sorted by UTF-16 code-unit order):
     - Different canonical `extractedIntents` ID sets, **OR**
     - Different canonical `intent.constraints[]` union sets, **OR**
     - Different canonical `blocking: true` ambiguity ID sets.
- Records with `conflictState === "resolved_by_case"` retain their historical `conflictsWith[]` array for provenance **without** triggering `hasOpenConflicts: true`.

### 4.6 Authoritative Ordering
- **All list outputs** (`concepts`, `intents`, `reasons`, `interpretations`, `conflicts`, `matches`): sorted deterministically by **`(id ASC, version ASC)`** (lexicographical UTF-16 code-unit order on `id`, numeric ascending on `version`).

---

## 5. Typed Failure Semantics

| Error Code | Trigger | Fail-Closed Behavior |
|---|---|---|
| `ERR_HASH_MISMATCH` | `sha256(jcs(r without "recordSha256")) !== r.recordSha256` | Abort lookup/replay |
| `ERR_UNTRUSTED_CHECKPOINT` | Checkpoint/anchor `trustProof` invalid, `trustKeyId` unknown or `revoked_compromised`, `retired` key used after `retiredAt`, `checkpointSha256` tampered, or predecessor chain broken | Abort chain validation |
| `ERR_STALE_ANCHOR` | Validly signed anchor has `anchorEpoch` older than the highest retained `anchorEpoch` for `logicalId` | Abort chain validation |
| `ERR_ANCHOR_STATE_UNTRUSTED` | Rollback-resistant per-`logicalId` `anchorEpoch` state is unavailable or fails integrity verification | Fail closed |
| `ERR_CHECKPOINT_ANCHOR_MISMATCH` | Presented checkpoint-log head differs from independent Log-Head Anchor (e.g., truncated log) | Abort chain validation |
| `ERR_HEAD_CHECKPOINT_ROLLBACK` | `current.expectedHeadVersion < previous.expectedHeadVersion`, or equal version with different `expectedHeadSha256` | Abort chain validation |
| `ERR_SUPERSEDED_CHECKPOINT` | Validly signed checkpoint has `checkpointSeq < latestCheckpointSeq` | Abort chain validation |
| `ERR_MISSING_HEAD_CHECKPOINT` | `validateCurrentChain` invoked without an authoritative checkpoint-log head | Fail closed |
| `ERR_HEAD_CHECKPOINT_MISMATCH` | Computed head differs from latest checkpoint (tail deletion or rollback) | Abort chain validation |
| `ERR_INVALID_GENESIS` | `version === 1` with non-null predecessor/supersedes, or `version > 1` with `previousVersionHash: null` | Abort chain validation |
| `ERR_MISSING_GENESIS` | Chain lacks `version === 1` | Abort chain validation |
| `ERR_DUPLICATE_VERSION` | Two records share `(id, version)` | Abort chain validation |
| `ERR_MISSING_VERSION` | `current.version !== previous.version + 1` | Abort chain validation |
| `ERR_BROKEN_CHAIN` | `current.previousVersionHash !== previous.recordSha256` | Abort chain validation |
| `ERR_INVALID_SUPERSEDES` | `version > 1` with `supersedesId === null` or `supersedesId !== id` | Abort chain validation |
| `ERR_REPLAY_RAW_INPUT_UNAVAILABLE` | `rawInputId` missing during replay | Abort historical replay |
| `ERR_REPLAY_HASH_MISMATCH` | `sha256(utf8Bytes(rawText)) !== pinnedRefs.rawInputSha256` | Abort historical replay |
| `ERR_REPLAY_PINNED_REF_FAILED` | Pinned `{ id, version, recordSha256 }` missing, hash-mismatched, or failed prefix chain (carries `cause`) | Abort historical replay |
| `ERR_INVALID_UNICODE` | Unpaired UTF-16 surrogate or invalid Unicode in alias query | Abort alias lookup |
| `ERR_ALIAS_NOT_FOUND` | Normalized alias has 0 matches (or empty after normalization) | Return typed miss |
| `ERR_NOT_FOUND` | Requested `(id, version)` does not exist | Return typed miss |

---

## 6. Self-Contained Acceptance Test Matrix (52 Cases for Future D4/D5)

1. Valid `v1 -> v2 -> v3` chain passes `validateCurrentChain` with matching authoritative checkpoint.
2. Tampered payload in `v2` fails with `ERR_HASH_MISMATCH`.
3. Deleted middle version (`[v1, v3]`) fails with `ERR_MISSING_VERSION`.
4. Link tampering (swapped `previousVersionHash`) fails with `ERR_BROKEN_CHAIN`.
5. Different physical storage orders (`[v3, v1, v2]`) produce identical logical validation and output.
6. `version === 1` with non-null `previousVersionHash` fails with `ERR_INVALID_GENESIS`.
7. `version === 1` with non-null `supersedesId` fails with `ERR_INVALID_GENESIS`.
8. `version > 1` with `previousVersionHash === null` fails with `ERR_INVALID_GENESIS`.
9. `version > 1` with `supersedesId === null` fails with `ERR_INVALID_SUPERSEDES`.
10. Cross-logical-ID `supersedesId` on `version > 1` fails with `ERR_INVALID_SUPERSEDES`.
11. Duplicate `version` fails with `ERR_DUPLICATE_VERSION`.
12. Missing final version (`v3` deleted, checkpoint expects `v3`) fails with `ERR_HEAD_CHECKPOINT_MISMATCH`.
13. Missing or untrusted checkpoint-log head fails closed with `ERR_MISSING_HEAD_CHECKPOINT` / `ERR_UNTRUSTED_CHECKPOINT`.
14. Checkpoint content modified without updating `trustProof` fails with `ERR_UNTRUSTED_CHECKPOINT`.
15. Checkpoint and `checkpointSha256` both replaced without valid `trustProof` fails with `ERR_UNTRUSTED_CHECKPOINT`.
16. Validly signed but superseded checkpoint (`checkpointSeq < latestCheckpointSeq`) fails with `ERR_SUPERSEDED_CHECKPOINT`.
17. Checkpoint predecessor-chain break (`previousCheckpointSha256` mismatch) fails with `ERR_UNTRUSTED_CHECKPOINT`.
18. Historical replay succeeds when all `pinnedRefs` match exact `{ id, version, recordSha256 }`, even when newer `v2` exists.
19. Historical replay with missing pinned record fails with `ERR_REPLAY_PINNED_REF_FAILED` (`cause: "missing_pinned_record"`).
20. Historical replay with broken earlier predecessor (`v1` tampered while replaying `v2`) fails with `ERR_REPLAY_PINNED_REF_FAILED` (`cause: "ERR_HASH_MISMATCH"`).
21. Historical replay with missing raw input fails with `ERR_REPLAY_RAW_INPUT_UNAVAILABLE`.
22. Historical replay with exact UTF-8 byte mismatch (e.g., `\n` vs `\r\n` or NFC vs NFD) fails with `ERR_REPLAY_HASH_MISMATCH`.
23. Unicode 15.1.0 `NFKC` + Default Case Folding + `White_Space` collapse produces identical alias keys across runtimes (e.g., `ß` / `SS`, full-width vs. ASCII).
24. Unpaired UTF-16 surrogate in alias query fails with `ERR_INVALID_UNICODE`.
25. Empty or whitespace-only alias returns `ERR_ALIAS_NOT_FOUND`.
26. Deprecated-version alias is excluded from `resolveByAlias` but reachable via `resolveById(id, { version })`.
27. `preferVerified: true` selects older `operator_confirmed` over newer `inferred`, and falls back deterministically with `fallbackToUnverified: true` if none confirmed.
28. Legacy `status: "verified"` disagreeing with `verificationState: "inferred"` does **not** treat record as verified (`verificationState` wins).
29. `verificationState: "operator_confirmed"` with legacy `status: "proposed"` **does** treat record as verified (`verificationState` wins).
30. Ambiguous alias returns `{ resolutionState: "ambiguous_alias", matches }` sorted by `(id ASC, version ASC)`.
31. Resolved conflict (`conflictState: "resolved_by_case"` with non-empty `conflictsWith[]`) is **not** reported as `hasOpenConflicts: true`.
32. Mechanically incompatible active interpretations (differing canonical intent, constraint, or blocking-ambiguity sets) **are** reported as `hasOpenConflicts: true`.
33. Reordered input arrays in `extractedIntents` / `constraints[]` produce identical canonicalized conflict comparison results.
34. Canonical JCS serialization produces identical `recordSha256` regardless of input JSON key order or whitespace.
35. Truncated checkpoint log (validly signed checkpoints 1–2 when anchor expects 3) fails with `ERR_CHECKPOINT_ANCHOR_MISMATCH`.
36. Checkpoint-log head anchor mismatch (or missing anchor) fails closed with `ERR_CHECKPOINT_ANCHOR_MISMATCH` / `ERR_MISSING_HEAD_CHECKPOINT`.
37. Newer `checkpointSeq` with lower `expectedHeadVersion` fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
38. Equal `expectedHeadVersion` with different `expectedHeadSha256` fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
39. Older validly signed anchor (`anchorEpoch` < highest retained `anchorEpoch`) fails with `ERR_STALE_ANCHOR`.
40. Invalid anchor `trustProof` (or domain-separation mismatch) fails with `ERR_UNTRUSTED_CHECKPOINT`.
41. Unknown or `revoked_compromised` anchor/checkpoint key fails with `ERR_UNTRUSTED_CHECKPOINT` (even for historical checkpoints).
42. Normally `retired` key verifies historical checkpoints signed before `retiredAt`, but fails with `ERR_UNTRUSTED_CHECKPOINT` if used after `retiredAt`.
43. Equal `anchorEpoch` with conflicting `anchorSha256` fails with `ERR_STALE_ANCHOR`.
44. Higher `anchorEpoch` pointing to an older `expectedCheckpointSeq` (or equal seq with different hash) fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
45. Anchor-state persistence unavailable or corrupted fails closed with `ERR_ANCHOR_STATE_UNTRUSTED`.
46. Crash during atomic anchor-state update leaves no inconsistent accepted state.
47. Checkpoint proof omitting or altering `signedAt` or `checkpointDomain` fails with `ERR_UNTRUSTED_CHECKPOINT`.
48. Retired-key checkpoint with backdated `signedAt` lacking valid `anchorAuthorityProof` issuance record fails with `ERR_UNTRUSTED_CHECKPOINT`.
49. Higher `anchorEpoch` and higher `expectedCheckpointSeq` pointing to a lower `expectedHeadVersion` fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
50. Equal `expectedHeadVersion` with different `expectedHeadSha256` across accepted anchor epochs fails with `ERR_HEAD_CHECKPOINT_ROLLBACK`.
51. Historical predecessor checkpoint signed by a normally `retired` key, with valid `cir/v1.1-issuance` record (`signedAt < retiredAt`), passes inside a current chain whose head/anchor use an `active` key.
52. Retired-key checkpoint without valid `cir/v1.1-issuance` evidence fails with `ERR_UNTRUSTED_CHECKPOINT`.

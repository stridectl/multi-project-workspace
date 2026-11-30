import { createHash, createHmac, timingSafeEqual, verify } from 'node:crypto'

/**
 * RFC 8785 JCS-compatible canonical JSON serializer for CIR-001 records and manifests.
 */
export function jcs(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return '[' + val.map(jcs).join(',') + ']'
  const keys = Object.keys(val).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + jcs(val[k])).join(',') + '}'
}

export function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex')
}

export function computeRecordSha256(rec) {
  const copy = { ...rec }
  delete copy.recordSha256
  return sha256Hex(jcs(copy))
}

/**
 * D2-R1: Complete hash-chain validation (genesis, contiguous version, link, and JCS hash).
 */
export function validateHashChain(records) {
  const sorted = [...records].sort((a, b) => a.version - b.version)
  if (sorted.length === 0 || sorted[0].version !== 1) return { ok: false, error: 'ERR_MISSING_GENESIS' }
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]
    if (computeRecordSha256(r) !== r.recordSha256) return { ok: false, error: 'ERR_HASH_MISMATCH' }
    if (r.version === 1 && (r.previousVersionHash !== null || r.supersedesId !== null)) {
      return { ok: false, error: 'ERR_INVALID_GENESIS' }
    }
    if (r.version > 1) {
      if (r.previousVersionHash === null) return { ok: false, error: 'ERR_INVALID_GENESIS' }
      if (r.supersedesId === null) return { ok: false, error: 'ERR_INVALID_SUPERSEDES' }
      const prev = sorted[i - 1]
      if (r.version === prev.version) return { ok: false, error: 'ERR_DUPLICATE_VERSION' }
      if (r.version !== prev.version + 1) return { ok: false, error: 'ERR_MISSING_VERSION' }
      if (r.previousVersionHash !== prev.recordSha256) return { ok: false, error: 'ERR_BROKEN_CHAIN' }
      if (r.supersedesId !== r.id) return { ok: false, error: 'ERR_INVALID_SUPERSEDES' }
    }
  }
  return { ok: true, head: sorted[sorted.length - 1] }
}

function proofPayload(record, fields) {
  return Object.fromEntries(fields.map((field) => [field, record[field]]))
}

function lookupTrustKey(registry, keyId) {
  const keys = registry?.keys ?? registry
  if (keys instanceof Map) return keys.get(keyId)
  if (Array.isArray(keys)) return keys.find((key) => key?.trustKeyId === keyId || key?.keyId === keyId || key?.id === keyId)
  return keys && typeof keys === 'object' ? keys[keyId] : undefined
}

function decodeProof(proof) {
  if (typeof proof !== 'string' || proof.length === 0) return null
  if (/^[0-9a-f]{64}$/i.test(proof)) return Buffer.from(proof, 'hex')
  if (!/^[A-Za-z0-9_-]+$/.test(proof)) return null
  const decoded = Buffer.from(proof, 'base64url')
  return decoded.length > 0 && decoded.toString('base64url') === proof ? decoded : null
}

function verifyTrustProof(payload, proof, key) {
  const signature = decodeProof(proof)
  if (!signature) return false
  const bytes = Buffer.from(jcs(payload), 'utf8')
  const hmacSecret = key?.hmacSecret ?? key?.secret
  if (hmacSecret !== undefined) {
    try {
      const digest = createHmac('sha256', hmacSecret).update(bytes).digest()
      return signature.length === digest.length && timingSafeEqual(signature, digest)
    } catch {
      return false
    }
  }
  const publicKey = key?.publicKey ?? key?.key
  if (!publicKey) return false
  try {
    return verify(key?.hashAlgorithm ?? null, bytes, publicKey, signature)
  } catch {
    return false
  }
}

function keyCanVerify(key, signedAt, historical = false) {
  if (!key || !['active', 'retired', 'revoked_compromised'].includes(key.status)) return false
  if (key.status === 'revoked_compromised') return false
  const signedTime = Date.parse(signedAt)
  const validFrom = Date.parse(key.validFrom)
  if (!Number.isFinite(signedTime) || !Number.isFinite(validFrom) || signedTime < validFrom) return false
  if (key.status === 'active') return true
  return historical && key.retiredAt && Number.isFinite(Date.parse(key.retiredAt)) &&
    signedTime < Date.parse(key.retiredAt)
}

const ANCHOR_FIELDS = ['anchorDomain', 'logicalId', 'expectedCheckpointSeq', 'expectedCheckpointSha256', 'anchorEpoch', 'trustKeyId']
const CHECKPOINT_FIELDS = ['checkpointDomain', 'logicalId', 'checkpointSeq', 'expectedHeadVersion', 'expectedHeadSha256', 'previousCheckpointSha256', 'signedAt', 'trustKeyId']
const ISSUANCE_FIELDS = ['issuanceDomain', 'logicalId', 'checkpointSeq', 'checkpointSha256', 'trustKeyId', 'signedAt', 'issuanceSequence', 'authorityKeyId']

function validateRetiredCheckpoint(checkpoint, key, registry) {
  const issuanceRecords = registry?.issuanceRecords || []
  if (!Array.isArray(issuanceRecords)) return false
  const issuance = issuanceRecords.find((record) =>
    record?.logicalId === checkpoint.logicalId &&
    record?.checkpointSeq === checkpoint.checkpointSeq &&
    record?.checkpointSha256 === checkpoint.checkpointSha256 &&
    record?.trustKeyId === checkpoint.trustKeyId &&
    record?.signedAt === checkpoint.signedAt
  )
  if (!issuance || issuance.issuanceDomain !== 'cir/v1.1-issuance' ||
      !Number.isSafeInteger(issuance.issuanceSequence) || issuance.issuanceSequence < 1 ||
      !keyCanVerify(key, checkpoint.signedAt, true) ||
      Date.parse(checkpoint.signedAt) >= Date.parse(key.retiredAt)) return false

  const authority = lookupTrustKey(registry, issuance.authorityKeyId)
  if (authority?.status !== 'active' || !keyCanVerify(authority, issuance.signedAt) || !verifyTrustProof(
    proofPayload(issuance, ISSUANCE_FIELDS),
    issuance.anchorAuthorityProof,
    authority
  )) return false

  const validSequences = issuanceRecords
    .filter((record) => record?.logicalId === checkpoint.logicalId)
    .map((record) => record.issuanceSequence)
  return validSequences.every(Number.isSafeInteger) &&
    validSequences.every((sequence, index) => index === 0 || sequence > validSequences[index - 1])
}

/**
 * CIR-001 D2-R1: Validate the current record chain against an independently anchored checkpoint log.
 * trustKeyRegistry may include mutable verifier state as `anchorStates`, keyed by logicalId.
 */
export function validateCurrentChain(id, records, checkpointLogForId, trustedLogHeadAnchor, trustKeyRegistry) {
  if (!Array.isArray(checkpointLogForId) || checkpointLogForId.length === 0) {
    return { ok: false, error: 'ERR_MISSING_HEAD_CHECKPOINT' }
  }
  if (!trustedLogHeadAnchor) return { ok: false, error: 'ERR_MISSING_HEAD_CHECKPOINT' }

  const anchor = trustedLogHeadAnchor
  if (anchor.anchorDomain !== 'cir/v1.1-anchor' || anchor.logicalId !== id ||
      !Number.isSafeInteger(anchor.expectedCheckpointSeq) || anchor.expectedCheckpointSeq < 1 ||
      !Number.isSafeInteger(anchor.anchorEpoch) || anchor.anchorEpoch < 1 ||
      !/^[0-9a-f]{64}$/.test(anchor.expectedCheckpointSha256 || '') ||
      anchor.anchorSha256 !== sha256Hex(jcs(Object.fromEntries(
        Object.entries(anchor).filter(([field]) => field !== 'anchorSha256')
      )))) {
    return { ok: false, error: 'ERR_UNTRUSTED_CHECKPOINT' }
  }
  const anchorKey = lookupTrustKey(trustKeyRegistry, anchor.trustKeyId)
  if (anchorKey?.status !== 'active' || !Number.isFinite(Date.parse(anchorKey.validFrom)) ||
      !verifyTrustProof(proofPayload(anchor, ANCHOR_FIELDS), anchor.trustProof, anchorKey)) {
    return { ok: false, error: 'ERR_UNTRUSTED_CHECKPOINT' }
  }

  const stateStore = trustKeyRegistry?.anchorStates
  if (trustKeyRegistry && Object.hasOwn(trustKeyRegistry, 'anchorStates') &&
      (!stateStore || typeof stateStore !== 'object' || Array.isArray(stateStore))) {
    return { ok: false, error: 'ERR_ANCHOR_STATE_UNTRUSTED' }
  }
  const prior = stateStore?.[id]
  if (prior !== undefined && (!prior || prior.logicalId !== id ||
      !Number.isSafeInteger(prior.highestAcceptedAnchorEpoch) ||
      !Number.isSafeInteger(prior.acceptedCheckpointSeq) ||
      !Number.isSafeInteger(prior.acceptedRegistryHeadVersion) ||
      !/^[0-9a-f]{64}$/.test(prior.acceptedAnchorSha256 || '') ||
      !/^[0-9a-f]{64}$/.test(prior.acceptedCheckpointSha256 || '') ||
      !/^[0-9a-f]{64}$/.test(prior.acceptedRegistryHeadSha256 || ''))) {
    return { ok: false, error: 'ERR_ANCHOR_STATE_UNTRUSTED' }
  }
  if (prior && (anchor.anchorEpoch < prior.highestAcceptedAnchorEpoch ||
      (anchor.anchorEpoch === prior.highestAcceptedAnchorEpoch &&
        anchor.anchorSha256 !== prior.acceptedAnchorSha256))) {
    return { ok: false, error: 'ERR_STALE_ANCHOR' }
  }

  if (checkpointLogForId.some((checkpoint) => !checkpoint || typeof checkpoint !== 'object')) {
    return { ok: false, error: 'ERR_UNTRUSTED_CHECKPOINT' }
  }
  const sortedCheckpoints = [...checkpointLogForId].sort((a, b) => a.checkpointSeq - b.checkpointSeq)
  if (sortedCheckpoints.length !== anchor.expectedCheckpointSeq) {
    return { ok: false, error: 'ERR_CHECKPOINT_ANCHOR_MISMATCH' }
  }
  for (let index = 0; index < sortedCheckpoints.length; index++) {
    const checkpoint = sortedCheckpoints[index]
    if (!checkpoint || checkpoint.logicalId !== id ||
        checkpoint.checkpointDomain !== 'cir/v1.1-checkpoint' ||
        checkpoint.checkpointSeq !== index + 1 ||
        !Number.isSafeInteger(checkpoint.expectedHeadVersion) || checkpoint.expectedHeadVersion < 1 ||
        !/^[0-9a-f]{64}$/.test(checkpoint.expectedHeadSha256 || '') ||
        (index === 0 ? checkpoint.previousCheckpointSha256 !== null :
          checkpoint.previousCheckpointSha256 !== sortedCheckpoints[index - 1].checkpointSha256) ||
        checkpoint.checkpointSha256 !== sha256Hex(jcs(Object.fromEntries(
          Object.entries(checkpoint).filter(([field]) => field !== 'checkpointSha256')
        )))) {
      return { ok: false, error: 'ERR_UNTRUSTED_CHECKPOINT' }
    }

    const checkpointKey = lookupTrustKey(trustKeyRegistry, checkpoint.trustKeyId)
    const isCurrent = index === sortedCheckpoints.length - 1
    const signedPayload = proofPayload(checkpoint, CHECKPOINT_FIELDS)
    const trusted = checkpointKey?.status === 'active'
      ? keyCanVerify(checkpointKey, checkpoint.signedAt) &&
        verifyTrustProof(signedPayload, checkpoint.trustProof, checkpointKey)
      : !isCurrent && checkpointKey?.status === 'retired' &&
        validateRetiredCheckpoint(checkpoint, checkpointKey, trustKeyRegistry) &&
        verifyTrustProof(signedPayload, checkpoint.trustProof, checkpointKey)
    if (!trusted) return { ok: false, error: 'ERR_UNTRUSTED_CHECKPOINT' }

    if (index > 0) {
      const previous = sortedCheckpoints[index - 1]
      if (checkpoint.expectedHeadVersion < previous.expectedHeadVersion ||
          (checkpoint.expectedHeadVersion === previous.expectedHeadVersion &&
            checkpoint.expectedHeadSha256 !== previous.expectedHeadSha256)) {
        return { ok: false, error: 'ERR_HEAD_CHECKPOINT_ROLLBACK' }
      }
    }
  }

  const latest = sortedCheckpoints[sortedCheckpoints.length - 1]
  if (latest.checkpointSeq !== anchor.expectedCheckpointSeq ||
      latest.checkpointSha256 !== anchor.expectedCheckpointSha256) {
    return { ok: false, error: 'ERR_CHECKPOINT_ANCHOR_MISMATCH' }
  }

  if (prior) {
    if (anchor.anchorEpoch === prior.highestAcceptedAnchorEpoch &&
        (latest.checkpointSeq !== prior.acceptedCheckpointSeq ||
          latest.checkpointSha256 !== prior.acceptedCheckpointSha256 ||
          latest.expectedHeadVersion !== prior.acceptedRegistryHeadVersion ||
          latest.expectedHeadSha256 !== prior.acceptedRegistryHeadSha256)) {
      return { ok: false, error: 'ERR_ANCHOR_STATE_UNTRUSTED' }
    }
    if (anchor.anchorEpoch > prior.highestAcceptedAnchorEpoch &&
        (latest.checkpointSeq < prior.acceptedCheckpointSeq ||
          (latest.checkpointSeq === prior.acceptedCheckpointSeq &&
            latest.checkpointSha256 !== prior.acceptedCheckpointSha256) ||
          latest.expectedHeadVersion < prior.acceptedRegistryHeadVersion ||
          (latest.expectedHeadVersion === prior.acceptedRegistryHeadVersion &&
            latest.expectedHeadSha256 !== prior.acceptedRegistryHeadSha256))) {
      return { ok: false, error: 'ERR_HEAD_CHECKPOINT_ROLLBACK' }
    }
  }

  if (!Array.isArray(records) || records.some((record) => record?.id !== id)) {
    return { ok: false, error: 'ERR_NOT_FOUND' }
  }
  const versions = records.map((record) => record.version)
  if (versions.some((version) => !Number.isSafeInteger(version) || version < 1)) {
    return { ok: false, error: 'ERR_INVALID_GENESIS' }
  }
  if (new Set(versions).size !== versions.length) {
    return { ok: false, error: 'ERR_DUPLICATE_VERSION' }
  }
  const chain = validateHashChain(records)
  if (!chain.ok) return chain
  if (chain.head.version !== latest.expectedHeadVersion ||
      chain.head.recordSha256 !== latest.expectedHeadSha256) {
    return { ok: false, error: 'ERR_HEAD_CHECKPOINT_MISMATCH' }
  }

  if (trustKeyRegistry && typeof trustKeyRegistry === 'object') {
    try {
      trustKeyRegistry.anchorStates = {
        ...(trustKeyRegistry.anchorStates || {}),
        [id]: {
          logicalId: id,
          highestAcceptedAnchorEpoch: anchor.anchorEpoch,
          acceptedAnchorSha256: anchor.anchorSha256,
          acceptedCheckpointSeq: latest.checkpointSeq,
          acceptedCheckpointSha256: latest.checkpointSha256,
          acceptedRegistryHeadVersion: latest.expectedHeadVersion,
          acceptedRegistryHeadSha256: latest.expectedHeadSha256
        }
      }
    } catch {
      return { ok: false, error: 'ERR_ANCHOR_STATE_UNTRUSTED' }
    }
  } else {
    return { ok: false, error: 'ERR_ANCHOR_STATE_UNTRUSTED' }
  }

  return { ok: true, head: chain.head, checkpoint: latest, anchor }
}

/**
 * D2 §4.1: Portable Unicode NFKC + case-folding + White_Space collapse.
 */
export function normalizeAlias(s) {
  if (typeof s !== 'string' || /[\uD800-\uDFFF]/.test(s)) throw new Error('ERR_INVALID_UNICODE')
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * D3 F11: Duplicate-free exact-permutation RenderProfile invariant.
 */
export function validateRenderProfile(profile) {
  const opt = profile?.optionalSections || []
  const prio = profile?.optionalSectionPriority || []
  if (new Set(opt).size !== opt.length || new Set(prio).size !== prio.length) {
    return { ok: false, error: 'ERR_INVALID_RENDER_PROFILE:duplicate_sections' }
  }
  if (opt.length !== prio.length || ![...opt].sort().every((v, i) => v === [...prio].sort()[i])) {
    return { ok: false, error: 'ERR_INVALID_RENDER_PROFILE:priority_permutation_mismatch' }
  }
  return { ok: true }
}

/**
 * D3 F12: explicitExclusions[] must never suppress mandatory constraints, blocking ambiguities, or open conflicts.
 */
export function validateExclusions(exclusions, mandatoryRefs) {
  const mandatoryKeys = new Set(mandatoryRefs.map((r) => `${r.kind}:${r.id}:${r.version ?? 'null'}`))
  for (const ex of exclusions) {
    if (mandatoryKeys.has(`${ex.kind}:${ex.id}:${ex.version ?? 'null'}`)) {
      return { ok: false, error: 'ERR_CONSTRAINT_COVERAGE_FAILED:forbidden_exclusion' }
    }
  }
  return { ok: true }
}

/**
 * D3 §6: Emit an immutable PromptRenderArtifact from validated inputs.
 */
export function buildPromptRenderArtifact({
  translationRef,
  adapterRef,
  recipientRole,
  renderProfileRef,
  taskContextSnapshotRef = null,
  renderedSegments,
  omittedOptionalSections = [],
  explicitExclusions = [],
  coverageRefs
}) {
  const promptText = renderedSegments.map((s) => s.text).join('\n\n')
  const promptSha256 = sha256Hex(promptText)
  const promptByteLength = Buffer.byteLength(promptText, 'utf8')
  const renderManifestSha256 = sha256Hex(jcs({
    translationRef,
    adapterRef,
    recipientRole,
    renderProfileRef,
    taskContextSnapshotRef,
    renderedSegments,
    omittedOptionalSections,
    explicitExclusions,
    coverageRefs,
    promptSha256
  }))
  const renderArtifactId = `RENDER-${translationRef.id}-v${translationRef.version}-${renderManifestSha256.slice(0, 12)}`
  const base = {
    schemaVersion: 'cir/v1.1-render',
    renderArtifactId,
    translationRef,
    adapterRef,
    renderProfileRef,
    taskContextSnapshotRef,
    recipientRole,
    renderedSegments,
    omittedOptionalSections,
    explicitExclusions,
    coverageRefs,
    promptText,
    promptSha256,
    promptByteLength,
    renderManifestSha256
  }
  return { ...base, renderArtifactSha256: sha256Hex(jcs(base)) }
}

/**
 * D2-R2: Fail-closed historical replay of a pinned translation.
 */
export function replayTranslation(translation, registry) {
  const raw = registry.rawInputs?.[translation.pinnedRefs.rawInputId]
  if (!raw) return { ok: false, error: 'ERR_REPLAY_RAW_INPUT_UNAVAILABLE' }
  if (sha256Hex(raw.rawText) !== translation.pinnedRefs.rawInputSha256) {
    return { ok: false, error: 'ERR_REPLAY_HASH_MISMATCH' }
  }
  const allRefs = [
    translation.pinnedRefs.interpretation,
    ...(translation.pinnedRefs.concepts || []),
    ...(translation.pinnedRefs.intents || []),
    ...(translation.pinnedRefs.reasons || [])
  ]
  for (const ref of allRefs) {
    const versions = registry.recordsById?.[ref.id] || []
    const exact = versions.find((r) => r.version === ref.version)
    if (!exact) {
      return { ok: false, error: 'ERR_REPLAY_PINNED_REF_FAILED', cause: 'missing_pinned_record', ref }
    }
    const prefix = validateHashChain(versions.filter((r) => r.version <= ref.version))
    if (!prefix.ok) {
      return { ok: false, error: 'ERR_REPLAY_PINNED_REF_FAILED', cause: prefix.error, ref }
    }
    if (exact.recordSha256 !== ref.recordSha256) {
      return { ok: false, error: 'ERR_REPLAY_PINNED_REF_FAILED', cause: 'pinned_hash_mismatch', ref }
    }
  }
  return { ok: true, translation }
}

/**
 * D1 §2.2: Guard epistemic promotions that require evidence or explicit authorization.
 */
export function validateEpistemicTransition(current, next, evidence) {
  const operatorConfirmed = next?.verificationState === 'operator_confirmed'
  if (current?.epistemicClass === 'hypothesis' && next?.epistemicClass === 'fact') {
    const hasEvidence = (Array.isArray(evidence) && evidence.length > 0) ||
      (typeof evidence === 'string' && evidence.trim().length > 0) ||
      (evidence !== null && typeof evidence === 'object' && Object.keys(evidence).length > 0)
    if (!hasEvidence) return { ok: false, error: 'ERR_EPISTEMIC_TRANSITION_REQUIRES_EMPIRICAL_EVIDENCE' }
    if (!operatorConfirmed) return { ok: false, error: 'ERR_EPISTEMIC_TRANSITION_REQUIRES_OPERATOR_CONFIRMATION' }
  }
  if (current?.epistemicClass === 'proposal' && next?.epistemicClass === 'decision') {
    const caseRefs = next.relationships?.caseRefs ?? next.caseRefs
    if ((!Array.isArray(caseRefs) || caseRefs.length === 0) && !operatorConfirmed) {
      return { ok: false, error: 'ERR_EPISTEMIC_TRANSITION_REQUIRES_CASE_REF_OR_CONFIRMATION' }
    }
  }
  return { ok: true }
}

/**
 * D1 §3.6: Create an immutable correction-provenance record for a pinned target.
 */
export function createSemanticDiscrepancy({
  targetRecord,
  rawInputId,
  rawInputSha256,
  discrepancyKind,
  operatorNote
}) {
  const discrepancyKinds = [
    'misinterpreted_term',
    'dropped_constraint',
    'unauthorized_scope',
    'conflicting_intent',
    'other'
  ]
  if (!targetRecord || typeof targetRecord.id !== 'string' || targetRecord.id.length === 0 ||
      !Number.isSafeInteger(targetRecord.version) || targetRecord.version < 1 ||
      typeof targetRecord.recordSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(targetRecord.recordSha256)) {
    throw new TypeError('ERR_INVALID_SEMANTIC_DISCREPANCY_TARGET')
  }
  if (typeof rawInputId !== 'string' || rawInputId.length === 0 ||
      typeof rawInputSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(rawInputSha256)) {
    throw new TypeError('ERR_INVALID_SEMANTIC_DISCREPANCY_RAW_INPUT')
  }
  if (!discrepancyKinds.includes(discrepancyKind)) {
    throw new TypeError('ERR_INVALID_SEMANTIC_DISCREPANCY_KIND')
  }
  if (typeof operatorNote !== 'string' || operatorNote.trim().length === 0) {
    throw new TypeError('ERR_INVALID_SEMANTIC_DISCREPANCY_OPERATOR_NOTE')
  }

  return {
    type: 'semantic_discrepancy',
    targetRecord: {
      id: targetRecord.id,
      version: targetRecord.version,
      recordSha256: targetRecord.recordSha256
    },
    rawInputId,
    rawInputSha256,
    discrepancyKind,
    operatorNote,
    proposedReplacement: null,
    resolutionState: 'open'
  }
}

/**
 * D2 §4.2 & §4.4: Deterministic alias resolution over active current concept versions.
 */
export function resolveByAlias(alias, concepts) {
  const key = normalizeAlias(alias)
  if (!key) return { ok: false, error: 'ERR_ALIAS_NOT_FOUND' }
  const active = (concepts || []).filter((c) => c.status !== 'deprecated' && c.status !== 'superseded')
  const matches = active.filter((c) => {
    const names = [c.name, ...(c.aliases || [])].map((n) => normalizeAlias(n))
    return names.includes(key)
  })
  matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version))
  if (matches.length === 0) return { ok: false, error: 'ERR_ALIAS_NOT_FOUND' }
  if (matches.length > 1) return { ok: true, resolutionState: 'ambiguous_alias', matches }
  return { ok: true, resolutionState: 'resolved', match: matches[0] }
}

/**
 * D2 §4.5: Conflict preservation & mechanical incompatibility check.
 */
export function detectOpenConflicts(interpretations) {
  const active = (interpretations || []).filter((i) => i.status !== 'deprecated' && i.status !== 'superseded')
  if (active.some((i) => i.conflictState === 'open')) return { hasOpenConflicts: true, reason: 'explicit_open_conflict' }
  if (active.length <= 1) return { hasOpenConflicts: false, reason: null }
  const sig = (i) => jcs({
    intents: [...new Set(i.extractedIntents || [])].sort(),
    constraints: [...new Set((i.constraints || []).map((c) => c.replace(/\s+/g, ' ').trim()))].sort(),
    blocking: [...new Set((i.ambiguities || []).filter((a) => a.blocking).map((a) => a.id))].sort()
  })
  const first = sig(active[0])
  for (let idx = 1; idx < active.length; idx++) {
    if (sig(active[idx]) !== first) return { hasOpenConflicts: true, reason: 'mechanically_incompatible' }
  }
  return { hasOpenConflicts: false, reason: null }
}

/**
 * D2 §4.3: Exact ID & preferVerified version selection.
 * verificationState === 'operator_confirmed' is the sole authoritative verification signal.
 */
export function resolveById(id, records, { version = null, preferVerified = false } = {}) {
  const matching = (records || []).filter((r) => r && r.id === id)
  if (matching.length === 0) return { ok: false, error: 'ERR_NOT_FOUND' }
  const chain = validateHashChain(matching)
  if (!chain.ok) return { ok: false, error: chain.error }

  if (version !== null && version !== undefined) {
    const exact = matching.find((r) => r.version === version)
    return exact ? { ok: true, record: exact, fallbackToUnverified: false } : { ok: false, error: 'ERR_NOT_FOUND' }
  }

  const active = matching
    .filter((r) => r.status !== 'deprecated' && r.status !== 'superseded')
    .sort((a, b) => b.version - a.version)
  if (active.length === 0) return { ok: false, error: 'ERR_NOT_FOUND' }

  if (preferVerified) {
    const verified = active.find((r) => r.verificationState === 'operator_confirmed')
    if (verified) return { ok: true, record: verified, fallbackToUnverified: false }
    return { ok: true, record: active[0], fallbackToUnverified: true }
  }
  return { ok: true, record: active[0], fallbackToUnverified: false }
}

/**
 * D3 §4: Deterministic role-projection into an immutable PromptRenderArtifact.
 * Fails closed on missing taskContext for local_dev/sibling, invalid RenderProfile, or forbidden exclusions.
 */
export function projectTranslationForRole(role, {
  translationRef,
  adapterRef,
  renderProfile,
  taskContextSnapshotRef = null,
  interpretation,
  intents = [],
  reasons = [],
  explicitExclusions = []
}) {
  if ((role === 'local_dev' || role === 'sibling') && !taskContextSnapshotRef) {
    return { ok: false, error: 'ERR_TASK_CONTEXT_REQUIRED' }
  }
  const profCheck = validateRenderProfile(renderProfile)
  if (!profCheck.ok) return profCheck

  const mandatoryRefs = []
  for (const intent of intents) {
    const constraints = Array.isArray(intent.constraints) ? intent.constraints : []
    constraints.forEach((_, idx) => {
      mandatoryRefs.push({ kind: 'intent', id: intent.id, version: intent.version, recordSha256: intent.recordSha256, fieldPath: `constraints[${idx}]` })
    })
  }
  const exCheck = validateExclusions(explicitExclusions, mandatoryRefs)
  if (!exCheck.ok) return exCheck

  const renderedSegments = [
    {
      segmentId: `${role}-intent-1`,
      order: 1,
      sectionKey: 'intent',
      contentClass: 'semantic_data',
      sourceRefs: mandatoryRefs.map(({ kind, id, version, recordSha256 }) => ({ kind, id, version, recordSha256 })),
      required: true,
      text: `Role=${role} | Interpretation=${interpretation.id}@v${interpretation.version} | Constraints=${mandatoryRefs.length}`
    }
  ]

  const artifact = buildPromptRenderArtifact({
    translationRef,
    adapterRef,
    recipientRole: role,
    renderProfileRef: { profileId: renderProfile.profileId, profileVersion: renderProfile.profileVersion, profileSha256: renderProfile.profileSha256 },
    taskContextSnapshotRef,
    renderedSegments,
    omittedOptionalSections: [],
    explicitExclusions,
    coverageRefs: {
      preservedConstraintRefs: mandatoryRefs,
      preservedNonGoalRefs: [],
      carriedOpenConflictRefs: [],
      preservedRationaleRefs: reasons.map((r) => ({ kind: 'reason', id: r.id, version: r.version, recordSha256: r.recordSha256 })),
      carriedBlockingAmbiguityRefs: [],
      carriedNonBlockingAmbiguityRefs: []
    }
  })
  return { ok: true, artifact }
}

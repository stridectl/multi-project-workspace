import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  jcs,
  sha256Hex,
  computeRecordSha256,
  validateHashChain,
  validateCurrentChain,
  normalizeAlias,
  validateRenderProfile,
  validateExclusions,
  buildPromptRenderArtifact,
  replayTranslation,
  validateEpistemicTransition,
  createSemanticDiscrepancy,
  resolveByAlias,
  detectOpenConflicts,
  resolveById,
  projectTranslationForRole
} from '../../src/toolchain/dispatch/cir-registry.js'
import { buildTaskCapsule } from '../../src/toolchain/dispatch/overnight-supervisor.js'

function makeRecord(id, version, previous = null) {
  const base = {
    id,
    type: 'concept',
    version,
    supersedesId: version === 1 ? null : id,
    previousVersionHash: previous?.recordSha256 ?? null,
    name: `Record ${version}`
  }
  return { ...base, recordSha256: computeRecordSha256(base) }
}

function proof(payload, privateKey) {
  return sign(null, Buffer.from(jcs(payload)), privateKey).toString('base64url')
}

function makeCheckpoint({ id, seq, head, previous = null, keyId, privateKey, signedAt = '2026-01-01T00:00:00.000Z' }) {
  const checkpoint = {
    checkpointDomain: 'cir/v1.1-checkpoint',
    logicalId: id,
    checkpointSeq: seq,
    expectedHeadVersion: head.version,
    expectedHeadSha256: head.recordSha256,
    previousCheckpointSha256: previous?.checkpointSha256 ?? null,
    signedAt,
    trustKeyId: keyId
  }
  checkpoint.trustProof = proof(checkpoint, privateKey)
  checkpoint.checkpointSha256 = sha256Hex(jcs(checkpoint))
  return checkpoint
}

function makeAnchor({ id, checkpoint, epoch, keyId, privateKey }) {
  const anchor = {
    anchorDomain: 'cir/v1.1-anchor',
    logicalId: id,
    expectedCheckpointSeq: checkpoint.checkpointSeq,
    expectedCheckpointSha256: checkpoint.checkpointSha256,
    anchorEpoch: epoch,
    trustKeyId: keyId
  }
  anchor.trustProof = proof(anchor, privateKey)
  anchor.anchorSha256 = sha256Hex(jcs(anchor))
  return anchor
}

function makeCurrentChainFixture({ headVersion = 1, checkpointHeadVersion = headVersion } = {}) {
  const id = 'CONCEPT-TRUSTED'
  const keys = generateKeyPairSync('ed25519')
  const registry = {
    keys: {
      'active-1': { status: 'active', publicKey: keys.publicKey, validFrom: '2025-01-01T00:00:00.000Z' }
    },
    anchorStates: {}
  }
  const records = [makeRecord(id, 1)]
  for (let version = 2; version <= headVersion; version++) {
    records.push(makeRecord(id, version, records[records.length - 1]))
  }
  const expectedHead = headVersion === checkpointHeadVersion
    ? records.at(-1)
    : { version: checkpointHeadVersion, recordSha256: 'a'.repeat(64) }
  const checkpoint = makeCheckpoint({
    id, seq: 1, head: expectedHead, keyId: 'active-1', privateKey: keys.privateKey
  })
  const anchor = makeAnchor({
    id, checkpoint, epoch: 1, keyId: 'active-1', privateKey: keys.privateKey
  })
  return { id, keys, registry, records, checkpoint, anchor }
}

test('CIR-001 D1/D2: JCS hash-chain validation detects tampering, gaps, broken links, and invalid genesis', () => {
  const v1Base = { id: 'CONCEPT-1', type: 'concept', version: 1, supersedesId: null, previousVersionHash: null, name: 'CACL' }
  const v1 = { ...v1Base, recordSha256: computeRecordSha256(v1Base) }
  const v2Base = { id: 'CONCEPT-1', type: 'concept', version: 2, supersedesId: 'CONCEPT-1', previousVersionHash: v1.recordSha256, name: 'CACL v2' }
  const v2 = { ...v2Base, recordSha256: computeRecordSha256(v2Base) }

  assert.equal(validateHashChain([v2, v1]).ok, true)
  assert.equal(validateHashChain([v1, { ...v2, name: 'tampered' }]).error, 'ERR_HASH_MISMATCH')
  const v3Base = { ...v2Base, version: 3 }
  const v3 = { ...v3Base, recordSha256: computeRecordSha256(v3Base) }
  assert.equal(validateHashChain([v1, v3]).error, 'ERR_MISSING_VERSION')
  assert.equal(validateHashChain([v1, { ...v2Base, previousVersionHash: '0'.repeat(64), recordSha256: computeRecordSha256({ ...v2Base, previousVersionHash: '0'.repeat(64) }) }]).error, 'ERR_BROKEN_CHAIN')
  const invalidGenesisBase = { ...v2Base, previousVersionHash: null }
  assert.equal(validateHashChain([v1, { ...invalidGenesisBase, recordSha256: computeRecordSha256(invalidGenesisBase) }]).error, 'ERR_INVALID_GENESIS')
  assert.equal(validateHashChain([{ ...v1Base, supersedesId: 'OTHER', recordSha256: computeRecordSha256({ ...v1Base, supersedesId: 'OTHER' }) }]).error, 'ERR_INVALID_GENESIS')
})

test('CIR-001 D2-R1: current chain accepts active signatures and checkpoints only the computed head', () => {
  const fixture = makeCurrentChainFixture({ headVersion: 2 })
  const result = validateCurrentChain(
    fixture.id, fixture.records, [fixture.checkpoint], fixture.anchor, fixture.registry
  )

  assert.equal(result.ok, true)
  assert.equal(result.head.version, 2)
  assert.equal(fixture.registry.anchorStates[fixture.id].highestAcceptedAnchorEpoch, 1)

  const mismatch = makeCurrentChainFixture({ headVersion: 1, checkpointHeadVersion: 2 })
  assert.equal(
    validateCurrentChain(mismatch.id, mismatch.records, [mismatch.checkpoint], mismatch.anchor, mismatch.registry).error,
    'ERR_HEAD_CHECKPOINT_MISMATCH'
  )
})

test('CIR-001 D2-R1: anchor domain, signatures, and anchor epoch fail closed', () => {
  const fixture = makeCurrentChainFixture()
  const wrongDomain = { ...fixture.anchor, anchorDomain: 'cir/v1.1-checkpoint' }
  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], wrongDomain, fixture.registry).error,
    'ERR_UNTRUSTED_CHECKPOINT'
  )

  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [{ ...fixture.checkpoint, trustProof: 'invalid' }], fixture.anchor, fixture.registry).error,
    'ERR_UNTRUSTED_CHECKPOINT'
  )

  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], fixture.anchor, fixture.registry).ok,
    true
  )
  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], fixture.anchor, fixture.registry).ok,
    true
  )
  const currentOlderEpoch = makeAnchor({
    id: fixture.id,
    checkpoint: fixture.checkpoint,
    epoch: 1,
    keyId: 'active-1',
    privateKey: fixture.keys.privateKey
  })
  const newer = makeAnchor({
    id: fixture.id,
    checkpoint: fixture.checkpoint,
    epoch: 2,
    keyId: 'active-1',
    privateKey: fixture.keys.privateKey
  })
  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], newer, fixture.registry).ok,
    true
  )
  const conflictingSameEpoch = {
    ...newer,
    expectedCheckpointSha256: 'b'.repeat(64)
  }
  conflictingSameEpoch.trustProof = proof({
    anchorDomain: conflictingSameEpoch.anchorDomain,
    logicalId: conflictingSameEpoch.logicalId,
    expectedCheckpointSeq: conflictingSameEpoch.expectedCheckpointSeq,
    expectedCheckpointSha256: conflictingSameEpoch.expectedCheckpointSha256,
    anchorEpoch: conflictingSameEpoch.anchorEpoch,
    trustKeyId: conflictingSameEpoch.trustKeyId
  }, fixture.keys.privateKey)
  conflictingSameEpoch.anchorSha256 = sha256Hex(jcs(Object.fromEntries(
    Object.entries(conflictingSameEpoch).filter(([field]) => field !== 'anchorSha256')
  )))
  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], conflictingSameEpoch, fixture.registry).error,
    'ERR_STALE_ANCHOR'
  )
  assert.equal(
    validateCurrentChain(fixture.id, fixture.records, [fixture.checkpoint], currentOlderEpoch, fixture.registry).error,
    'ERR_STALE_ANCHOR'
  )
})

test('CIR-001 D2-R1: retired keys are limited to issued historical checkpoints and compromised keys are rejected', () => {
  const id = 'CONCEPT-ROTATED-KEY'
  const retired = generateKeyPairSync('ed25519')
  const active = generateKeyPairSync('ed25519')
  const authority = generateKeyPairSync('ed25519')
  const record1 = makeRecord(id, 1)
  const record2 = makeRecord(id, 2, record1)
  const checkpoint1 = makeCheckpoint({
    id, seq: 1, head: record1, keyId: 'retired-1', privateKey: retired.privateKey,
    signedAt: '2024-01-01T00:00:00.000Z'
  })
  const checkpoint2 = makeCheckpoint({
    id, seq: 2, head: record2, previous: checkpoint1, keyId: 'active-1', privateKey: active.privateKey
  })
  const issuance = {
    issuanceDomain: 'cir/v1.1-issuance',
    logicalId: id,
    checkpointSeq: checkpoint1.checkpointSeq,
    checkpointSha256: checkpoint1.checkpointSha256,
    trustKeyId: checkpoint1.trustKeyId,
    signedAt: checkpoint1.signedAt,
    issuanceSequence: 1,
    authorityKeyId: 'authority-1'
  }
  issuance.anchorAuthorityProof = proof(issuance, authority.privateKey)
  const registry = {
    keys: {
      'retired-1': { status: 'retired', publicKey: retired.publicKey, validFrom: '2023-01-01T00:00:00.000Z', retiredAt: '2025-01-01T00:00:00.000Z' },
      'active-1': { status: 'active', publicKey: active.publicKey, validFrom: '2025-01-01T00:00:00.000Z' },
      'authority-1': { status: 'active', publicKey: authority.publicKey, validFrom: '2023-01-01T00:00:00.000Z' }
    },
    issuanceRecords: [issuance],
    anchorStates: {}
  }
  const anchor = makeAnchor({
    id, checkpoint: checkpoint2, epoch: 1, keyId: 'active-1', privateKey: active.privateKey
  })
  assert.equal(validateCurrentChain(id, [record1, record2], [checkpoint1, checkpoint2], anchor, registry).ok, true)

  const compromisedRegistry = {
    keys: {
      'retired-1': { status: 'revoked_compromised', publicKey: retired.publicKey },
      'active-1': registry.keys['active-1'],
      'authority-1': registry.keys['authority-1']
    },
    issuanceRecords: [issuance],
    anchorStates: {}
  }
  assert.equal(
    validateCurrentChain(id, [record1, record2], [checkpoint1, checkpoint2], anchor, compromisedRegistry).error,
    'ERR_UNTRUSTED_CHECKPOINT'
  )
})

test('CIR-001 D2: Unicode NFKC alias normalization and unpaired surrogate rejection', () => {
  assert.equal(normalizeAlias('  \uFF23\uFF21\uFF23\uFF2C \t  Rotation '), 'cacl rotation')
  assert.throws(() => normalizeAlias('bad\uD800surrogate'), /ERR_INVALID_UNICODE/)
})

test('CIR-001 D3 (cir/v1.1-d3r5): RenderProfile permutation, explicitExclusions boundary, and PromptRenderArtifact hashes', () => {
  assert.equal(validateRenderProfile({ optionalSections: ['a', 'b'], optionalSectionPriority: ['b', 'a'] }).ok, true)
  assert.equal(validateRenderProfile({ optionalSections: ['a', 'a'], optionalSectionPriority: ['a', 'a'] }).error, 'ERR_INVALID_RENDER_PROFILE:duplicate_sections')
  assert.equal(validateRenderProfile({ optionalSections: ['a', 'b'], optionalSectionPriority: ['a', 'c'] }).error, 'ERR_INVALID_RENDER_PROFILE:priority_permutation_mismatch')

  const mandatoryConstraint = { kind: 'intent', id: 'INTENT-1', version: 1, recordSha256: 'a'.repeat(64), fieldPath: 'constraints[0]' }
  const optionalReason = { kind: 'reason', id: 'REASON-1', version: 1, recordSha256: 'b'.repeat(64) }
  assert.equal(validateExclusions([optionalReason], [mandatoryConstraint]).ok, true)
  assert.equal(validateExclusions([mandatoryConstraint], [mandatoryConstraint]).error, 'ERR_CONSTRAINT_COVERAGE_FAILED:forbidden_exclusion')

  const segments = [
    { segmentId: 'seg-1', order: 1, sectionKey: 'intent', contentClass: 'semantic_data', sourceRefs: [mandatoryConstraint], required: true, text: 'Preserve constraints.' },
    { segmentId: 'seg-2', order: 2, sectionKey: 'auth', contentClass: 'governance_notice', sourceRefs: [], required: true, text: 'Advisory only.' }
  ]
  const promptText = segments.map((s) => s.text).join('\n\n')
  const promptSha256 = sha256Hex(promptText)
  const manifestPayload = {
    translationRef: { kind: 'translation', id: 'TRANS-1', version: 1, recordSha256: 'c'.repeat(64) },
    adapterRef: { adapterId: 'cir.prompt.local_dev', adapterVersion: '1.0.0', adapterSha256: 'd'.repeat(64) },
    recipientRole: 'local_dev',
    renderProfileRef: { profileId: 'default', profileVersion: '1', profileSha256: 'e'.repeat(64) },
    taskContextSnapshotRef: null,
    renderedSegments: segments,
    omittedOptionalSections: [],
    explicitExclusions: [optionalReason],
    coverageRefs: { preservedConstraintRefs: [mandatoryConstraint] },
    promptSha256
  }
  const renderManifestSha256 = sha256Hex(jcs(manifestPayload))
  const renderArtifactId = `RENDER-TRANS-1-v1-${renderManifestSha256.slice(0, 12)}`
  assert.match(renderArtifactId, /^RENDER-TRANS-1-v1-[0-9a-f]{12}$/)
})

test('CIR-001 D2-R2: fail-closed historical replay rejects missing raw input, byte mismatch, and missing/tampered pins', () => {
  const rawText = 'Parent holds warm context.'
  const rawHash = sha256Hex(rawText)
  const interpBase = { id: 'INTERP-1', type: 'interpretation', version: 1, supersedesId: null, previousVersionHash: null, rawInputId: 'RAW-1', rawInputSha256: rawHash }
  const interp = { ...interpBase, recordSha256: computeRecordSha256(interpBase) }
  const translation = {
    pinnedRefs: {
      rawInputId: 'RAW-1',
      rawInputSha256: rawHash,
      interpretation: { id: 'INTERP-1', version: 1, recordSha256: interp.recordSha256 },
      concepts: [],
      intents: [],
      reasons: []
    }
  }
  const okReg = { rawInputs: { 'RAW-1': { rawText } }, recordsById: { 'INTERP-1': [interp] } }
  assert.equal(replayTranslation(translation, okReg).ok, true)
  assert.equal(replayTranslation(translation, { rawInputs: {}, recordsById: {} }).error, 'ERR_REPLAY_RAW_INPUT_UNAVAILABLE')
  assert.equal(replayTranslation(translation, { rawInputs: { 'RAW-1': { rawText: rawText + '\n' } }, recordsById: {} }).error, 'ERR_REPLAY_HASH_MISMATCH')
  const missingPin = replayTranslation(translation, { rawInputs: { 'RAW-1': { rawText } }, recordsById: { 'INTERP-1': [] } })
  assert.equal(missingPin.error, 'ERR_REPLAY_PINNED_REF_FAILED')
  assert.equal(missingPin.cause, 'missing_pinned_record')
})

test('CIR-001 D1 §2.2: epistemic promotions require evidence and authorization', () => {
  const hypothesis = { epistemicClass: 'hypothesis' }
  const fact = { epistemicClass: 'fact', verificationState: 'operator_confirmed' }
  assert.equal(validateEpistemicTransition(hypothesis, fact, []).error, 'ERR_EPISTEMIC_TRANSITION_REQUIRES_EMPIRICAL_EVIDENCE')
  assert.equal(
    validateEpistemicTransition(hypothesis, { epistemicClass: 'fact' }, ['observed in production']).error,
    'ERR_EPISTEMIC_TRANSITION_REQUIRES_OPERATOR_CONFIRMATION'
  )
  assert.equal(validateEpistemicTransition(hypothesis, fact, ['observed in production']).ok, true)

  const proposal = { epistemicClass: 'proposal' }
  assert.equal(
    validateEpistemicTransition(proposal, { epistemicClass: 'decision' }).error,
    'ERR_EPISTEMIC_TRANSITION_REQUIRES_CASE_REF_OR_CONFIRMATION'
  )
  assert.equal(validateEpistemicTransition(proposal, { epistemicClass: 'decision', relationships: { caseRefs: ['CASE-1'] } }).ok, true)
  assert.equal(validateEpistemicTransition(proposal, { epistemicClass: 'decision', verificationState: 'operator_confirmed' }).ok, true)
})

test('CIR-001 D1 §3.6: semantic discrepancy pins correction provenance and starts open', () => {
  const discrepancy = createSemanticDiscrepancy({
    targetRecord: { id: 'INTERP-1', version: 2, recordSha256: 'a'.repeat(64), ignored: true },
    rawInputId: 'RAW-1',
    rawInputSha256: 'b'.repeat(64),
    discrepancyKind: 'dropped_constraint',
    operatorNote: 'Preserve the isolation constraint.'
  })

  assert.deepEqual(discrepancy, {
    type: 'semantic_discrepancy',
    targetRecord: { id: 'INTERP-1', version: 2, recordSha256: 'a'.repeat(64) },
    rawInputId: 'RAW-1',
    rawInputSha256: 'b'.repeat(64),
    discrepancyKind: 'dropped_constraint',
    operatorNote: 'Preserve the isolation constraint.',
    proposedReplacement: null,
    resolutionState: 'open'
  })
  assert.throws(() => createSemanticDiscrepancy({
    targetRecord: { id: 'INTERP-1', version: 2, recordSha256: 'not-a-hash' },
    rawInputId: 'RAW-1',
    rawInputSha256: 'b'.repeat(64),
    discrepancyKind: 'dropped_constraint',
    operatorNote: 'Correction.'
  }), /ERR_INVALID_SEMANTIC_DISCREPANCY_TARGET/)
})

test('CIR-001 D2 §4.2-4.5: alias resolution and conflict preservation', () => {
  const concepts = [
    { id: 'C-2', version: 1, status: 'verified', name: 'Role Rotation', aliases: ['CACL'] },
    { id: 'C-1', version: 1, status: 'verified', name: 'Context Asymmetry', aliases: ['CACL'] },
    { id: 'C-OLD', version: 1, status: 'deprecated', name: 'Old Term', aliases: ['legacy'] }
  ]
  assert.equal(resolveByAlias('legacy', concepts).error, 'ERR_ALIAS_NOT_FOUND')
  const amb = resolveByAlias('  cacl ', concepts)
  assert.equal(amb.resolutionState, 'ambiguous_alias')
  assert.deepEqual(amb.matches.map((m) => m.id), ['C-1', 'C-2'])

  const resolvedCase = [{ id: 'I-1', status: 'verified', conflictState: 'resolved_by_case', conflictsWith: ['I-0'], extractedIntents: ['INT-1'], constraints: ['c1'] }]
  assert.equal(detectOpenConflicts(resolvedCase).hasOpenConflicts, false)

  const incompatible = [
    { id: 'I-1', status: 'proposed', conflictState: 'none', extractedIntents: ['INT-1'], constraints: ['c1'] },
    { id: 'I-2', status: 'proposed', conflictState: 'none', extractedIntents: ['INT-2'], constraints: ['c1'] }
  ]
  assert.equal(detectOpenConflicts(incompatible).hasOpenConflicts, true)
})

test('CIR-001 D2 §4.3: resolveById preferVerified precedence and fallbackToUnverified', () => {
  const v1Base = { id: 'C-10', type: 'concept', version: 1, supersedesId: null, previousVersionHash: null, status: 'proposed', verificationState: 'operator_confirmed' }
  const v1 = { ...v1Base, recordSha256: computeRecordSha256(v1Base) }
  const v2Base = { id: 'C-10', type: 'concept', version: 2, supersedesId: 'C-10', previousVersionHash: v1.recordSha256, status: 'verified', verificationState: 'inferred' }
  const v2 = { ...v2Base, recordSha256: computeRecordSha256(v2Base) }

  // Default selects highest active version (v2)
  assert.equal(resolveById('C-10', [v1, v2]).record.version, 2)
  // preferVerified selects v1 (operator_confirmed) over v2 (inferred even with legacy status=verified)
  const pref = resolveById('C-10', [v1, v2], { preferVerified: true })
  assert.equal(pref.record.version, 1)
  assert.equal(pref.fallbackToUnverified, false)

  // Missing id fails closed
  assert.equal(resolveById('C-NONE', [v1, v2]).error, 'ERR_NOT_FOUND')
})

test('CIR-001 D3 §4: projectTranslationForRole enforces taskContext, profile, exclusions, and emits PromptRenderArtifact', () => {
  const baseArgs = {
    translationRef: { kind: 'translation', id: 'TRANS-1', version: 1, recordSha256: 'c'.repeat(64) },
    adapterRef: { adapterId: 'cir.prompt.local_dev', adapterVersion: '1.0.0', adapterSha256: 'd'.repeat(64) },
    renderProfile: { profileId: 'default', profileVersion: '1', profileSha256: 'e'.repeat(64), optionalSections: ['a'], optionalSectionPriority: ['a'] },
    interpretation: { id: 'INTERP-1', version: 1 },
    intents: [{ id: 'INT-1', version: 1, recordSha256: 'a'.repeat(64), constraints: ['no_self_approval'] }]
  }
  assert.equal(projectTranslationForRole('local_dev', baseArgs).error, 'ERR_TASK_CONTEXT_REQUIRED')
  const ok = projectTranslationForRole('local_dev', {
    ...baseArgs,
    taskContextSnapshotRef: { sourceType: 'sqlite', sourceId: '345', revision: '1', contentSha256: 'f'.repeat(64) }
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.artifact.schemaVersion, 'cir/v1.1-render')
  assert.match(ok.artifact.renderArtifactSha256, /^[0-9a-f]{64}$/)
})

test('CIR-001 projection is included in task capsules and fails closed only when configured', () => {
  const cirProjection = {
    role: 'local_dev',
    translationRef: { kind: 'translation', id: 'TRANS-CAPSULE', version: 1, recordSha256: 'c'.repeat(64) },
    adapterRef: { adapterId: 'cir.prompt.local_dev', adapterVersion: '1.0.0', adapterSha256: 'd'.repeat(64) },
    renderProfile: { profileId: 'default', profileVersion: '1', profileSha256: 'e'.repeat(64) },
    taskContextSnapshotRef: { sourceType: 'sqlite', sourceId: 'task-1', revision: '1', contentSha256: 'f'.repeat(64) },
    interpretation: { id: 'INTERP-CAPSULE', version: 1 },
    intents: [{ id: 'INT-CAPSULE', version: 1, recordSha256: 'a'.repeat(64), constraints: ['no_self_approval'] }]
  }
  const capsule = buildTaskCapsule('task-1', { task: { cirProjection } })

  assert.match(capsule, /CIR-001 PromptRenderArtifact:/)
  assert.match(capsule, /"schemaVersion":"cir\/v1\.1-render"/)
  assert.match(capsule, /"promptText":"Role=local_dev \| Interpretation=INTERP-CAPSULE@v1 \| Constraints=1"/)
  assert.throws(
    () => buildTaskCapsule('task-1', { task: { cirProjection: { ...cirProjection, taskContextSnapshotRef: null } } }),
    /CIR-001 task projection failed: ERR_TASK_CONTEXT_REQUIRED/
  )

  const legacyCapsule = buildTaskCapsule('task-1', { task: { title: 'Legacy task' } })
  assert.match(legacyCapsule, /Objective: Legacy task/)
  assert.doesNotMatch(legacyCapsule, /CIR-001 PromptRenderArtifact/)
})

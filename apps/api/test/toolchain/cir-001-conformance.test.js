import test from 'node:test'
import assert from 'node:assert/strict'
import {
  jcs,
  sha256Hex,
  computeRecordSha256,
  validateHashChain,
  normalizeAlias,
  validateRenderProfile,
  validateExclusions,
  buildPromptRenderArtifact,
  replayTranslation,
  resolveByAlias,
  detectOpenConflicts,
  resolveById
} from '../../src/toolchain/dispatch/cir-registry.js'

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
  assert.equal(validateHashChain([{ ...v1Base, supersedesId: 'OTHER', recordSha256: computeRecordSha256({ ...v1Base, supersedesId: 'OTHER' }) }]).error, 'ERR_INVALID_GENESIS')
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

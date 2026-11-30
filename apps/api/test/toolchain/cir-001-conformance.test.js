import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

/** Minimal RFC 8785 JCS-compatible canonical JSON serializer for test fixtures. */
function jcs(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return '[' + val.map(jcs).join(',') + ']'
  const keys = Object.keys(val).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + jcs(val[k])).join(',') + '}'
}

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex')
}

function computeRecordSha256(rec) {
  const copy = { ...rec }
  delete copy.recordSha256
  return sha256Hex(jcs(copy))
}

function validateHashChain(records) {
  const sorted = [...records].sort((a, b) => a.version - b.version)
  if (sorted.length === 0 || sorted[0].version !== 1) return { ok: false, error: 'ERR_MISSING_GENESIS' }
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]
    if (computeRecordSha256(r) !== r.recordSha256) return { ok: false, error: 'ERR_HASH_MISMATCH' }
    if (r.version === 1 && (r.previousVersionHash !== null || r.supersedesId !== null)) {
      return { ok: false, error: 'ERR_INVALID_GENESIS' }
    }
    if (r.version > 1) {
      const prev = sorted[i - 1]
      if (r.version === prev.version) return { ok: false, error: 'ERR_DUPLICATE_VERSION' }
      if (r.version !== prev.version + 1) return { ok: false, error: 'ERR_MISSING_VERSION' }
      if (r.previousVersionHash !== prev.recordSha256) return { ok: false, error: 'ERR_BROKEN_CHAIN' }
      if (r.supersedesId !== r.id) return { ok: false, error: 'ERR_INVALID_SUPERSEDES' }
    }
  }
  return { ok: true, head: sorted[sorted.length - 1] }
}

function normalizeAlias(s) {
  if (typeof s !== 'string' || /[\uD800-\uDFFF]/.test(s)) throw new Error('ERR_INVALID_UNICODE')
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function validateRenderProfile(profile) {
  const opt = profile.optionalSections || []
  const prio = profile.optionalSectionPriority || []
  if (new Set(opt).size !== opt.length || new Set(prio).size !== prio.length) {
    return { ok: false, error: 'ERR_INVALID_RENDER_PROFILE:duplicate_sections' }
  }
  if (opt.length !== prio.length || ![...opt].sort().every((v, i) => v === [...prio].sort()[i])) {
    return { ok: false, error: 'ERR_INVALID_RENDER_PROFILE:priority_permutation_mismatch' }
  }
  return { ok: true }
}

function validateExclusions(exclusions, mandatoryRefs) {
  const mandatoryKeys = new Set(mandatoryRefs.map((r) => `${r.kind}:${r.id}:${r.version ?? 'null'}`))
  for (const ex of exclusions) {
    if (mandatoryKeys.has(`${ex.kind}:${ex.id}:${ex.version ?? 'null'}`)) {
      return { ok: false, error: 'ERR_CONSTRAINT_COVERAGE_FAILED:forbidden_exclusion' }
    }
  }
  return { ok: true }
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

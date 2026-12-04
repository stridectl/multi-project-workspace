/**
 * F4-LIVE-MIGRATION-REVIEW-001 (v1.3 + CP-1 v0.8) — Dual-Path State-Root Resolver.
 *
 * Draft implementation for CP-1 diff & test inspection only (not activated).
 * Enforces:
 *   - E1: No raw filesystem paths returned by writeDualAtomic() or writeCutoverMarkerAtomic().
 *   - E2: Pre-commit AND post-commit pinned-parent (dev, ino) verification:
 *         * Pre-commit detachment aborts cleanly (parent_dir_changed_before_commit, retry_safe: true, no commit).
 *         * Post-commit detachment throws commit_uncertain_parent_detached with structured recovery metadata
 *           (commit_state: 'commit_uncertain', retry_safe: false, pinned_dir_dev, pinned_dir_ino, recovery_action).
 *   - E3: Zero test hooks or __TEST_ONLY__ exports in the production module.
 *   - E4: Descriptor-anchored buildSqliteManifestEntry() under trusted roots.
 *   - D1/D2/C1-R/B1-B4: Reflect.ownKeys() immutable snapshot, descriptor-anchored ops, trusted witnessRoot.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, relative } from 'node:path'

export const CUTOVER_MARKER_REL = 'active/.migration-cutover-v1.json'
export const DEFAULT_WITNESS_REL = 'cutover-commit-witness.json'
export const DEFAULT_JOURNAL_REL = 'migration-journal.jsonl'
export const CUTOVER_SCHEMA_VERSION = '1.0.0'
export const BASELINE_ABSENT_SENTINEL = '__ABSENT__'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_RE = /^[a-f0-9]{64}$/
const FORBIDDEN_MANIFEST_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const MILESTONE_STAGES = Object.freeze(['planned', 'cp2_snapshot_completed', 'cp2_snapshot_verified'])
const MILESTONE_STAGE_SET = new Set(MILESTONE_STAGES)
const DIAGNOSTIC_STAGES = new Set(['reconciliation_blocked'])
const WRITE_ATTEMPT_STAGES = new Set(['attempted', 'committed', 'failed_pre_commit', 'commit_uncertain', 'reconciled'])

export class ResolverError extends Error {
  constructor(code, message, details = {}) {
    super(message || code)
    this.name = 'ResolverError'
    this.code = code
    this.details = details
  }
}

export function assertSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new ResolverError('path_traversal_rejected', 'Relative path must be a non-empty string')
  }
  if (isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new ResolverError('path_traversal_rejected', `Absolute path rejected: ${relPath}`)
  }
  const parts = relPath.split(/[\\/]+/)
  if (parts.some((p) => p === '..' || p === '.' || p === '')) {
    throw new ResolverError('path_traversal_rejected', `Traversal segment rejected: ${relPath}`)
  }
  return parts
}

export function normalizeBaselineManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ResolverError('invalid_baseline_manifest', 'Baseline manifest must be a plain object')
  }
  const proto = Object.getPrototypeOf(manifest)
  if (proto !== Object.prototype && proto !== null) {
    throw new ResolverError('invalid_baseline_manifest', 'Baseline manifest must have null or Object.prototype')
  }

  const ownKeys = Reflect.ownKeys(manifest)
  const snapshot = Object.create(null)
  const sortedKeys = []

  for (const key of ownKeys) {
    if (typeof key !== 'string') {
      throw new ResolverError('invalid_baseline_manifest', 'Symbol keys are forbidden in baseline manifest')
    }
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
      throw new ResolverError('invalid_baseline_manifest', `Forbidden manifest key rejected: ${key}`, { key })
    }
    const desc = Object.getOwnPropertyDescriptor(manifest, key)
    if (!desc || !desc.enumerable || 'get' in desc || 'set' in desc || !('value' in desc)) {
      throw new ResolverError(
        'invalid_baseline_manifest',
        `Non-enumerable or accessor property rejected in baseline manifest: ${key}`,
        { key }
      )
    }
    assertSafeRelativePath(key)
    const val = desc.value
    if (val !== BASELINE_ABSENT_SENTINEL && (typeof val !== 'string' || !SHA256_RE.test(val))) {
      throw new ResolverError('invalid_baseline_manifest', `Invalid manifest value for ${key}`, { key })
    }
    snapshot[key] = val
    sortedKeys.push(key)
  }

  sortedKeys.sort()
  const tuples = sortedKeys.map((k) => [k, snapshot[k]])
  const digest = createHash('sha256').update(JSON.stringify(tuples), 'utf8').digest('hex')
  return { snapshot: Object.freeze(snapshot), digest }
}

export function computeManifestDigest(manifest) {
  return normalizeBaselineManifest(manifest).digest
}

function openPinnedParentDir(rootDir, relPath, { allowMissingParent = false } = {}) {
  const parts = assertSafeRelativePath(relPath)
  const dirSegments = parts.slice(0, -1)
  const leaf = parts[parts.length - 1]
  const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0)

  let curFd
  try {
    curFd = openSync(rootDir, dirFlags)
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
      throw new ResolverError('symlink_rejected', `Root directory is a symlink or non-dir: ${rootDir}`)
    }
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      throw new ResolverError('permission_denied', `Permission denied opening root: ${rootDir}`)
    }
    throw new ResolverError('io_error', err.message)
  }

  for (const seg of dirSegments) {
    const nextPath = `/proc/self/fd/${curFd}/${seg}`
    let nextFd
    try {
      nextFd = openSync(nextPath, dirFlags)
    } catch (err) {
      closeSync(curFd)
      if (err && err.code === 'ENOENT') {
        if (allowMissingParent) return { dirFd: null, leaf }
        throw new ResolverError('missing_parent_dir', `Parent directory missing for ${relPath}`)
      }
      if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
        throw new ResolverError('symlink_rejected', `Symlink or non-directory rejected at segment: ${seg}`)
      }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        throw new ResolverError('permission_denied', `Permission denied traversing ${seg}`)
      }
      throw new ResolverError('io_error', err.message)
    }
    closeSync(curFd)
    curFd = nextFd
  }

  return { dirFd: curFd, leaf }
}

function fdPath(dirFd, name) {
  return `/proc/self/fd/${dirFd}/${name}`
}

/**
 * E2: Verify configured parent path under rootDir still matches pinnedDirFd (dev, ino).
 * - phase === 'pre_commit': fails cleanly with parent_dir_changed_before_commit (retry_safe: true, nothing committed).
 * - phase === 'post_commit': fails with commit_uncertain_parent_detached (retry_safe: false, structured recovery metadata).
 */
export function verifyPinnedDirIdentity({ rootDir, relPath, pinnedDirFd, phase }) {
  const beforeSt = fstatSync(pinnedDirFd)
  let recheckFd = null
  let detached = false
  let reason = ''
  try {
    const res = openPinnedParentDir(rootDir, relPath, { allowMissingParent: false })
    recheckFd = res.dirFd
    const afterSt = fstatSync(recheckFd)
    if (afterSt.dev !== beforeSt.dev || afterSt.ino !== beforeSt.ino) {
      detached = true
      reason = 'parent_dev_ino_changed'
    }
  } catch (err) {
    detached = true
    reason = err.code || err.message
  } finally {
    if (recheckFd !== null) closeSync(recheckFd)
  }

  if (!detached) return

  if (phase === 'pre_commit') {
    throw new ResolverError(
      'parent_dir_changed_before_commit',
      `Parent directory changed before commit for ${relPath}: ${reason}`,
      {
        commit_state: 'not_committed',
        retry_safe: true,
        target_rel: relPath,
        pinned_dir_dev: beforeSt.dev,
        pinned_dir_ino: beforeSt.ino,
        reason
      }
    )
  }

  throw new ResolverError(
    'commit_uncertain_parent_detached',
    `Commit landed in detached parent directory for ${relPath}: ${reason}`,
    {
      commit_state: 'commit_uncertain',
      retry_safe: false,
      target_rel: relPath,
      pinned_dir_dev: beforeSt.dev,
      pinned_dir_ino: beforeSt.ino,
      recovery_action: 'reconcile_detached_parent_via_durable_journal',
      reason
    }
  )
}

function readRegularFileAt(rootDir, relPath) {
  const { dirFd, leaf } = openPinnedParentDir(rootDir, relPath, { allowMissingParent: true })
  if (dirFd === null) return { exists: false, buffer: null }
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0)
    let fd
    try {
      fd = openSync(fdPath(dirFd, leaf), flags)
    } catch (err) {
      if (err && err.code === 'ENOENT') return { exists: false, buffer: null }
      if (err && err.code === 'ELOOP') {
        throw new ResolverError('symlink_rejected', `Symlink rejected at ${relPath}`)
      }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        throw new ResolverError('permission_denied', `Permission denied reading ${relPath}`)
      }
      throw new ResolverError('io_error', err.message)
    }
    try {
      const st = fstatSync(fd)
      if (!st.isFile()) {
        throw new ResolverError('not_a_file', `Expected regular file at ${relPath}`)
      }
      const buffer = readFileSync(fd)
      return { exists: true, buffer, size: st.size }
    } finally {
      closeSync(fd)
    }
  } finally {
    closeSync(dirFd)
  }
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function sha256FileAt(rootDir, relPath) {
  const res = readRegularFileAt(rootDir, relPath)
  if (!res.exists) {
    throw new ResolverError('file_not_found', `File not found: ${relPath}`)
  }
  return sha256Buffer(res.buffer)
}

export function isValidCutoverRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false
  if (rec.schema_version !== CUTOVER_SCHEMA_VERSION) return false
  if (typeof rec.operation_id !== 'string' || !UUID_RE.test(rec.operation_id)) return false
  if (typeof rec.manifest_digest !== 'string' || !SHA256_RE.test(rec.manifest_digest)) return false
  if (typeof rec.cutover_at !== 'string' || Number.isNaN(Date.parse(rec.cutover_at))) return false
  return true
}

function readJsonAt(rootDir, relPath, invalidCode) {
  const res = readRegularFileAt(rootDir, relPath)
  if (!res.exists) return { exists: false, data: null }
  try {
    return { exists: true, data: JSON.parse(res.buffer.toString('utf8')) }
  } catch {
    throw new ResolverError(invalidCode, `Malformed JSON at ${relPath}`)
  }
}

function resolveTrustedWitness({ witnessRoot, witnessRel = DEFAULT_WITNESS_REL, witnessPath = null }) {
  if (typeof witnessRoot !== 'string' || !witnessRoot.trim()) {
    throw new ResolverError('missing_witness_root', 'witnessRoot is mandatory to prevent witness-path aliasing')
  }
  let rel = witnessRel
  if (witnessPath !== null) {
    if (typeof witnessPath !== 'string' || !witnessPath.trim()) {
      throw new ResolverError('missing_witness_path', 'witnessPath must be a non-empty string')
    }
    const computed = relative(witnessRoot, witnessPath)
    if (!computed || computed.startsWith('..') || isAbsolute(computed)) {
      throw new ResolverError('witness_outside_root', `witnessPath escapes trusted witnessRoot: ${witnessPath}`)
    }
    rel = computed
  }
  assertSafeRelativePath(rel)
  return { witnessRoot, witnessRel: rel }
}

export function resolveAuthority({ stateRoot, witnessRoot, witnessRel = DEFAULT_WITNESS_REL, witnessPath = null }) {
  const { witnessRoot: wRoot, witnessRel: wRel } = resolveTrustedWitness({
    witnessRoot,
    witnessRel,
    witnessPath
  })

  const marker = readJsonAt(stateRoot, CUTOVER_MARKER_REL, 'invalid_cutover_marker')
  const witness = readJsonAt(wRoot, wRel, 'invalid_cutover_witness')

  if (marker.exists && !isValidCutoverRecord(marker.data)) {
    throw new ResolverError('invalid_cutover_marker', 'Cutover marker failed schema validation')
  }
  if (witness.exists && !isValidCutoverRecord(witness.data)) {
    throw new ResolverError('invalid_cutover_witness', 'Cutover witness failed schema validation')
  }

  if (!marker.exists && !witness.exists) {
    return { authority: 'legacy', operation_id: null, manifest_digest: null }
  }
  if (!marker.exists && witness.exists) {
    throw new ResolverError(
      'cutover_marker_deleted_after_commit',
      'Cutover marker is missing while durable commit witness exists'
    )
  }
  if (marker.exists && !witness.exists) {
    throw new ResolverError(
      'cutover_witness_mismatch',
      'Cutover marker exists without matching durable commit witness'
    )
  }

  if (
    marker.data.operation_id !== witness.data.operation_id ||
    marker.data.manifest_digest !== witness.data.manifest_digest
  ) {
    throw new ResolverError('cutover_witness_mismatch', 'Cutover marker and durable commit witness disagree')
  }

  return {
    authority: 'canonical',
    operation_id: marker.data.operation_id,
    manifest_digest: marker.data.manifest_digest
  }
}

/**
 * Production cutover marker writer (E1/E2/E3):
 * - No test hooks or temp overrides.
 * - Pre-commit + post-commit pinned-dir identity verification.
 * - Returns { markerRel } only (no raw filesystem path).
 */
export function writeCutoverMarkerAtomic(stateRoot, record, { journalRoot, journalRel = DEFAULT_JOURNAL_REL } = {}) {
  if (!isValidCutoverRecord(record)) {
    throw new ResolverError('invalid_cutover_marker', 'Refusing to write invalid cutover marker')
  }
  if (typeof journalRoot !== 'string' || !journalRoot.trim()) {
    throw new ResolverError('missing_journal_root', 'journalRoot is mandatory for durable journaling')
  }
  const jOpts = { journalRoot, journalRel, operationId: record.operation_id }
  const attemptId = randomBytes(16).toString('hex')

  const { dirFd, leaf } = openPinnedParentDir(stateRoot, CUTOVER_MARKER_REL, { allowMissingParent: false })
  const pinnedSt = fstatSync(dirFd)
  const tmpLeaf = `${leaf}.tmp.${process.pid}.${randomBytes(12).toString('hex')}`
  const tmpAtPath = fdPath(dirFd, tmpLeaf)
  const markerAtPath = fdPath(dirFd, leaf)
  const payload = `${JSON.stringify(record, null, 2)}\n`
  const expectedSha256 = sha256Buffer(Buffer.from(payload, 'utf8'))
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0)

  let fd = null
  let commitStarted = false
  try {
    if (jOpts) {
      appendDurableJournalEntry({
        ...jOpts,
        entry: {
          attempt_id: attemptId,
          stage: 'attempted',
          target_rel: CUTOVER_MARKER_REL,
          expected_sha256: expectedSha256,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: 'attempting',
          retry_safe: false
        }
      })
    }
    try {
      fd = openSync(tmpAtPath, flags, 0o600)
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'ELOOP')) {
        throw new ResolverError('cutover_tmp_collision', `Refusing to overwrite/follow temp file: ${tmpLeaf}`)
      }
      throw new ResolverError('io_error', err.message)
    }

    writeFileSync(fd, payload, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null

    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: CUTOVER_MARKER_REL, pinnedDirFd: dirFd, phase: 'pre_commit' })

    // Commit boundary begins here
    commitStarted = true
    try {
      linkSync(tmpAtPath, markerAtPath)
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        commitStarted = false
        throw new ResolverError('cutover_marker_already_exists', `Cutover marker already exists: ${leaf}`)
      }
      throw err
    }

    unlinkSync(tmpAtPath)
    fsyncSync(dirFd)

    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: CUTOVER_MARKER_REL, pinnedDirFd: dirFd, phase: 'post_commit' })

    if (jOpts) {
      appendDurableJournalEntry({
        ...jOpts,
        entry: {
          attempt_id: attemptId,
          stage: 'committed',
          target_rel: CUTOVER_MARKER_REL,
          expected_sha256: expectedSha256,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: 'committed',
          retry_safe: false
        }
      })
    }
    return { markerRel: CUTOVER_MARKER_REL, attemptId }
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(tmpAtPath) } catch {}
    if (jOpts) {
      const errCode = err instanceof ResolverError ? err.code : 'io_error'
      try {
        appendDurableJournalEntry({
          ...jOpts,
          entry: commitStarted
            ? {
                attempt_id: attemptId,
                stage: 'commit_uncertain',
                target_rel: CUTOVER_MARKER_REL,
                expected_sha256: expectedSha256,
                error_code: errCode,
                commit_state: 'commit_uncertain',
                retry_safe: false,
                pinned_dir_dev: pinnedSt.dev,
                pinned_dir_ino: pinnedSt.ino,
                recovery_action: 'reconcile_detached_parent_via_durable_journal'
              }
            : {
                attempt_id: attemptId,
                stage: 'failed_pre_commit',
                target_rel: CUTOVER_MARKER_REL,
                error_code: errCode,
                commit_state: 'not_committed',
                retry_safe: true
              }
        })
      } catch {
        // Best-effort: unmatched 'attempted' entry in journal still blocks clean reconciliation
      }
    }
    if (commitStarted) {
      const code =
        err instanceof ResolverError && err.code === 'commit_uncertain_parent_detached'
          ? err.code
          : 'commit_uncertain_io_error'
      throw new ResolverError(code, err.message, {
        attempt_id: attemptId,
        commit_state: 'commit_uncertain',
        retry_safe: false,
        target_rel: CUTOVER_MARKER_REL,
        pinned_dir_dev: pinnedSt.dev,
        pinned_dir_ino: pinnedSt.ino,
        recovery_action: 'reconcile_detached_parent_via_durable_journal',
        cause_code: err instanceof ResolverError ? err.code : err?.code || 'io_error'
      })
    }
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, {
      attempt_id: attemptId,
      commit_state: 'not_committed',
      retry_safe: true
    })
  } finally {
    closeSync(dirFd)
  }
}

function verifyPostCutoverBaseline({ stateRoot, legacyRel, baselineManifest, committedDigest }) {
  if (!baselineManifest) {
    throw new ResolverError(
      'missing_baseline_manifest',
      'Post-cutover operation requires verified baselineManifest bound to committed manifest_digest'
    )
  }
  const { snapshot, digest } = normalizeBaselineManifest(baselineManifest)
  if (digest !== committedDigest) {
    throw new ResolverError(
      'manifest_digest_mismatch',
      'Supplied baselineManifest digest does not match committed marker/witness manifest_digest'
    )
  }
  if (!Object.hasOwn(snapshot, legacyRel)) {
    throw new ResolverError(
      'baseline_entry_missing',
      `Baseline manifest missing explicit own entry/classification for ${legacyRel}`
    )
  }
  const expected = snapshot[legacyRel]
  const legacyRes = readRegularFileAt(stateRoot, legacyRel)

  if (expected === BASELINE_ABSENT_SENTINEL) {
    if (legacyRes.exists) {
      throw new ResolverError('unexpected_legacy_mutation', `Legacy file unexpectedly appeared after cutover: ${legacyRel}`)
    }
    return
  }

  if (!legacyRes.exists) {
    throw new ResolverError('legacy_deleted_after_cutover', `Retained legacy file deleted after cutover: ${legacyRel}`)
  }
  if (sha256Buffer(legacyRes.buffer) !== expected) {
    throw new ResolverError('unexpected_legacy_mutation', `Retained legacy file mutated after cutover: ${legacyRel}`)
  }
}

function resolveAndReadInternal({
  stateRoot,
  logicalKey,
  legacyRel,
  canonicalRel,
  witnessRoot,
  witnessRel = DEFAULT_WITNESS_REL,
  witnessPath = null,
  baselineManifest = null,
  onLog = null
}) {
  assertSafeRelativePath(legacyRel)
  assertSafeRelativePath(canonicalRel)

  const { authority, manifest_digest } = resolveAuthority({ stateRoot, witnessRoot, witnessRel, witnessPath })

  if (authority === 'legacy') {
    const legacyRes = readRegularFileAt(stateRoot, legacyRel)
    const canonicalRes = readRegularFileAt(stateRoot, canonicalRel)

    if (!legacyRes.exists) {
      throw new ResolverError('missing_legacy_before_cutover', `Legacy file missing: ${legacyRel}`)
    }
    const legacyHash = sha256Buffer(legacyRes.buffer)

    if (baselineManifest !== null) {
      const { snapshot } = normalizeBaselineManifest(baselineManifest)
      if (!Object.hasOwn(snapshot, legacyRel)) {
        throw new ResolverError('baseline_entry_missing', `Baseline missing own entry for ${legacyRel}`)
      }
      if (legacyHash !== snapshot[legacyRel]) {
        throw new ResolverError('pre_cutover_divergence', `Legacy source drifted from baseline: ${logicalKey}`)
      }
      if (canonicalRes.exists && sha256Buffer(canonicalRes.buffer) !== snapshot[legacyRel]) {
        throw new ResolverError('pre_cutover_divergence', `Staged canonical diverges from baseline: ${logicalKey}`)
      }
    } else if (canonicalRes.exists && sha256Buffer(canonicalRes.buffer) !== legacyHash) {
      throw new ResolverError('pre_cutover_divergence', `Staged canonical diverges from legacy: ${logicalKey}`)
    }

    if (onLog) onLog({ logical_key: logicalKey, resolved_rel: legacyRel, authority: 'legacy' })
    return { authority: 'legacy', resolvedRel: legacyRel, buffer: legacyRes.buffer }
  }

  verifyPostCutoverBaseline({ stateRoot, legacyRel, baselineManifest, committedDigest: manifest_digest })

  const canonicalRes = readRegularFileAt(stateRoot, canonicalRel)
  if (!canonicalRes.exists) {
    throw new ResolverError('missing_canonical_after_cutover', `Migrated canonical file missing: ${canonicalRel}`)
  }

  if (onLog) onLog({ logical_key: logicalKey, resolved_rel: canonicalRel, authority: 'canonical' })
  return { authority: 'canonical', resolvedRel: canonicalRel, buffer: canonicalRes.buffer }
}

export function resolveDualPath(opts) {
  const { authority, resolvedRel } = resolveAndReadInternal(opts)
  return { authority, resolvedRel }
}

export function readDualJson(opts) {
  const { authority, resolvedRel, buffer } = resolveAndReadInternal(opts)
  try {
    return { authority, resolvedRel, data: JSON.parse(buffer.toString('utf8')) }
  } catch {
    throw new ResolverError('malformed_state', `Malformed JSON at ${resolvedRel}`)
  }
}

/**
 * E1/E2/E3: Sole supported production write interface.
 * Returns { authority, targetRel } only (no raw filesystem path).
 */
export function writeDualAtomic({
  stateRoot,
  legacyRel,
  canonicalRel,
  witnessRoot,
  witnessRel = DEFAULT_WITNESS_REL,
  witnessPath = null,
  baselineManifest = null,
  content,
  journalRoot,
  journalRel = DEFAULT_JOURNAL_REL,
  operationId = null
}) {
  assertSafeRelativePath(legacyRel)
  assertSafeRelativePath(canonicalRel)
  if (typeof journalRoot !== 'string' || !journalRoot.trim()) {
    throw new ResolverError('missing_journal_root', 'journalRoot is mandatory for durable journaling')
  }
  const { authority, manifest_digest, operation_id: cutoverOpId } = resolveAuthority({
    stateRoot,
    witnessRoot,
    witnessRel,
    witnessPath
  })
  const targetRel = authority === 'canonical' ? canonicalRel : legacyRel
  if (authority === 'canonical') {
    verifyPostCutoverBaseline({ stateRoot, legacyRel, baselineManifest, committedDigest: manifest_digest })
  }
  const jOpts = { journalRoot, journalRel, operationId: operationId || cutoverOpId || 'unscoped' }
  const attemptId = randomBytes(16).toString('hex')

  const { dirFd, leaf } = openPinnedParentDir(stateRoot, targetRel, { allowMissingParent: false })
  const pinnedSt = fstatSync(dirFd)
  const tmpLeaf = `${leaf}.tmp.${process.pid}.${randomBytes(12).toString('hex')}`
  const tmpAtPath = fdPath(dirFd, tmpLeaf)
  const targetAtPath = fdPath(dirFd, leaf)
  const contentBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const expectedSha256 = sha256Buffer(contentBuf)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0)

  let fd = null
  let commitStarted = false
  try {
    if (jOpts) {
      appendDurableJournalEntry({
        ...jOpts,
        entry: {
          attempt_id: attemptId,
          stage: 'attempted',
          target_rel: targetRel,
          expected_sha256: expectedSha256,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: 'attempting',
          retry_safe: false
        }
      })
    }
    fd = openSync(tmpAtPath, flags, 0o600)
    writeFileSync(fd, contentBuf)
    fsyncSync(fd)
    closeSync(fd)
    fd = null

    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: targetRel, pinnedDirFd: dirFd, phase: 'pre_commit' })

    // Commit boundary begins here
    commitStarted = true
    renameSync(tmpAtPath, targetAtPath)
    fsyncSync(dirFd)

    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: targetRel, pinnedDirFd: dirFd, phase: 'post_commit' })

    if (jOpts) {
      appendDurableJournalEntry({
        ...jOpts,
        entry: {
          attempt_id: attemptId,
          stage: 'committed',
          target_rel: targetRel,
          expected_sha256: expectedSha256,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: 'committed',
          retry_safe: false
        }
      })
    }
    return { authority, targetRel, attemptId }
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(tmpAtPath) } catch {}
    if (jOpts) {
      const errCode = err instanceof ResolverError ? err.code : 'io_error'
      try {
        appendDurableJournalEntry({
          ...jOpts,
          entry: commitStarted
            ? {
                attempt_id: attemptId,
                stage: 'commit_uncertain',
                target_rel: targetRel,
                expected_sha256: expectedSha256,
                error_code: errCode,
                commit_state: 'commit_uncertain',
                retry_safe: false,
                pinned_dir_dev: pinnedSt.dev,
                pinned_dir_ino: pinnedSt.ino,
                recovery_action: 'reconcile_detached_parent_via_durable_journal'
              }
            : {
                attempt_id: attemptId,
                stage: 'failed_pre_commit',
                target_rel: targetRel,
                error_code: errCode,
                commit_state: 'not_committed',
                retry_safe: true
              }
        })
      } catch {
        // Best-effort: unmatched 'attempted' entry in journal still blocks clean reconciliation
      }
    }
    if (commitStarted) {
      const code =
        err instanceof ResolverError && err.code === 'commit_uncertain_parent_detached'
          ? err.code
          : 'commit_uncertain_io_error'
      throw new ResolverError(code, err.message, {
        attempt_id: attemptId,
        commit_state: 'commit_uncertain',
        retry_safe: false,
        target_rel: targetRel,
        pinned_dir_dev: pinnedSt.dev,
        pinned_dir_ino: pinnedSt.ino,
        recovery_action: 'reconcile_detached_parent_via_durable_journal',
        cause_code: err instanceof ResolverError ? err.code : err?.code || 'io_error'
      })
    }
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, {
      attempt_id: attemptId,
      commit_state: 'not_committed',
      retry_safe: true
    })
  } finally {
    closeSync(dirFd)
  }
}

/**
 * E2/J4 Durable Journal: descriptor-anchored append + fsync(file) + fsync(dir),
 * with pre-append and post-append journal-root identity verification.
 */
export function appendDurableJournalEntry({ journalRoot, journalRel = DEFAULT_JOURNAL_REL, operationId, entry }) {
  const { dirFd, leaf } = openPinnedParentDir(journalRoot, journalRel, { allowMissingParent: false })
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW || 0)
  let fd = null
  try {
    verifyPinnedDirIdentity({ rootDir: journalRoot, relPath: journalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    fd = openSync(fdPath(dirFd, leaf), flags, 0o600)
    const record = {
      schema_version: CUTOVER_SCHEMA_VERSION,
      operation_id: operationId,
      timestamp: new Date().toISOString(),
      ...entry
    }
    writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: journalRoot, relPath: journalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    return record
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    if (err && err.code === 'ELOOP') {
      throw new ResolverError('symlink_rejected', `Journal file is a symlink: ${journalRel}`)
    }
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message)
  } finally {
    closeSync(dirFd)
  }
}

export function readDurableJournal({ journalRoot, journalRel = DEFAULT_JOURNAL_REL, requireExists = false }) {
  const { dirFd, leaf } = openPinnedParentDir(journalRoot, journalRel, { allowMissingParent: !requireExists })
  if (dirFd === null) return []
  let buffer = null
  try {
    let fd = null
    try {
      fd = openSync(fdPath(dirFd, leaf), constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      const st = fstatSync(fd)
      if (!st.isFile()) {
        throw new ResolverError('not_a_file', `Expected regular file at ${journalRel}`)
      }
      buffer = readFileSync(fd)
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (requireExists) {
          throw new ResolverError('journal_missing_or_detached', `Durable journal missing at ${journalRel}`)
        }
        return []
      }
      if (err && err.code === 'ELOOP') {
        throw new ResolverError('symlink_rejected', `Journal file is a symlink: ${journalRel}`)
      }
      if (err instanceof ResolverError) throw err
      throw new ResolverError('io_error', err.message)
    } finally {
      if (fd !== null) closeSync(fd)
    }

    // J4-R: Revalidate configured journalRoot still identifies the pinned dirFd after reading
    verifyPinnedDirIdentity({ rootDir: journalRoot, relPath: journalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
  } finally {
    closeSync(dirFd)
  }

  const lines = buffer.toString('utf8').split('\n').filter((l) => l.trim().length > 0)
  return lines.map((line, idx) => {
    try {
      return JSON.parse(line)
    } catch {
      throw new ResolverError('malformed_journal', `Malformed JSONL in durable journal at line ${idx + 1}`)
    }
  })
}

/**
 * Strictly read-only journal inspection (Option 1):
 * - Distinguishes explicit migration milestones, diagnostic records, and write attempts (by attempt_id).
 * - Never appends diagnostic rows or modifies journal state.
 * - Fails closed on unmatched 'attempted', 'commit_uncertain', or unknown/unclassified stages.
 */
export function inspectDurableJournal({ stateRoot, journalRoot, journalRel = DEFAULT_JOURNAL_REL, operationId }) {
  if (typeof operationId !== 'string' || !operationId.trim()) {
    throw new ResolverError('missing_operation_id', 'operationId is mandatory for durable journal inspection')
  }
  const entries = readDurableJournal({ journalRoot, journalRel, requireExists: true }).filter(
    (e) => e.operation_id === operationId
  )

  const milestones = []
  const diagnostics = []
  const attempts = new Map()

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const stage = e && typeof e.stage === 'string' ? e.stage : null

    if (stage && DIAGNOSTIC_STAGES.has(stage)) {
      diagnostics.push(e)
      continue
    }
    if (stage && MILESTONE_STAGE_SET.has(stage) && !e.attempt_id && !e.target_rel) {
      milestones.push({ stage, timestamp: e.timestamp ?? null })
      continue
    }

    // Filesystem-write attempt or unknown/unclassified record (fail closed)
    const aid = typeof e.attempt_id === 'string' && e.attempt_id ? e.attempt_id : `unclassified-seq-${i}`
    if (!attempts.has(aid)) attempts.set(aid, [])
    attempts.get(aid).push(e)
  }

  const unresolved = []
  for (const [attemptId, evs] of attempts.entries()) {
    const lastEntry = evs[evs.length - 1]
    const lastStage = lastEntry && typeof lastEntry.stage === 'string' ? lastEntry.stage : null
    const allKnownWriteStages = evs.every((e) => typeof e.stage === 'string' && WRITE_ATTEMPT_STAGES.has(e.stage))
    const isResolved =
      allKnownWriteStages &&
      (lastStage === 'committed' || lastStage === 'reconciled' || lastStage === 'failed_pre_commit')
    if (isResolved) continue

    const targetRel = lastEntry.target_rel ?? evs[0].target_rel ?? null
    const recDev = lastEntry.pinned_dir_dev ?? evs[0].pinned_dir_dev ?? null
    const recIno = lastEntry.pinned_dir_ino ?? evs[0].pinned_dir_ino ?? null
    const expectedSha = lastEntry.expected_sha256 ?? evs[0].expected_sha256 ?? null

    let parentIdentityMatches = false
    let contentDigestMatches = false
    let currentParentIno = null
    if (typeof targetRel === 'string' && targetRel.length > 0) {
      try {
        const { dirFd, leaf } = openPinnedParentDir(stateRoot, targetRel, { allowMissingParent: true })
        if (dirFd !== null) {
          try {
            const st = fstatSync(dirFd)
            currentParentIno = st.ino
            parentIdentityMatches = recDev !== null && recIno !== null && st.dev === recDev && st.ino === recIno
            if (expectedSha) {
              let fileFd = null
              try {
                fileFd = openSync(fdPath(dirFd, leaf), constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
                const fst = fstatSync(fileFd)
                if (fst.isFile()) {
                  contentDigestMatches = sha256Buffer(readFileSync(fileFd)) === expectedSha
                }
              } finally {
                if (fileFd !== null) closeSync(fileFd)
              }
            }
            verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: targetRel, pinnedDirFd: dirFd, phase: 'post_commit' })
          } finally {
            closeSync(dirFd)
          }
        }
      } catch {
        parentIdentityMatches = false
        contentDigestMatches = false
      }
    }

    unresolved.push({
      attempt_id: attemptId,
      target_rel: targetRel,
      last_stage: lastStage,
      pinned_dir_dev: recDev,
      pinned_dir_ino: recIno,
      current_parent_ino: currentParentIno,
      parent_identity_matches: parentIdentityMatches,
      content_digest_matches: contentDigestMatches,
      verified_at_state_root: parentIdentityMatches && contentDigestMatches,
      retry_safe: false
    })
  }

  return {
    status: unresolved.length === 0 ? 'clean' : 'blocked_detached_commit',
    operation_id: operationId,
    milestones,
    diagnostics_count: diagnostics.length,
    write_attempts_count: attempts.size,
    unresolved,
    _lastDiagnostic: diagnostics.length > 0 ? diagnostics[diagnostics.length - 1] : null
  }
}

/**
 * E2 Durable Journal Reconciliation (Option 1 — idempotent diagnostic recording):
 * Delegates to inspectDurableJournal(); appends reconciliation_blocked only when
 * unresolved attempts exist and the latest diagnostic does not already match the same set.
 */
export function reconcileDurableJournal({ stateRoot, journalRoot, journalRel = DEFAULT_JOURNAL_REL, operationId }) {
  const report = inspectDurableJournal({ stateRoot, journalRoot, journalRel, operationId })
  const { _lastDiagnostic, ...publicReport } = report

  if (publicReport.status === 'clean') {
    return publicReport
  }

  const unresolvedSig = publicReport.unresolved.map((u) => u.attempt_id).sort().join(',')
  const prevSig = _lastDiagnostic && typeof _lastDiagnostic.unresolved_signature === 'string'
    ? _lastDiagnostic.unresolved_signature
    : null

  if (prevSig !== unresolvedSig) {
    appendDurableJournalEntry({
      journalRoot,
      journalRel,
      operationId,
      entry: {
        attempt_id: publicReport.unresolved[0].attempt_id,
        stage: 'reconciliation_blocked',
        target_rel: publicReport.unresolved[0].target_rel,
        commit_state: 'commit_uncertain',
        retry_safe: false,
        unresolved_count: publicReport.unresolved.length,
        unresolved_signature: unresolvedSig,
        recovery_action: 'operator_reconcile_detached_commit'
      }
    })
  }

  return publicReport
}

/**
 * E4: Descriptor-anchored SQLite manifest helper under trusted sourceRoot and backupRoot.
 */
export function buildSqliteManifestEntry({ sourceRoot, sourceDbRel, backupRoot, backupArtifactRel }) {
  assertSafeRelativePath(sourceDbRel)
  assertSafeRelativePath(backupArtifactRel)

  const srcRes = readRegularFileAt(sourceRoot, sourceDbRel)
  if (!srcRes.exists) {
    throw new ResolverError('sqlite_source_missing', `SQLite source database missing: ${sourceDbRel}`)
  }
  const bakRes = readRegularFileAt(backupRoot, backupArtifactRel)
  if (!bakRes.exists) {
    throw new ResolverError('sqlite_backup_missing', `SQLite backup artifact missing: ${backupArtifactRel}`)
  }

  const sidecars = []
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const rel = `${sourceDbRel}${suffix}`
    const sc = readRegularFileAt(sourceRoot, rel)
    if (sc.exists) {
      sidecars.push({ rel_path: rel, size_bytes: sc.size })
    }
  }

  return {
    source_db: { rel_path: sourceDbRel, exists: true, size_bytes: srcRes.size },
    source_sidecars: sidecars,
    backup_artifact: {
      rel_path: backupArtifactRel,
      sha256: sha256Buffer(bakRes.buffer),
      size_bytes: bakRes.size
    }
  }
}

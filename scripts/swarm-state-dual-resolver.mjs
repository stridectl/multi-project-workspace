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
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import { resolveSwarmStateEnv } from './env.mjs'

export const CUTOVER_MARKER_REL = 'active/.migration-cutover-v1.json'
export const DEFAULT_WITNESS_REL = 'cutover-commit-witness.json'
export const DEFAULT_JOURNAL_REL = 'migration-journal.jsonl'
export const CUTOVER_SCHEMA_VERSION = '1.0.0'
export const CUTOVER_MARKER_V2_REL = 'active/.migration-cutover-v2.json'
export const DEFAULT_WITNESS_V2_REL = 'cutover-commit-witness-v2.json'
export const DEFAULT_MANIFEST_V2_REL = 'pre-migration-manifest-v2.json'
export const DEFAULT_C1_RECEIPT_REL = 'c1-reconciliation-receipt.json'
export const DEFAULT_C1_JOURNAL_REL = 'c1-rebase-journal.jsonl'
export const CUTOVER_V2_SCHEMA_VERSION = '2.0.0'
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

// Capability objects returned by adaptMigrationManifestV1 are the only
// admissible evidence for post-cutover canonical-only operations.
const VERIFIED_V1_MANIFESTS = new WeakMap()
const V1_COVERED_LEGACY_ROOTS = new Set(['queue', 'sessions', 'plans', 'overnight', 'relay', 'lifecycle-transitions.jsonl'])

function compareCodePoints(a, b) {
  const aa = Array.from(a, (c) => c.codePointAt(0))
  const bb = Array.from(b, (c) => c.codePointAt(0))
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    if (aa[i] !== bb[i]) return aa[i] - bb[i]
  }
  return aa.length - bb.length
}

// Reproduce Python json.dumps string escaping (ensure_ascii=True).
function pythonJsonString(value) {
  const slash = String.fromCharCode(92)
  const high = String.fromCharCode(65535)
  const pattern = new RegExp('[' + String.fromCharCode(128) + '-' + high + ']', 'g')
  return JSON.stringify(value).replace(pattern, (character) =>
    slash + 'u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}

/** Exact CP-2 Python json.dumps(tuples) digest, including default comma-space separators. */
export function computeMigrationManifestV1Digest(regularFiles) {
  if (!Array.isArray(regularFiles)) {
    throw new ResolverError('invalid_v1_manifest_entries', 'V1 regular files must be an array')
  }
  const tuples = regularFiles.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2
      || typeof entry[0] !== 'string' || typeof entry[1] !== 'string'
      || !SHA256_RE.test(entry[1])) {
      throw new ResolverError('invalid_v1_manifest_entries', 'Each V1 digest tuple must be [rel_path, sha256]')
    }
    assertSafeRelativePath(entry[0])
    return [entry[0], entry[1]]
  }).sort((a, b) => compareCodePoints(a[0], b[0]))
  const serialized = '[' + tuples.map(([path, hash]) =>
    '[' + pythonJsonString(path) + ', ' + pythonJsonString(hash) + ']').join(', ') + ']'
  return createHash('sha256').update(serialized, 'utf8').digest('hex')
}

/**
 * Verify a CP-2 V1 manifest and return an immutable capability. Its baseline
 * map and typed symlink evidence are kept private in a WeakMap.
 */
export function adaptMigrationManifestV1(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ResolverError('invalid_v1_manifest', 'V1 manifest must be an object')
  }
  if (manifest.schema_version !== '1.0.0'
    || manifest.snapshot_scope !== 'partial_mutable_state_only'
    || typeof manifest.operation_id !== 'string' || !UUID_RE.test(manifest.operation_id)
    || !Array.isArray(manifest.entries) || !Array.isArray(manifest.excluded_paths)
    || !Number.isInteger(manifest.file_count)
    || typeof manifest.manifest_digest !== 'string' || !SHA256_RE.test(manifest.manifest_digest)) {
    throw new ResolverError('invalid_v1_manifest', 'V1 manifest header failed schema validation')
  }

  const snapshot = Object.create(null)
  const symlinks = Object.create(null)
  const regularTuples = []
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.rel_path !== 'string') {
      throw new ResolverError('invalid_v1_manifest_entry', 'Malformed V1 entry')
    }
    assertSafeRelativePath(entry.rel_path)
    if (Object.hasOwn(snapshot, entry.rel_path) || Object.hasOwn(symlinks, entry.rel_path)) {
      throw new ResolverError('duplicate_v1_manifest_path', 'Duplicate V1 path: ' + entry.rel_path)
    }
    if (entry.file_type === 'file') {
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        throw new ResolverError('invalid_v1_manifest_hash', 'Invalid regular-file hash: ' + entry.rel_path)
      }
      snapshot[entry.rel_path] = entry.sha256
      regularTuples.push([entry.rel_path, entry.sha256])
    } else if (entry.file_type === 'symlink') {
      if (typeof entry.symlink_target !== 'string' || !entry.symlink_target
        || entry.symlink_target.startsWith('/') || entry.symlink_target.startsWith(String.fromCharCode(92))) {
        throw new ResolverError('invalid_v1_manifest_symlink', 'Invalid symlink target: ' + entry.rel_path)
      }
      if (assertSafeRelativePath(entry.symlink_target).length !== 1) {
        throw new ResolverError('invalid_v1_manifest_symlink', 'Nested symlink target rejected: ' + entry.rel_path)
      }
      if (entry.rel_path !== 'sessions/agy-sessions.json' || entry.symlink_target !== 'swarm-sessions.json') {
        throw new ResolverError('unapproved_v1_manifest_symlink', 'Only the approved AGY sessions alias is accepted')
      }
      symlinks[entry.rel_path] = entry.symlink_target
    } else {
      throw new ResolverError('invalid_v1_manifest_entry', 'Unsupported V1 file type at ' + entry.rel_path)
    }
  }

  if (regularTuples.length !== manifest.file_count) {
    throw new ResolverError('v1_manifest_file_count_mismatch', 'V1 regular-file count does not match file_count')
  }
  const digest = computeMigrationManifestV1Digest(regularTuples)
  if (digest !== manifest.manifest_digest) {
    throw new ResolverError('v1_manifest_digest_mismatch', 'Historical V1 manifest digest does not match')
  }

  const excludedRoots = new Set()
  for (const excluded of manifest.excluded_paths) {
    if (typeof excluded !== 'string' || !excluded.trim()) {
      throw new ResolverError('invalid_v1_manifest_exclusion', 'V1 excluded_paths contains an invalid entry')
    }
    assertSafeRelativePath(excluded)
    excludedRoots.add(excluded.split('/')[0])
  }
  const coveredRoots = new Set(regularTuples.map(([path]) => path.split('/')[0]))
  for (const root of V1_COVERED_LEGACY_ROOTS) {
    if (!coveredRoots.has(root)) {
      throw new ResolverError('v1_manifest_coverage_unproven', 'V1 snapshot does not establish coverage for ' + root)
    }
  }
  for (const root of excludedRoots) {
    if (coveredRoots.has(root)) {
      throw new ResolverError('v1_manifest_scope_conflict', 'Excluded root also contains entries: ' + root)
    }
  }

  const normalized = normalizeBaselineManifest(snapshot)
  const capability = Object.freeze({
    schema: 'f4.migration-manifest-adapter/v1',
    operation_id: manifest.operation_id,
    manifest_digest: digest,
    baseline_digest: normalized.digest,
    regular_file_count: regularTuples.length,
    symlink_count: Object.keys(symlinks).length,
    entry_count: manifest.entries.length
  })
  VERIFIED_V1_MANIFESTS.set(capability, Object.freeze({
    snapshot: normalized.snapshot,
    symlinks: Object.freeze({ ...symlinks }),
    excludedRoots: Object.freeze([...excludedRoots]),
    coveredRoots: Object.freeze([...coveredRoots]),
    rootFilesCovered: regularTuples.some(([path]) => !path.includes('/'))
  }))
  return capability
}

export function readAndAdaptMigrationManifestV1({ manifestRoot, manifestRel = 'pre-migration-manifest.json' } = {}) {
  const loaded = readJsonAt(manifestRoot, manifestRel, 'invalid_v1_manifest')
  if (!loaded.exists) throw new ResolverError('v1_manifest_missing', 'V1 manifest missing at ' + manifestRel)
  return adaptMigrationManifestV1(loaded.data)
}

export function computeMigrationManifestV2Digest({
  schema_version = CUTOVER_V2_SCHEMA_VERSION,
  generation = 2,
  parent_operation_id,
  parent_manifest_digest,
  snapshot_scope = 'partial_mutable_state_only',
  excluded_paths = [],
  reconciliation_receipt_digest,
  entries = []
}) {
  if (schema_version !== CUTOVER_V2_SCHEMA_VERSION || generation !== 2) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest requires schema_version 2.0.0 and generation 2')
  }
  if (typeof parent_operation_id !== 'string' || !UUID_RE.test(parent_operation_id)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest requires a valid parent_operation_id UUID')
  }
  if (typeof parent_manifest_digest !== 'string' || !SHA256_RE.test(parent_manifest_digest)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest requires a valid parent_manifest_digest')
  }
  if (snapshot_scope !== 'partial_mutable_state_only') {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest snapshot_scope must be partial_mutable_state_only')
  }
  if (typeof reconciliation_receipt_digest !== 'string' || !SHA256_RE.test(reconciliation_receipt_digest)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest requires a valid reconciliation_receipt_digest')
  }
  if (!Array.isArray(excluded_paths) || !Array.isArray(entries)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest excluded_paths and entries must be arrays')
  }
  const normalizedExcluded = [...new Set(excluded_paths.map((p) => {
    if (typeof p !== 'string' || !p.trim()) throw new ResolverError('invalid_v2_manifest_exclusion', 'Invalid V2 excluded path')
    assertSafeRelativePath(p)
    return p
  }))].sort(compareCodePoints)
  const normalizedEntries = entries.map((tuple) => {
    if (!Array.isArray(tuple) || tuple.length !== 2 || typeof tuple[0] !== 'string' || typeof tuple[1] !== 'string') {
      throw new ResolverError('invalid_v2_manifest_entries', 'V2 entries must be [rel_path, sha256] tuples')
    }
    assertSafeRelativePath(tuple[0])
    if (!SHA256_RE.test(tuple[1])) {
      throw new ResolverError('invalid_v2_manifest_entries', 'Invalid V2 entry digest for ' + tuple[0])
    }
    return [tuple[0], tuple[1]]
  }).sort((a, b) => compareCodePoints(a[0], b[0]))

  const canonicalPayload = {
    schema_version: CUTOVER_V2_SCHEMA_VERSION,
    generation: 2,
    parent_operation_id,
    parent_manifest_digest,
    snapshot_scope,
    excluded_paths: normalizedExcluded,
    reconciliation_receipt_digest,
    entries: normalizedEntries
  }
  return createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex')
}

export function isValidCutoverRecordV2(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false
  if (rec.schema_version !== CUTOVER_V2_SCHEMA_VERSION) return false
  if (rec.generation !== 2) return false
  if (typeof rec.operation_id !== 'string' || !UUID_RE.test(rec.operation_id)) return false
  if (typeof rec.parent_operation_id !== 'string' || !UUID_RE.test(rec.parent_operation_id)) return false
  if (typeof rec.parent_manifest_digest !== 'string' || !SHA256_RE.test(rec.parent_manifest_digest)) return false
  if (typeof rec.manifest_digest !== 'string' || !SHA256_RE.test(rec.manifest_digest)) return false
  if (typeof rec.reconciliation_receipt_digest !== 'string' || !SHA256_RE.test(rec.reconciliation_receipt_digest)) return false
  if (typeof rec.cutover_at !== 'string' || Number.isNaN(Date.parse(rec.cutover_at))) return false
  return true
}

export function resolveAuthorityV2({ stateRoot, witnessRoot, witnessRel = DEFAULT_WITNESS_V2_REL, witnessPath = null }) {
  const { witnessRoot: wRoot, witnessRel: wRel } = resolveTrustedWitness({
    witnessRoot,
    witnessRel,
    witnessPath
  })
  const marker = readJsonAt(stateRoot, CUTOVER_MARKER_V2_REL, 'invalid_cutover_marker_v2')
  const witness = readJsonAt(wRoot, wRel, 'invalid_cutover_witness_v2')

  if (!marker.exists || !witness.exists) {
    throw new ResolverError(
      'v2_authority_missing',
      'Generation-2 marker and witness are both required (no fallback to V1)'
    )
  }
  if (!isValidCutoverRecordV2(marker.data)) {
    throw new ResolverError('invalid_cutover_marker_v2', 'Generation-2 cutover marker failed schema validation')
  }
  if (!isValidCutoverRecordV2(witness.data)) {
    throw new ResolverError('invalid_cutover_witness_v2', 'Generation-2 cutover witness failed schema validation')
  }
  for (const field of ['operation_id', 'parent_operation_id', 'parent_manifest_digest', 'manifest_digest', 'reconciliation_receipt_digest', 'cutover_at']) {
    if (marker.data[field] !== witness.data[field]) {
      throw new ResolverError('cutover_v2_mismatch', `Generation-2 marker/witness mismatch on ${field}`)
    }
  }
  return {
    authority: 'canonical',
    generation: 2,
    operation_id: marker.data.operation_id,
    parent_operation_id: marker.data.parent_operation_id,
    parent_manifest_digest: marker.data.parent_manifest_digest,
    manifest_digest: marker.data.manifest_digest,
    reconciliation_receipt_digest: marker.data.reconciliation_receipt_digest,
    cutover_at: marker.data.cutover_at
  }
}

export function adaptMigrationManifestV2(manifest, { parentAuthority = null } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest must be an object')
  }
  if (manifest.schema_version !== CUTOVER_V2_SCHEMA_VERSION
    || manifest.generation !== 2
    || manifest.snapshot_scope !== 'partial_mutable_state_only'
    || typeof manifest.operation_id !== 'string' || !UUID_RE.test(manifest.operation_id)
    || typeof manifest.parent_operation_id !== 'string' || !UUID_RE.test(manifest.parent_operation_id)
    || typeof manifest.parent_manifest_digest !== 'string' || !SHA256_RE.test(manifest.parent_manifest_digest)
    || typeof manifest.reconciliation_receipt_digest !== 'string' || !SHA256_RE.test(manifest.reconciliation_receipt_digest)
    || !Array.isArray(manifest.entries) || !Array.isArray(manifest.excluded_paths)
    || !Number.isInteger(manifest.file_count)
    || typeof manifest.manifest_digest !== 'string' || !SHA256_RE.test(manifest.manifest_digest)) {
    throw new ResolverError('invalid_v2_manifest', 'V2 manifest header failed schema validation')
  }

  if (parentAuthority) {
    if (manifest.parent_operation_id !== parentAuthority.operation_id
      || manifest.parent_manifest_digest !== parentAuthority.manifest_digest) {
      throw new ResolverError('v2_parent_authority_mismatch', 'V2 manifest parent chain does not match immutable V1 authority')
    }
  }

  const snapshot = Object.create(null)
  const symlinks = Object.create(null)
  const regularTuples = []
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.rel_path !== 'string') {
      throw new ResolverError('invalid_v2_manifest_entry', 'Malformed V2 entry')
    }
    assertSafeRelativePath(entry.rel_path)
    if (Object.hasOwn(snapshot, entry.rel_path) || Object.hasOwn(symlinks, entry.rel_path)) {
      throw new ResolverError('duplicate_v2_manifest_path', 'Duplicate V2 path: ' + entry.rel_path)
    }
    if (entry.file_type === 'file') {
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        throw new ResolverError('invalid_v2_manifest_hash', 'Invalid regular-file hash: ' + entry.rel_path)
      }
      snapshot[entry.rel_path] = entry.sha256
      regularTuples.push([entry.rel_path, entry.sha256])
    } else if (entry.file_type === 'symlink') {
      if (typeof entry.symlink_target !== 'string' || !entry.symlink_target
        || entry.symlink_target.startsWith('/') || entry.symlink_target.startsWith(String.fromCharCode(92))
        || assertSafeRelativePath(entry.symlink_target).length !== 1) {
        throw new ResolverError('invalid_v2_manifest_symlink', 'Invalid symlink target: ' + entry.rel_path)
      }
      if (entry.rel_path !== 'sessions/agy-sessions.json' || entry.symlink_target !== 'swarm-sessions.json') {
        throw new ResolverError('unapproved_v2_manifest_symlink', 'Only the approved AGY sessions alias is accepted')
      }
      symlinks[entry.rel_path] = entry.symlink_target
    } else {
      throw new ResolverError('invalid_v2_manifest_entry', 'Unsupported V2 file type at ' + entry.rel_path)
    }
  }

  if (regularTuples.length !== manifest.file_count) {
    throw new ResolverError('v2_manifest_file_count_mismatch', 'V2 regular-file count does not match file_count')
  }
  const digest = computeMigrationManifestV2Digest({
    schema_version: manifest.schema_version,
    generation: manifest.generation,
    parent_operation_id: manifest.parent_operation_id,
    parent_manifest_digest: manifest.parent_manifest_digest,
    snapshot_scope: manifest.snapshot_scope,
    excluded_paths: manifest.excluded_paths,
    reconciliation_receipt_digest: manifest.reconciliation_receipt_digest,
    entries: regularTuples
  })
  if (digest !== manifest.manifest_digest) {
    throw new ResolverError('v2_manifest_digest_mismatch', 'Generation-2 manifest digest does not match')
  }

  const excludedRoots = new Set()
  for (const excluded of manifest.excluded_paths) {
    assertSafeRelativePath(excluded)
    excludedRoots.add(excluded.split('/')[0])
  }
  const coveredRoots = new Set(regularTuples.map(([path]) => path.split('/')[0]))
  for (const root of V1_COVERED_LEGACY_ROOTS) {
    if (!coveredRoots.has(root)) {
      throw new ResolverError('v2_manifest_coverage_unproven', 'V2 snapshot does not establish coverage for ' + root)
    }
  }
  for (const root of excludedRoots) {
    if (coveredRoots.has(root)) {
      throw new ResolverError('v2_manifest_scope_conflict', 'Excluded root also contains entries: ' + root)
    }
  }

  const normalized = normalizeBaselineManifest(snapshot)
  const capability = Object.freeze({
    schema: 'f4.migration-manifest-adapter/v2',
    generation: 2,
    operation_id: manifest.operation_id,
    parent_operation_id: manifest.parent_operation_id,
    parent_manifest_digest: manifest.parent_manifest_digest,
    reconciliation_receipt_digest: manifest.reconciliation_receipt_digest,
    manifest_digest: digest,
    baseline_digest: normalized.digest,
    regular_file_count: regularTuples.length,
    symlink_count: Object.keys(symlinks).length,
    entry_count: manifest.entries.length
  })
  VERIFIED_V1_MANIFESTS.set(capability, Object.freeze({
    snapshot: normalized.snapshot,
    symlinks: Object.freeze({ ...symlinks }),
    excludedRoots: Object.freeze([...excludedRoots]),
    coveredRoots: Object.freeze([...coveredRoots]),
    rootFilesCovered: regularTuples.some(([path]) => !path.includes('/'))
  }))
  return capability
}

export function readAndAdaptMigrationManifestV2({
  manifestRoot,
  manifestRel = DEFAULT_MANIFEST_V2_REL,
  parentAuthority = null
} = {}) {
  const loaded = readJsonAt(manifestRoot, manifestRel, 'invalid_v2_manifest')
  if (!loaded.exists) throw new ResolverError('v2_manifest_missing', 'V2 manifest missing at ' + manifestRel)
  return adaptMigrationManifestV2(loaded.data, { parentAuthority })
}

export function writeCutoverMarkerV2Atomic(stateRoot, record, { journalRoot, journalRel = DEFAULT_C1_JOURNAL_REL } = {}) {
  if (!isValidCutoverRecordV2(record)) {
    throw new ResolverError('invalid_cutover_marker_v2', 'Generation-2 cutover record failed schema validation')
  }
  if (typeof journalRoot !== 'string' || !journalRoot.trim()) {
    throw new ResolverError('missing_journal_root', 'journalRoot is mandatory for Generation-2 marker commit')
  }
  const opened = openPinnedParentDir(stateRoot, CUTOVER_MARKER_V2_REL, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const leaf = opened.leaf
  const pinnedSt = fstatSync(dirFd)
  const tmpPath = fdPath(dirFd, `${leaf}.tmp.${process.pid}.${randomBytes(10).toString('hex')}`)
  const targetPath = fdPath(dirFd, leaf)
  const payload = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
  const digest = sha256Buffer(payload)
  const attemptId = randomBytes(16).toString('hex')
  let fd = null
  let commitStarted = false
  try {
    appendDurableJournalEntry({
      journalRoot,
      journalRel,
      operationId: record.operation_id,
      entry: {
        attempt_id: attemptId,
        stage: 'attempted',
        target_rel: CUTOVER_MARKER_V2_REL,
        expected_sha256: digest,
        pinned_dir_dev: pinnedSt.dev,
        pinned_dir_ino: pinnedSt.ino,
        commit_state: 'attempting'
      }
    })
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: CUTOVER_MARKER_V2_REL, pinnedDirFd: dirFd, phase: 'pre_commit' })
    try {
      linkSync(tmpPath, targetPath)
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        throw new ResolverError('c1_rebase_already_committed', 'Generation-2 cutover marker already exists')
      }
      throw err
    }
    commitStarted = true
    unlinkSync(tmpPath)
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: CUTOVER_MARKER_V2_REL, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendDurableJournalEntry({
      journalRoot,
      journalRel,
      operationId: record.operation_id,
      entry: {
        attempt_id: attemptId,
        stage: 'committed',
        target_rel: CUTOVER_MARKER_V2_REL,
        expected_sha256: digest,
        pinned_dir_dev: pinnedSt.dev,
        pinned_dir_ino: pinnedSt.ino,
        commit_state: 'committed'
      }
    })
    return { authority: 'canonical', generation: 2, targetRel: CUTOVER_MARKER_V2_REL, attemptId }
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    try { unlinkSync(tmpPath) } catch {}
    try {
      appendDurableJournalEntry({
        journalRoot,
        journalRel,
        operationId: record.operation_id,
        entry: {
          attempt_id: attemptId,
          stage: commitStarted ? 'commit_uncertain' : 'failed_pre_commit',
          target_rel: CUTOVER_MARKER_V2_REL,
          expected_sha256: digest,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: commitStarted ? 'commit_uncertain' : 'not_committed',
          error_code: err instanceof ResolverError ? err.code : err?.code || 'io_error'
        }
      })
    } catch {}
    if (commitStarted) {
      throw new ResolverError('commit_uncertain_io_error', err.message, { attempt_id: attemptId, target_rel: CUTOVER_MARKER_V2_REL, retry_safe: false })
    }
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally {
    closeSync(dirFd)
  }
}

/** Load the immutable migration evidence required by explicit canonical opt-in. */
export function resolveVerifiedCanonicalContext({ stateRoot, env = process.env } = {}) {
  // Migration-authority variables resolve through the shared env contract
  // (scripts/env.mjs) so alias handling and diagnostics stay in one place.
  const resolved = resolveSwarmStateEnv(env)
  const manifestRoot = resolved.manifestRoot
  const witnessRoot = resolved.witnessRoot
  if (!manifestRoot || !witnessRoot) {
    throw new ResolverError('canonical_migration_context_missing', 'SWARM_MIGRATION_MANIFEST_ROOT and SWARM_MIGRATION_WITNESS_ROOT are required')
  }
  if (resolved.migrationGeneration === null) {
    throw new ResolverError('invalid_migration_generation', `Unsupported SWARM_MIGRATION_GENERATION: ${String(env.SWARM_MIGRATION_GENERATION || '').trim()}`)
  }
  const generationRaw = resolved.migrationGeneration
  if (generationRaw === '2') {
    const parentAuthority = resolveAuthority({ stateRoot, witnessRoot })
    if (parentAuthority.authority !== 'canonical') {
      throw new ResolverError('v1_parent_authority_required', 'Generation-2 requires committed immutable V1 parent authority')
    }
    const authority = resolveAuthorityV2({ stateRoot, witnessRoot })
    if (authority.parent_operation_id !== parentAuthority.operation_id
      || authority.parent_manifest_digest !== parentAuthority.manifest_digest) {
      throw new ResolverError('v2_parent_authority_mismatch', 'Generation-2 authority parent chain does not match V1')
    }
    const verifiedManifest = readAndAdaptMigrationManifestV2({ manifestRoot, parentAuthority })
    getVerifiedV1Evidence(verifiedManifest, authority)
    if (verifiedManifest.reconciliation_receipt_digest !== authority.reconciliation_receipt_digest) {
      throw new ResolverError('v2_receipt_digest_mismatch', 'V2 manifest reconciliation_receipt_digest does not match V2 authority')
    }
    const receiptFile = readRegularFileAt(manifestRoot, DEFAULT_C1_RECEIPT_REL)
    if (!receiptFile.exists) throw new ResolverError('v2_receipt_missing', 'Generation-2 reconciliation receipt is missing')
    if (sha256Buffer(receiptFile.buffer) !== authority.reconciliation_receipt_digest) {
      throw new ResolverError('v2_receipt_digest_mismatch', 'Generation-2 reconciliation receipt bytes do not match the committed digest')
    }
    let receipt
    try { receipt = JSON.parse(receiptFile.buffer.toString('utf8')) } catch {
      throw new ResolverError('invalid_c1_receipt', 'Generation-2 reconciliation receipt is malformed JSON')
    }
    if (!receipt || receipt.schema_version !== '1.0.0' || receipt.generation !== 2
      || receipt.operation_id !== authority.operation_id
      || receipt.parent_operation_id !== parentAuthority.operation_id
      || receipt.parent_manifest_digest !== parentAuthority.manifest_digest
      || receipt.c1_journal_rel !== DEFAULT_C1_JOURNAL_REL
      || !Array.isArray(receipt.files) || receipt.files.length !== 5
      || !receipt.sqlite || receipt.sqlite.verified !== true) {
      throw new ResolverError('invalid_c1_receipt', 'Generation-2 reconciliation receipt failed schema/authority validation')
    }
    return Object.freeze({ stateRoot, witnessRoot, generation: 2, authority, parentAuthority, verifiedManifest })
  }
  const verifiedManifest = readAndAdaptMigrationManifestV1({ manifestRoot })
  const authority = resolveAuthority({ stateRoot, witnessRoot })
  if (authority.authority !== 'canonical') {
    throw new ResolverError('canonical_authority_required', 'Marker and witness do not establish canonical authority')
  }
  getVerifiedV1Evidence(verifiedManifest, authority)
  return Object.freeze({ stateRoot, witnessRoot, generation: 1, authority, verifiedManifest })
}

function getVerifiedV1Evidence(verifiedManifest, authority = null) {
  const evidence = verifiedManifest && VERIFIED_V1_MANIFESTS.get(verifiedManifest)
  if (!evidence) throw new ResolverError('unverified_v1_manifest', 'A verified V1 adapter capability is required')
  if (authority && (authority.operation_id !== verifiedManifest.operation_id
    || authority.manifest_digest !== verifiedManifest.manifest_digest)) {
    throw new ResolverError('manifest_authority_mismatch', 'Verified V1 manifest does not match marker/witness authority')
  }
  return evidence
}

function resolveAuthorityForManifest({
  stateRoot,
  witnessRoot,
  witnessRel = DEFAULT_WITNESS_REL,
  witnessPath = null,
  verifiedManifest = null
}) {
  if (verifiedManifest && VERIFIED_V1_MANIFESTS.has(verifiedManifest) && verifiedManifest.generation === 2) {
    const parentAuthority = resolveAuthority({ stateRoot, witnessRoot })
    if (parentAuthority.authority !== 'canonical') {
      throw new ResolverError('v1_parent_authority_required', 'Generation-2 requires committed immutable V1 parent authority')
    }
    const authority = resolveAuthorityV2({ stateRoot, witnessRoot })
    if (authority.parent_operation_id !== parentAuthority.operation_id
      || authority.parent_manifest_digest !== parentAuthority.manifest_digest) {
      throw new ResolverError('v2_parent_authority_mismatch', 'Generation-2 authority parent chain does not match V1')
    }
    if (verifiedManifest.reconciliation_receipt_digest !== authority.reconciliation_receipt_digest) {
      throw new ResolverError('v2_receipt_digest_mismatch', 'V2 manifest reconciliation_receipt_digest does not match V2 authority')
    }
    return authority
  }
  return resolveAuthority({ stateRoot, witnessRoot, witnessRel, witnessPath })
}

function canonicalCounterpart(canonicalRel) {
  assertSafeRelativePath(canonicalRel)
  if (canonicalRel === 'active/sessions/agy-sessions.json') {
    throw new ResolverError('symlink_write_forbidden', 'Writes through the AGY compatibility alias are forbidden')
  }
  const prefixes = [
    ['active/queue/active/', 'queue/active/'],
    ['active/sessions/', 'sessions/'],
    ['intake/plans/', 'plans/'],
    ['intake/seeds/', 'queue/'],
    ['ledger/overnight/', 'overnight/']
  ]
  for (const [canonicalPrefix, legacyPrefix] of prefixes) {
    if (canonicalRel.startsWith(canonicalPrefix)) {
      const tail = canonicalRel.slice(canonicalPrefix.length)
      if (!tail) throw new ResolverError('canonical_path_invalid', 'Canonical target must name a file')
      return legacyPrefix + tail
    }
  }
  if (canonicalRel.startsWith('ledger/')) {
    const tail = canonicalRel.slice('ledger/'.length)
    if (!tail || tail.includes('/')) throw new ResolverError('canonical_path_invalid', 'Ledger root paths must be one level deep')
    const exactLedgerCounterparts = {
      'STOP_SWARM': 'overnight/STOP_SWARM',
      'lifecycle-transitions.jsonl': 'lifecycle-transitions.jsonl',
      'translation-usage.jsonl': 'translation-usage.jsonl',
      'state-io-journal.jsonl': 'state-io-journal.jsonl',
      'orchestrator.lock.json': 'orchestrator.lock.json',
      'relay-ring.lock.json': 'relay/relay-ring.lock.json'
    }
    if (Object.hasOwn(exactLedgerCounterparts, tail)) return exactLedgerCounterparts[tail]
    throw new ResolverError('canonical_namespace_not_allowlisted', 'Ledger root namespace rejected: ' + canonicalRel)
  }
  throw new ResolverError('canonical_namespace_not_allowlisted', 'Canonical-only namespace rejected: ' + canonicalRel)
}

export function classifyCanonicalPath({ verifiedManifest, canonicalRel }) {
  const evidence = getVerifiedV1Evidence(verifiedManifest)
  const legacyRel = canonicalCounterpart(canonicalRel)
  const root = legacyRel.split('/')[0]
  const rootFile = !legacyRel.includes('/')
  if ((!rootFile && !evidence.coveredRoots.includes(root))
    || (rootFile && !evidence.rootFilesCovered)
    || evidence.excludedRoots.includes(root)) {
    throw new ResolverError('legacy_absence_unproven', 'Snapshot coverage does not prove legacy counterpart: ' + legacyRel)
  }
  if (Object.hasOwn(evidence.symlinks, legacyRel)) {
    throw new ResolverError('legacy_counterpart_is_symlink', 'Legacy counterpart is a symlink: ' + legacyRel)
  }
  return {
    canonicalRel,
    legacyRel,
    classification: Object.hasOwn(evidence.snapshot, legacyRel) ? 'baseline_backed' : 'canonical_only'
  }
}

function verifyCanonicalLegacyState({ stateRoot, canonicalRel, evidence, allowBaseline = false }) {
  const legacyRel = canonicalCounterpart(canonicalRel)
  const legacyRoot = legacyRel.split('/')[0]
  const rootFile = !legacyRel.includes('/')
  if ((!rootFile && !evidence.coveredRoots.includes(legacyRoot))
    || (rootFile && !evidence.rootFilesCovered)
    || evidence.excludedRoots.includes(legacyRoot)) {
    throw new ResolverError('legacy_absence_unproven', 'Snapshot coverage does not prove legacy absence for ' + legacyRel)
  }
  const baseline = evidence.snapshot[legacyRel]
  if (baseline !== undefined) {
    if (!allowBaseline) throw new ResolverError('legacy_counterpart_in_baseline', 'Legacy counterpart is retained in V1 baseline: ' + legacyRel)
    const current = readRegularFileAt(stateRoot, legacyRel)
    if (!current.exists || sha256Buffer(current.buffer) !== baseline) {
      throw new ResolverError('legacy_baseline_changed', 'Retained legacy baseline changed: ' + legacyRel)
    }
    return { legacyRel, baselineBacked: true }
  }
  if (Object.hasOwn(evidence.symlinks, legacyRel)) {
    throw new ResolverError('legacy_counterpart_is_symlink', 'Legacy counterpart is a symlink: ' + legacyRel)
  }
  const current = readRegularFileAt(stateRoot, legacyRel)
  if (current.exists) throw new ResolverError('legacy_counterpart_present', 'Legacy counterpart exists outside V1 baseline: ' + legacyRel)
  return { legacyRel, baselineBacked: false }
}

/** Read the approved AGY alias without following arbitrary symlinks. */
export function readApprovedSessionsAlias({ stateRoot, witnessRoot, verifiedManifest }) {
  const authority = resolveAuthorityForManifest({ stateRoot, witnessRoot, verifiedManifest })
  if (authority.authority !== 'canonical') {
    throw new ResolverError('canonical_authority_required', 'Sessions alias requires canonical authority')
  }
  const evidence = getVerifiedV1Evidence(verifiedManifest, authority)
  const aliasRel = 'sessions/agy-sessions.json'
  if (evidence.symlinks[aliasRel] !== 'swarm-sessions.json') {
    throw new ResolverError('sessions_alias_not_in_baseline', 'Exact AGY alias is not recorded by verified V1 manifest')
  }
  const opened = openPinnedParentDir(stateRoot, aliasRel, { allowMissingParent: false })
  try {
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: aliasRel, pinnedDirFd: opened.dirFd, phase: 'pre_commit' })
    const linkPath = fdPath(opened.dirFd, opened.leaf)
    const linkStat = lstatSync(linkPath)
    if (!linkStat.isSymbolicLink() || readlinkSync(linkPath) !== 'swarm-sessions.json') {
      throw new ResolverError('sessions_alias_target_mismatch', 'AGY alias does not match its approved relative target')
    }
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: aliasRel, pinnedDirFd: opened.dirFd, phase: 'post_commit' })
  } finally {
    closeSync(opened.dirFd)
  }
  verifyCanonicalLegacyState({
    stateRoot,
    canonicalRel: 'active/sessions/swarm-sessions.json',
    evidence,
    allowBaseline: true
  })
  const target = readRegularFileAt(stateRoot, 'active/sessions/swarm-sessions.json')
  if (!target.exists) throw new ResolverError('missing_canonical_after_cutover', 'Canonical sessions registry is missing')
  return { authority: 'canonical', resolvedRel: 'active/sessions/swarm-sessions.json', data: JSON.parse(target.buffer.toString('utf8')) }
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

function verifyPostCutoverBaseline({ stateRoot, legacyRel, baselineManifest, verifiedManifest = null, committedDigest, operationId = null }) {
  let snapshot
  if (verifiedManifest) {
    const evidence = getVerifiedV1Evidence(verifiedManifest, {
      operation_id: operationId,
      manifest_digest: committedDigest
    })
    snapshot = evidence.snapshot
  } else {
    if (!baselineManifest) {
      throw new ResolverError(
        'missing_baseline_manifest',
        'Post-cutover operation requires an adapted V1 manifest or legacy baselineManifest'
      )
    }
    const normalized = normalizeBaselineManifest(baselineManifest)
    if (normalized.digest !== committedDigest) {
      throw new ResolverError(
        'manifest_digest_mismatch',
        'Supplied baselineManifest digest does not match committed marker/witness manifest_digest'
      )
    }
    snapshot = normalized.snapshot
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
  verifiedManifest = null,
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

    if (baselineManifest !== null || verifiedManifest !== null) {
      const snapshot = verifiedManifest
        ? getVerifiedV1Evidence(verifiedManifest).snapshot
        : normalizeBaselineManifest(baselineManifest).snapshot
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

  verifyPostCutoverBaseline({
    stateRoot, legacyRel, baselineManifest, verifiedManifest,
    committedDigest: manifest_digest,
    operationId: resolveAuthority({ stateRoot, witnessRoot, witnessRel, witnessPath }).operation_id
  })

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
  verifiedManifest = null,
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
  const { authority, manifest_digest, operation_id: cutoverOpId } = resolveAuthorityForManifest({
    stateRoot,
    witnessRoot,
    witnessRel,
    witnessPath,
    verifiedManifest
  })
  const targetRel = authority === 'canonical' ? canonicalRel : legacyRel
  if (authority === 'canonical') {
    verifyPostCutoverBaseline({
      stateRoot, legacyRel, baselineManifest, verifiedManifest,
      committedDigest: manifest_digest, operationId: cutoverOpId
    })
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


function baselineLegacyCounterpart(canonicalRel) {
  assertSafeRelativePath(canonicalRel)
  const mappings = [
    ['active/queue/active/', 'queue/active/'],
    ['active/sessions/', 'sessions/'],
    ['active/overnight/', 'overnight/'],
    ['active/relay/', 'relay/'],
    ['active/lessons/', 'lessons/'],
    ['active/handoffs/', 'handoffs/'],
    ['active/notifications/', 'notifications/'],
    ['active/repo-checkpoints/', 'repo-checkpoints/'],
    ['active/workflows/', 'workflows/'],
    ['active/identity/', 'identity/']
  ]
  for (const [canonicalPrefix, legacyPrefix] of mappings) {
    if (canonicalRel.startsWith(canonicalPrefix)) {
      const tail = canonicalRel.slice(canonicalPrefix.length)
      if (!tail) throw new ResolverError('baseline_path_invalid', 'Baseline target must name a file')
      return legacyPrefix + tail
    }
  }
  if (canonicalRel === 'active/workspace-index.json') return 'workspace-index.json'
  throw new ResolverError('baseline_namespace_not_allowlisted', 'Baseline-backed namespace rejected: ' + canonicalRel)
}

/** Update an existing migrated file outside the canonical-only creation allowlist. */
export function updateBaselineAtomic({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, legacyRel = null, content,
  journalRoot = stateRoot, journalRel = 'ledger/state-io-journal.jsonl'
}) {
  const evidence = getVerifiedV1Evidence(verifiedManifest)
  const mappedLegacyRel = baselineLegacyCounterpart(canonicalRel)
  if (legacyRel !== null && legacyRel !== mappedLegacyRel) {
    throw new ResolverError('baseline_mapping_mismatch', 'Requested legacy/canonical mapping does not match the layout registry')
  }
  const baseline = evidence.snapshot[mappedLegacyRel]
  if (typeof baseline !== 'string' || !SHA256_RE.test(baseline)) {
    throw new ResolverError('baseline_entry_missing', 'V1 manifest does not contain the baseline entry: ' + mappedLegacyRel)
  }
  const canonical = readRegularFileAt(stateRoot, canonicalRel)
  if (!canonical.exists) {
    throw new ResolverError('missing_canonical_after_cutover', 'Baseline-backed canonical file is missing: ' + canonicalRel)
  }
  return writeDualAtomic({
    stateRoot, witnessRoot, verifiedManifest, canonicalRel,
    legacyRel: mappedLegacyRel, content, journalRoot, journalRel
  })
}

/** Append a baseline-backed JSONL record only to its canonical copy. */
export function appendBaselineOnlyDurable({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, record, journalRoot = stateRoot
}) {
  const authority = resolveAuthorityForManifest({ stateRoot, witnessRoot, verifiedManifest })
  if (authority.authority !== 'canonical') {
    throw new ResolverError('canonical_authority_required', 'Baseline append requires committed canonical authority')
  }
  const evidence = getVerifiedV1Evidence(verifiedManifest, authority)
  const legacyRel = baselineLegacyCounterpart(canonicalRel)
  const expectedLegacyHash = evidence.snapshot[legacyRel]
  if (typeof expectedLegacyHash !== 'string' || !SHA256_RE.test(expectedLegacyHash)) {
    throw new ResolverError('baseline_entry_missing', 'V1 manifest does not contain the append baseline: ' + legacyRel)
  }
  const legacy = readRegularFileAt(stateRoot, legacyRel)
  if (!legacy.exists || sha256Buffer(legacy.buffer) !== expectedLegacyHash) {
    throw new ResolverError('legacy_baseline_changed', 'Retained legacy append baseline changed: ' + legacyRel)
  }
  const canonical = readRegularFileAt(stateRoot, canonicalRel)
  if (!canonical.exists) {
    throw new ResolverError('missing_canonical_after_cutover', 'Baseline-backed canonical append target is missing: ' + canonicalRel)
  }
  const opened = openPinnedParentDir(stateRoot, canonicalRel, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const target = fdPath(dirFd, opened.leaf)
  const payload = Buffer.from(JSON.stringify(record) + '\n', 'utf8')
  if (payload.length > 64 * 1024) {
    closeSync(dirFd)
    throw new ResolverError('append_record_too_large', 'Canonical JSONL records are limited to 64 KiB')
  }
  const attemptId = randomBytes(16).toString('hex')
  let fd = null
  let writeStarted = false
  try {
    appendCanonicalWriteJournal({
      journalRoot, operationId: authority.operation_id, attemptId, stage: 'attempted',
      targetRel: canonicalRel, expectedSha256: sha256Buffer(payload), commitState: 'attempting'
    })
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    const latestLegacy = readRegularFileAt(stateRoot, legacyRel)
    if (!latestLegacy.exists || sha256Buffer(latestLegacy.buffer) !== expectedLegacyHash) {
      throw new ResolverError('legacy_baseline_changed', 'Retained legacy append baseline changed: ' + legacyRel)
    }
    fd = openSync(target, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW || 0))
    if (!fstatSync(fd).isFile()) throw new ResolverError('not_a_file', 'Expected regular file: ' + canonicalRel)
    writeStarted = true
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd); fd = null
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendCanonicalWriteJournal({
      journalRoot, operationId: authority.operation_id, attemptId, stage: 'committed',
      targetRel: canonicalRel, expectedSha256: sha256Buffer(payload), commitState: 'committed'
    })
    return { authority: 'canonical', targetRel: canonicalRel, attemptId, legacyRel, baselineBacked: true }
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    const code = err instanceof ResolverError ? err.code : err?.code || 'io_error'
    try {
      appendCanonicalWriteJournal({
        journalRoot, operationId: authority.operation_id, attemptId,
        stage: writeStarted ? 'commit_uncertain' : 'failed_pre_commit',
        targetRel: canonicalRel, expectedSha256: sha256Buffer(payload),
        commitState: writeStarted ? 'commit_uncertain' : 'not_committed', errorCode: code
      })
    } catch {}
    if (writeStarted) throw new ResolverError('commit_uncertain_io_error', err.message, {
      attempt_id: attemptId, target_rel: canonicalRel, retry_safe: false
    })
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally {
    closeSync(dirFd)
  }
}

function appendCanonicalWriteJournal({ journalRoot, operationId, attemptId, stage, targetRel, expectedSha256, commitState, errorCode = null }) {
  appendDurableJournalEntry({
    journalRoot,
    journalRel: 'ledger/state-io-journal.jsonl',
    operationId,
    entry: {
      attempt_id: attemptId,
      stage,
      target_rel: targetRel,
      ...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}),
      commit_state: commitState,
      retry_safe: stage === 'failed_pre_commit',
      ...(errorCode ? { error_code: errorCode } : {})
    }
  })
}

function canonicalWriteContext({ stateRoot, witnessRoot, verifiedManifest, canonicalRel, allowBaseline = false }) {
  const authority = resolveAuthorityForManifest({ stateRoot, witnessRoot, verifiedManifest })
  if (authority.authority !== 'canonical') {
    throw new ResolverError('canonical_authority_required', 'Canonical writes require committed canonical authority')
  }
  const evidence = getVerifiedV1Evidence(verifiedManifest, authority)
  const legacy = verifyCanonicalLegacyState({ stateRoot, canonicalRel, evidence, allowBaseline })
  return { authority, evidence, legacy }
}

/** Create a new canonical-only file with an atomic no-replace hard-link commit. */
export function createCanonicalOnlyAtomic({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, content, journalRoot = stateRoot
}) {
  const { authority } = canonicalWriteContext({ stateRoot, witnessRoot, verifiedManifest, canonicalRel })
  const opened = openPinnedParentDir(stateRoot, canonicalRel, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const leaf = opened.leaf
  const pinned = fstatSync(dirFd)
  const attemptId = randomBytes(16).toString('hex')
  const tmpPath = fdPath(dirFd, leaf + '.tmp.' + process.pid + '.' + randomBytes(10).toString('hex'))
  const targetPath = fdPath(dirFd, leaf)
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const digest = sha256Buffer(payload)
  let fd = null
  let commitStarted = false
  try {
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'attempted', targetRel: canonicalRel, expectedSha256: digest, commitState: 'attempting' })
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd); fd = null
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    verifyCanonicalLegacyState({ stateRoot, canonicalRel, evidence: getVerifiedV1Evidence(verifiedManifest) })
    try {
      linkSync(tmpPath, targetPath)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new ResolverError('canonical_target_exists', 'Canonical target already exists: ' + canonicalRel)
      }
      throw error
    }
    commitStarted = true
    unlinkSync(tmpPath)
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'committed', targetRel: canonicalRel, expectedSha256: digest, commitState: 'committed' })
    return { authority: 'canonical', targetRel: canonicalRel, attemptId }
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    try { unlinkSync(tmpPath) } catch {}
    const code = err instanceof ResolverError ? err.code : err?.code || 'io_error'
    try {
      appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: commitStarted ? 'commit_uncertain' : 'failed_pre_commit', targetRel: canonicalRel, expectedSha256: digest, commitState: commitStarted ? 'commit_uncertain' : 'not_committed', errorCode: code })
    } catch {}
    if (commitStarted) throw new ResolverError('commit_uncertain_io_error', err.message, { attempt_id: attemptId, target_rel: canonicalRel, retry_safe: false })
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally {
    closeSync(dirFd)
  }
}

/** Update a canonical-only file with hash-based compare-and-set. */
export function updateCanonicalOnlyAtomic({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, content, expectedSha256, journalRoot = stateRoot
}) {
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
    throw new ResolverError('expected_hash_required', 'Canonical update requires expectedSha256')
  }
  const { authority } = canonicalWriteContext({ stateRoot, witnessRoot, verifiedManifest, canonicalRel })
  const opened = openPinnedParentDir(stateRoot, canonicalRel, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const leaf = opened.leaf
  const targetPath = fdPath(dirFd, leaf)
  const pinned = fstatSync(dirFd)
  const currentFd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    if (!fstatSync(currentFd).isFile()) throw new ResolverError('not_a_file', 'Expected regular file: ' + canonicalRel)
    if (sha256Buffer(readFileSync(currentFd)) !== expectedSha256) {
      throw new ResolverError('canonical_revision_conflict', 'Canonical content changed: ' + canonicalRel)
    }
  } finally { closeSync(currentFd) }
  const attemptId = randomBytes(16).toString('hex')
  const tmpPath = fdPath(dirFd, leaf + '.tmp.' + process.pid + '.' + randomBytes(10).toString('hex'))
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
  const digest = sha256Buffer(payload)
  let fd = null
  let commitStarted = false
  try {
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'attempted', targetRel: canonicalRel, expectedSha256: digest, commitState: 'attempting' })
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd); fd = null
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    verifyCanonicalLegacyState({ stateRoot, canonicalRel, evidence: getVerifiedV1Evidence(verifiedManifest) })
    const confirmFd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      if (sha256Buffer(readFileSync(confirmFd)) !== expectedSha256) {
        throw new ResolverError('canonical_revision_conflict', 'Canonical content changed before update: ' + canonicalRel)
      }
    } finally { closeSync(confirmFd) }
    commitStarted = true
    renameSync(tmpPath, targetPath)
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'committed', targetRel: canonicalRel, expectedSha256: digest, commitState: 'committed' })
    return { authority: 'canonical', targetRel: canonicalRel, attemptId }
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    try { unlinkSync(tmpPath) } catch {}
    const code = err instanceof ResolverError ? err.code : err?.code || 'io_error'
    try {
      appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: commitStarted ? 'commit_uncertain' : 'failed_pre_commit', targetRel: canonicalRel, expectedSha256: digest, commitState: commitStarted ? 'commit_uncertain' : 'not_committed', errorCode: code })
    } catch {}
    if (commitStarted) throw new ResolverError('commit_uncertain_io_error', err.message, { attempt_id: attemptId, target_rel: canonicalRel, retry_safe: false })
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally { closeSync(dirFd) }
}

/** Delete an ephemeral canonical-only file with owner-side hash CAS and durable journaling. */
export function deleteCanonicalOnlyAtomic({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, expectedSha256, journalRoot = stateRoot
}) {
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
    throw new ResolverError('expected_hash_required', 'Canonical delete requires expectedSha256')
  }
  const { authority } = canonicalWriteContext({ stateRoot, witnessRoot, verifiedManifest, canonicalRel })
  const opened = openPinnedParentDir(stateRoot, canonicalRel, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const targetPath = fdPath(dirFd, opened.leaf)
  const pinned = fstatSync(dirFd)
  const attemptId = randomBytes(16).toString('hex')
  let commitStarted = false
  try {
    const currentFd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      if (!fstatSync(currentFd).isFile()) throw new ResolverError('not_a_file', 'Expected regular file: ' + canonicalRel)
      if (sha256Buffer(readFileSync(currentFd)) !== expectedSha256) {
        throw new ResolverError('canonical_revision_conflict', 'Canonical content changed: ' + canonicalRel)
      }
    } finally { closeSync(currentFd) }
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'attempted', targetRel: canonicalRel, expectedSha256, commitState: 'attempting' })
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    verifyCanonicalLegacyState({ stateRoot, canonicalRel, evidence: getVerifiedV1Evidence(verifiedManifest) })
    const confirmFd = openSync(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      if (sha256Buffer(readFileSync(confirmFd)) !== expectedSha256) {
        throw new ResolverError('canonical_revision_conflict', 'Canonical content changed before delete: ' + canonicalRel)
      }
    } finally { closeSync(confirmFd) }
    commitStarted = true
    unlinkSync(targetPath)
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'committed', targetRel: canonicalRel, expectedSha256, commitState: 'committed' })
    return { authority: 'canonical', targetRel: canonicalRel, attemptId }
  } catch (err) {
    const code = err instanceof ResolverError ? err.code : err?.code || 'io_error'
    try {
      appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: commitStarted ? 'commit_uncertain' : 'failed_pre_commit', targetRel: canonicalRel, expectedSha256, commitState: commitStarted ? 'commit_uncertain' : 'not_committed', errorCode: code })
    } catch {}
    if (commitStarted) throw new ResolverError('commit_uncertain_io_error', err.message, { attempt_id: attemptId, target_rel: canonicalRel, retry_safe: false })
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally { closeSync(dirFd) }
}

/** Append one durable JSONL record; baseline-backed logs append only to canonical copies. */
export function appendCanonicalOnlyDurable({
  stateRoot, witnessRoot, verifiedManifest, canonicalRel, record, journalRoot = stateRoot
}) {
  const { authority, legacy } = canonicalWriteContext({
    stateRoot, witnessRoot, verifiedManifest, canonicalRel, allowBaseline: true
  })
  const opened = openPinnedParentDir(stateRoot, canonicalRel, { allowMissingParent: false })
  const dirFd = opened.dirFd
  const targetPath = fdPath(dirFd, opened.leaf)
  if (legacy.baselineBacked) {
    const existing = readRegularFileAt(stateRoot, canonicalRel)
    if (!existing.exists) {
      closeSync(dirFd)
      throw new ResolverError('missing_canonical_after_cutover', 'Baseline-backed append target is missing: ' + canonicalRel)
    }
  }
  const payload = Buffer.from(JSON.stringify(record) + '\n', 'utf8')
  if (payload.length > 64 * 1024) {
    closeSync(dirFd)
    throw new ResolverError('append_record_too_large', 'Canonical JSONL records are limited to 64 KiB')
  }
  const attemptId = randomBytes(16).toString('hex')
  let fd = null
  let writeStarted = false
  try {
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'attempted', targetRel: canonicalRel, expectedSha256: sha256Buffer(payload), commitState: 'attempting' })
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
    verifyCanonicalLegacyState({
      stateRoot, canonicalRel, evidence: getVerifiedV1Evidence(verifiedManifest), allowBaseline: true
    })
    fd = openSync(targetPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600)
    if (!fstatSync(fd).isFile()) throw new ResolverError('not_a_file', 'Expected regular file: ' + canonicalRel)
    writeStarted = true
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd); fd = null
    fsyncSync(dirFd)
    verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
    appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: 'committed', targetRel: canonicalRel, expectedSha256: sha256Buffer(payload), commitState: 'committed' })
    return { authority: 'canonical', targetRel: canonicalRel, attemptId, legacyRel: legacy.legacyRel, baselineBacked: legacy.baselineBacked }
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    const code = err instanceof ResolverError ? err.code : err?.code || 'io_error'
    try {
      appendCanonicalWriteJournal({ journalRoot, operationId: authority.operation_id, attemptId, stage: writeStarted ? 'commit_uncertain' : 'failed_pre_commit', targetRel: canonicalRel, expectedSha256: sha256Buffer(payload), commitState: writeStarted ? 'commit_uncertain' : 'not_committed', errorCode: code })
    } catch {}
    if (writeStarted) throw new ResolverError('commit_uncertain_io_error', err.message, { attempt_id: attemptId, target_rel: canonicalRel, retry_safe: false })
    if (err instanceof ResolverError) throw err
    throw new ResolverError('io_error', err.message, { attempt_id: attemptId, retry_safe: true })
  } finally { closeSync(dirFd) }
}

const HISTORICAL_GEN2_COMPATIBILITY = Object.freeze({
  operation_id: '18abb305-2f62-45ec-9d98-07d460327b91',
  pairs: Object.freeze([
    Object.freeze({
      schema_version: '1.0.0', action: 'repair_telemetry_sync_authorized_20261210',
      target_rel: 'overnight/overnight-report.json',
      expected_sha256: '4e92a79325b49cf8a8c3f3559688193b676ddb717b20df4002e0bccbd3835d67',
      attempted_timestamp: '2026-12-10T04:00:35.855Z', committed_timestamp: '2026-12-10T04:00:35.889Z'
    }),
    Object.freeze({
      schema_version: '1.0.0', action: 'repair_rebaseline_authorized_20261210',
      target_rel: 'pre-migration-manifest-v2.json',
      expected_sha256: '2a95b998fa8f86656109eea6b1e65582827b2ffac265bd96784610e58a2c5408',
      attempted_timestamp: '2026-12-10T04:00:35.925Z', committed_timestamp: '2026-12-10T04:00:35.952Z'
    })
  ]),
  standalone: Object.freeze([
    Object.freeze({
      schema_version: '1.0.0', action: 'registry_observation_refresh_authorized_20261210',
      target_rel: 'active/sessions/swarm-sessions.json',
      expected_sha256: '5d8eb9abba820adcf0ab79ecd7fdff82fccd51cc003094dc1ea675fd911441b3',
      timestamp: '2026-12-10T05:07:45.000Z'
    }),
    Object.freeze({
      schema_version: '1.0.0', action: 'session_observation_refresh_authorized_20261210',
      target_rel: 'active/sessions/swarm-sessions.json',
      expected_sha256: '29882711606d672944cbf6113353cbcd84a892f71624b40ba4505bd1755bdab2',
      timestamp: '2026-12-10T05:34:58.000Z'
    })
  ])
})

function exactHistoricalFields(entry, expected, stage, timestamp) {
  const keys = ['schema_version', 'operation_id', 'timestamp', 'stage', 'target_rel', 'action', 'expected_sha256', 'commit_state']
  if (Object.keys(entry).sort().join('|') !== keys.sort().join('|')) return false
  return entry.schema_version === expected.schema_version
    && entry.operation_id === HISTORICAL_GEN2_COMPATIBILITY.operation_id
    && entry.timestamp === timestamp
    && entry.stage === stage
    && entry.target_rel === expected.target_rel
    && entry.action === expected.action
    && entry.expected_sha256 === expected.expected_sha256
    && entry.commit_state === (stage === 'attempted' ? 'attempting' : 'committed')
}

function classifyHistoricalCompatibility(entries) {
  const missingId = entries.filter(({ entry }) => typeof entry.attempt_id !== 'string' || !entry.attempt_id)
  const classified = new Set()
  const pairs = []
  const standalone = []
  const unresolved = []

  for (const descriptor of HISTORICAL_GEN2_COMPATIBILITY.pairs) {
    const candidates = missingId.filter(({ entry }) => entry.action === descriptor.action || entry.target_rel === descriptor.target_rel)
    const attempted = candidates.find(({ entry, line }) => !classified.has(line)
      && exactHistoricalFields(entry, descriptor, 'attempted', descriptor.attempted_timestamp))
    const committed = candidates.find(({ entry, line }) => !classified.has(line)
      && exactHistoricalFields(entry, descriptor, 'committed', descriptor.committed_timestamp))
    if (attempted && committed && attempted.line < committed.line) {
      classified.add(attempted.line)
      classified.add(committed.line)
      pairs.push({ action: descriptor.action, target_rel: descriptor.target_rel, stages: ['attempted', 'committed'], lines: [attempted.line, committed.line] })
    } else if (attempted && !committed) {
      classified.add(attempted.line)
      unresolved.push({ line: attempted.line, action: descriptor.action, target_rel: descriptor.target_rel, last_stage: 'attempted', reason: 'historical_pair_missing_commit' })
    }
  }

  for (const descriptor of HISTORICAL_GEN2_COMPATIBILITY.standalone) {
    const match = missingId.find(({ entry, line }) => !classified.has(line)
      && exactHistoricalFields(entry, descriptor, 'committed', descriptor.timestamp))
    if (match) {
      classified.add(match.line)
      standalone.push({ line: match.line, action: descriptor.action, target_rel: descriptor.target_rel, stage: 'committed' })
    }
  }

  const unclassified = missingId.filter(({ line }) => !classified.has(line))
  if (unclassified.length) {
    throw new ResolverError('unclassified_state_io_journal_entry', 'State I/O journal contains non-allowlisted or malformed attempt_id-less entries', {
      lines: unclassified.map(({ line }) => line)
    })
  }
  return { pairs, standalone, unresolved, count: pairs.reduce((n, pair) => n + pair.lines.length, 0) + standalone.length }
}

export function inspectCanonicalWriteJournal({ stateRoot, operationId }) {
  if (typeof operationId !== 'string' || !operationId) throw new ResolverError('missing_operation_id', 'operationId is mandatory for canonical write journal inspection')
  const entries = readDurableJournal({
    journalRoot: stateRoot,
    journalRel: 'ledger/state-io-journal.jsonl',
    requireExists: false,
    includeLineNumbers: true
  }).filter(({ entry }) => entry.operation_id === operationId)
  const compatibility = classifyHistoricalCompatibility(entries)
  const attempts = new Map()
  for (const { entry } of entries) {
    const id = entry.attempt_id
    if (typeof id !== 'string' || !id) continue
    if (!attempts.has(id)) attempts.set(id, [])
    attempts.get(id).push(entry)
  }
  const unresolved = compatibility.unresolved.map((item) => ({ ...item, retry_safe: false, compatibility: true }))
  for (const [attemptId, events] of attempts) {
    const last = events[events.length - 1]
    const known = events.every((entry) => WRITE_ATTEMPT_STAGES.has(entry.stage))
    if (!known || !['committed', 'failed_pre_commit'].includes(last.stage)) {
      unresolved.push({ attempt_id: attemptId, target_rel: last.target_rel || null, last_stage: last.stage || null, retry_safe: false })
    }
  }
  return {
    status: unresolved.length ? 'blocked' : 'clean',
    operation_id: operationId,
    attempts: attempts.size,
    unresolved,
    compatibility: {
      count: compatibility.count,
      pairs: compatibility.pairs,
      standalone: compatibility.standalone,
      unresolved: compatibility.unresolved
    }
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

export function readDurableJournal({ journalRoot, journalRel = DEFAULT_JOURNAL_REL, requireExists = false, includeLineNumbers = false }) {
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

  const lines = buffer.toString('utf8').split('\n')
  const parsed = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line)
      parsed.push(includeLineNumbers ? { entry, line: index + 1 } : entry)
    } catch {
      throw new ResolverError('malformed_journal', `Malformed JSONL in durable journal at line ${index + 1}`)
    }
  }
  return parsed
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

// Objective: Pure manifest algebra for the dual-path state-root resolver.
// Requirements: Zero host I/O. Manifests and records are values; digests are deterministic.
// Relevant Files: scripts/swarm-state-dual-resolver.mjs (adapter), scripts/swarm-state-manifest-core.mjs
// Important Context: Extracted from the F4 dual-path resolver without behavior change.
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'

export const CUTOVER_V2_SCHEMA_VERSION = '2.0.0'

export const BASELINE_ABSENT_SENTINEL = '__ABSENT__'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const SHA256_RE = /^[a-f0-9]{64}$/

const FORBIDDEN_MANIFEST_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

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

export const VERIFIED_V1_MANIFESTS = new WeakMap()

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

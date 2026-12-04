#!/usr/bin/env node
/**
 * F4 Phase C3 — Dedicated One-Time 6-Destination C1 Rebase Writer.
 *
 * Reconciles the six explicitly authorized post-V1 diverged legacy files into
 * canonical state, writes the strengthened c1-reconciliation-receipt.json,
 * records every write attempt in the independent c1-rebase-journal.jsonl,
 * and commits Generation-2 authority (pre-migration-manifest-v2.json,
 * cutover-commit-witness-v2.json, active/.migration-cutover-v2.json)
 * while preserving all V1 artifacts untouched.
 */
import Database from 'better-sqlite3'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import {
  CUTOVER_MARKER_V2_REL,
  CUTOVER_V2_SCHEMA_VERSION,
  DEFAULT_C1_JOURNAL_REL,
  DEFAULT_C1_RECEIPT_REL,
  DEFAULT_MANIFEST_V2_REL,
  DEFAULT_WITNESS_V2_REL,
  ResolverError,
  adaptMigrationManifestV1,
  adaptMigrationManifestV2,
  appendDurableJournalEntry,
  computeMigrationManifestV2Digest,
  resolveAuthority,
  sha256Buffer,
  verifyPinnedDirIdentity,
  writeCutoverMarkerV2Atomic
} from './swarm-state-dual-resolver.mjs'

export const C1_REBASE_ALLOWLIST = Object.freeze([
  Object.freeze({
    legacyRel: 'lessons/decision-lessons.jsonl',
    canonicalRel: 'active/lessons/decision-lessons.jsonl',
    action: 'jsonl_suffix_append'
  }),
  Object.freeze({
    legacyRel: 'lifecycle-transitions.jsonl',
    canonicalRel: 'ledger/lifecycle-transitions.jsonl',
    action: 'jsonl_suffix_append'
  }),
  Object.freeze({
    legacyRel: 'overnight/overnight-report.json',
    canonicalRel: 'active/overnight/overnight-report.json',
    action: 'telemetry_sync'
  }),
  Object.freeze({
    legacyRel: 'overnight/last-tick-status.txt',
    canonicalRel: 'active/overnight/last-tick-status.txt',
    action: 'telemetry_sync'
  }),
  Object.freeze({
    legacyRel: 'overnight/cron.log',
    canonicalRel: 'active/overnight/cron.log',
    action: 'telemetry_sync'
  }),
  Object.freeze({
    legacyRel: 'queue/cases/cases.sqlite',
    canonicalRel: 'active/queue/cases/cases.sqlite',
    action: 'sqlite_decision'
  })
])

const ALLOWLIST_BY_CANONICAL = new Map(C1_REBASE_ALLOWLIST.map((item) => [item.canonicalRel, item]))
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SQLITE_CHANGED_COLUMNS = Object.freeze(['payload_json', 'updated_at'])

function openPinnedParentDir(rootDir, relPath) {
  const parts = relPath.split('/').filter(Boolean)
  const dirSegments = parts.slice(0, -1)
  const leaf = parts[parts.length - 1]
  const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0)
  let curFd = openSync(rootDir, dirFlags)
  for (const seg of dirSegments) {
    let nextFd
    try {
      nextFd = openSync(`/proc/self/fd/${curFd}/${seg}`, dirFlags)
    } catch (err) {
      closeSync(curFd)
      if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
        throw new ResolverError('symlink_rejected', `Symlink or non-directory rejected at ${seg}`)
      }
      throw new ResolverError('io_error', err.message)
    }
    closeSync(curFd)
    curFd = nextFd
  }
  return { dirFd: curFd, leaf }
}

function readRegularBytesAt(rootDir, relPath) {
  const { dirFd, leaf } = openPinnedParentDir(rootDir, relPath)
  try {
    const fd = openSync(`/proc/self/fd/${dirFd}/${leaf}`, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const st = fstatSync(fd)
      if (!st.isFile()) throw new ResolverError('not_a_file', `Expected regular file at ${relPath}`)
      return readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (err) {
    if (err instanceof ResolverError) throw err
    if (err && err.code === 'ELOOP') throw new ResolverError('symlink_rejected', `Symlink rejected at ${relPath}`)
    throw new ResolverError('io_error', err.message)
  } finally {
    closeSync(dirFd)
  }
}

function validateJsonlSuffix(suffixBuf, relPath) {
  if (suffixBuf.length === 0) return
  const text = suffixBuf.toString('utf8')
  if (!text.endsWith('\n')) {
    throw new ResolverError('invalid_jsonl_suffix', `JSONL suffix must be newline-terminated for ${relPath}`)
  }
  const lines = text.split('\n').slice(0, -1)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    try {
      JSON.parse(lines[i])
    } catch {
      throw new ResolverError('invalid_jsonl_suffix', `Malformed JSONL suffix line ${i + 1} for ${relPath}`)
    }
  }
}

function sqliteIntegrityOk(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    const rows = db.pragma('integrity_check')
    return Array.isArray(rows) && rows.length === 1 && Object.values(rows[0])[0] === 'ok'
  } finally {
    db.close()
  }
}

async function sqliteOnlineBackup(sourcePath, destPath) {
  const db = new Database(sourcePath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    await db.backup(destPath)
  } finally {
    db.close()
  }
  if (!sqliteIntegrityOk(destPath)) {
    throw new ResolverError('sqlite_backup_integrity_failed', `SQLite online backup failed integrity check: ${destPath}`)
  }
  const buf = readFileSync(destPath)
  return sha256Buffer(buf)
}

function writeAtomicJsonAtRoot(rootDir, relPath, obj) {
  const { dirFd, leaf } = openPinnedParentDir(rootDir, relPath)
  const tmpPath = `/proc/self/fd/${dirFd}/${leaf}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  const targetPath = `/proc/self/fd/${dirFd}/${leaf}`
  const payload = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  let fd = null
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    writeFileSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmpPath, targetPath)
    fsyncSync(dirFd)
    return sha256Buffer(payload)
  } catch (err) {
    if (fd !== null) try { closeSync(fd) } catch {}
    try { unlinkSync(tmpPath) } catch {}
    throw err
  } finally {
    closeSync(dirFd)
  }
}

/**
 * Execute the one-time, six-destination C1 rebase and commit Generation-2 authority.
 */
export async function executeC1Rebase({
  stateRoot,
  manifestRoot,
  witnessRoot = manifestRoot,
  operationId = randomUUID(),
  targets = C1_REBASE_ALLOWLIST.map((item) => item.canonicalRel),
  provenance = 'c1-audited-rebase',
  sqliteDecision = null,
  sqliteRedactedRecordId = null,
  cutoverAt = new Date().toISOString()
}) {
  if (typeof operationId !== 'string' || !UUID_RE.test(operationId)) {
    throw new ResolverError('invalid_c1_operation_id', 'C1 operationId must be a UUID')
  }
  if (typeof cutoverAt !== 'string' || !cutoverAt.endsWith('Z') || Number.isNaN(Date.parse(cutoverAt))) {
    throw new ResolverError('invalid_c1_cutover_at', 'C1 cutoverAt must be a valid ISO-8601 UTC timestamp')
  }

  // 1. Enforce one-time execution: fail closed if V2 marker or witness already exists
  if (existsSync(join(stateRoot, CUTOVER_MARKER_V2_REL)) || existsSync(join(witnessRoot, DEFAULT_WITNESS_V2_REL))) {
    throw new ResolverError('c1_rebase_already_committed', 'Generation-2 authority already exists; C1 rebase is one-time only')
  }

  // 2. Enforce exact 6-destination allowlist
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new ResolverError('c1_targets_required', 'C1 rebase requires explicit allowlisted targets')
  }
  if (new Set(targets).size !== targets.length) {
    throw new ResolverError('c1_duplicate_destination', 'C1 rebase targets must not contain duplicates')
  }
  const selected = []
  for (const canonicalRel of targets) {
    const entry = ALLOWLIST_BY_CANONICAL.get(canonicalRel)
    if (!entry) {
      throw new ResolverError('c1_destination_not_allowlisted', `C1 rebase destination not allowlisted: ${canonicalRel}`)
    }
    selected.push(entry)
  }
  if (selected.length !== C1_REBASE_ALLOWLIST.length
    || C1_REBASE_ALLOWLIST.some((item) => !selected.some((candidate) => candidate.canonicalRel === item.canonicalRel))) {
    throw new ResolverError('c1_targets_incomplete', 'A successful C1 rebase must include all six allowlisted destinations exactly once')
  }

  // 3. Verify immutable V1 manifest, marker, and witness
  const v1Raw = JSON.parse(readRegularBytesAt(manifestRoot, 'pre-migration-manifest.json').toString('utf8'))
  const verifiedV1 = adaptMigrationManifestV1(v1Raw)
  const v1Authority = resolveAuthority({ stateRoot, witnessRoot })
  if (v1Authority.authority !== 'canonical'
    || v1Authority.operation_id !== verifiedV1.operation_id
    || v1Authority.manifest_digest !== verifiedV1.manifest_digest) {
    throw new ResolverError('v1_authority_mismatch', 'Verified V1 manifest does not match V1 marker/witness authority')
  }

  const v1ByLegacy = new Map(v1Raw.entries.filter((e) => e.file_type === 'file').map((e) => [e.rel_path, e.sha256]))

  // Preflight every destination and the SQLite decision/backups before the first canonical mutation.
  const sqliteItem = selected.find((s) => s.action === 'sqlite_decision')
  if (!sqliteItem || (sqliteDecision !== 'promote_legacy' && sqliteDecision !== 'retain_canonical')) {
    throw new ResolverError('sqlite_decision_required', 'Explicit sqliteDecision (promote_legacy | retain_canonical) is required')
  }
  const legacyDbPath = join(stateRoot, sqliteItem.legacyRel)
  const canonicalDbPath = join(stateRoot, sqliteItem.canonicalRel)
  readRegularBytesAt(stateRoot, sqliteItem.legacyRel)
  readRegularBytesAt(stateRoot, sqliteItem.canonicalRel)
  if (!sqliteIntegrityOk(legacyDbPath)) throw new ResolverError('sqlite_legacy_integrity_failed', 'Legacy cases.sqlite failed integrity_check')
  if (!sqliteIntegrityOk(canonicalDbPath)) throw new ResolverError('sqlite_canonical_integrity_failed', 'Canonical cases.sqlite failed integrity_check')
  const backupDir = join(manifestRoot, 'c1-sqlite-backups')
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const legacyBackupRel = 'c1-sqlite-backups/legacy-cases-' + operationId + '.sqlite'
  const canonicalBackupRel = 'c1-sqlite-backups/canonical-cases-' + operationId + '.sqlite'
  const legacyBackupSha = await sqliteOnlineBackup(legacyDbPath, join(manifestRoot, legacyBackupRel))
  const canonicalBackupSha = await sqliteOnlineBackup(canonicalDbPath, join(manifestRoot, canonicalBackupRel))

  for (const item of selected.filter((s) => s.action !== 'sqlite_decision')) {
    const v1Hash = v1ByLegacy.get(item.legacyRel)
    if (!v1Hash) throw new ResolverError('v1_baseline_missing', 'V1 manifest missing baseline for ' + item.legacyRel)
    const legacyBuf = readRegularBytesAt(stateRoot, item.legacyRel)
    const canonicalPreBuf = readRegularBytesAt(stateRoot, item.canonicalRel)
    if (sha256Buffer(canonicalPreBuf) !== v1Hash) throw new ResolverError('canonical_preimage_mismatch', 'Canonical preimage does not match V1 hash for ' + item.canonicalRel)
    if (item.action === 'jsonl_suffix_append') {
      if (legacyBuf.length < canonicalPreBuf.length || !legacyBuf.subarray(0, canonicalPreBuf.length).equals(canonicalPreBuf)) {
        throw new ResolverError('legacy_prefix_mismatch', 'Frozen legacy file does not start with V1 prefix for ' + item.legacyRel)
      }
      validateJsonlSuffix(legacyBuf.subarray(canonicalPreBuf.length), item.legacyRel)
    }
  }

  // 4. Reconcile the 5 regular-file destinations with strict preimage & CAS checks
  const fileReceipts = []
  const updatedLegacyHashes = new Map()

  for (const item of selected.filter((s) => s.action !== 'sqlite_decision')) {
    const v1Hash = v1ByLegacy.get(item.legacyRel)
    if (!v1Hash) {
      throw new ResolverError('v1_baseline_missing', `V1 manifest missing baseline for ${item.legacyRel}`)
    }
    const legacyBuf = readRegularBytesAt(stateRoot, item.legacyRel)
    const canonicalPreBuf = readRegularBytesAt(stateRoot, item.canonicalRel)
    const canonicalPreHash = sha256Buffer(canonicalPreBuf)
    if (canonicalPreHash !== v1Hash) {
      throw new ResolverError('canonical_preimage_mismatch', `Canonical preimage does not match V1 hash for ${item.canonicalRel}`)
    }
    const frozenLegacyHash = sha256Buffer(legacyBuf)
    const attemptId = randomBytes(16).toString('hex')
    const { dirFd, leaf } = openPinnedParentDir(stateRoot, item.canonicalRel)
    const pinnedSt = fstatSync(dirFd)
    let commitStarted = false
    let suffixHash = null
    let expectedSha256 = v1Hash
    let canonicalPostHash = canonicalPreHash

    try {
      if (item.action === 'jsonl_suffix_append') {
        if (legacyBuf.length < canonicalPreBuf.length
          || !legacyBuf.subarray(0, canonicalPreBuf.length).equals(canonicalPreBuf)) {
          throw new ResolverError('legacy_prefix_mismatch', `Frozen legacy file does not start with V1 prefix for ${item.legacyRel}`)
        }
        const suffixBuf = legacyBuf.subarray(canonicalPreBuf.length)
        validateJsonlSuffix(suffixBuf, item.legacyRel)
        suffixHash = suffixBuf.length > 0 ? sha256Buffer(suffixBuf) : null
        const expectedPostBuf = Buffer.concat([canonicalPreBuf, suffixBuf])
        const expectedPostHash = sha256Buffer(expectedPostBuf)
        expectedSha256 = expectedPostHash

        appendDurableJournalEntry({
          journalRoot: witnessRoot,
          journalRel: DEFAULT_C1_JOURNAL_REL,
          operationId,
          entry: {
            attempt_id: attemptId,
            stage: 'attempted',
            target_rel: item.canonicalRel,
            action: item.action,
            expected_sha256: expectedPostHash,
            pinned_dir_dev: pinnedSt.dev,
            pinned_dir_ino: pinnedSt.ino,
            commit_state: 'attempting'
          }
        })
        verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: item.canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
        if (suffixBuf.length > 0) {
          const fd = openSync(`/proc/self/fd/${dirFd}/${leaf}`, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW || 0))
          try {
            commitStarted = true
            writeFileSync(fd, suffixBuf)
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
          fsyncSync(dirFd)
        }
        verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: item.canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
        const postBuf = readRegularBytesAt(stateRoot, item.canonicalRel)
        canonicalPostHash = sha256Buffer(postBuf)
        if (canonicalPostHash !== expectedPostHash) {
          throw new ResolverError('c1_post_verify_mismatch', `Post-append digest mismatch for ${item.canonicalRel}`)
        }
      } else if (item.action === 'telemetry_sync') {
        expectedSha256 = frozenLegacyHash
        const tmpPath = `/proc/self/fd/${dirFd}/${leaf}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
        const targetPath = `/proc/self/fd/${dirFd}/${leaf}`
        appendDurableJournalEntry({
          journalRoot: witnessRoot,
          journalRel: DEFAULT_C1_JOURNAL_REL,
          operationId,
          entry: {
            attempt_id: attemptId,
            stage: 'attempted',
            target_rel: item.canonicalRel,
            action: item.action,
            expected_sha256: frozenLegacyHash,
            pinned_dir_dev: pinnedSt.dev,
            pinned_dir_ino: pinnedSt.ino,
            commit_state: 'attempting'
          }
        })
        let fd = null
        try {
          fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
          writeFileSync(fd, legacyBuf)
          fsyncSync(fd)
          closeSync(fd)
          fd = null
          verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: item.canonicalRel, pinnedDirFd: dirFd, phase: 'pre_commit' })
          if (sha256Buffer(readRegularBytesAt(stateRoot, item.canonicalRel)) !== v1Hash) {
            throw new ResolverError('canonical_preimage_mismatch', `Canonical preimage changed before commit for ${item.canonicalRel}`)
          }
          commitStarted = true
          renameSync(tmpPath, targetPath)
          fsyncSync(dirFd)
          verifyPinnedDirIdentity({ rootDir: stateRoot, relPath: item.canonicalRel, pinnedDirFd: dirFd, phase: 'post_commit' })
          canonicalPostHash = sha256Buffer(readRegularBytesAt(stateRoot, item.canonicalRel))
        } catch (err) {
          if (fd !== null) try { closeSync(fd) } catch {}
          try { unlinkSync(tmpPath) } catch {}
          throw err
        }
      }

      appendDurableJournalEntry({
        journalRoot: witnessRoot,
        journalRel: DEFAULT_C1_JOURNAL_REL,
        operationId,
        entry: {
          attempt_id: attemptId,
          stage: 'committed',
          target_rel: item.canonicalRel,
          action: item.action,
          expected_sha256: canonicalPostHash,
          pinned_dir_dev: pinnedSt.dev,
          pinned_dir_ino: pinnedSt.ino,
          commit_state: 'committed'
        }
      })

      updatedLegacyHashes.set(item.legacyRel, frozenLegacyHash)
      fileReceipts.push({
        legacy_rel: item.legacyRel,
        canonical_rel: item.canonicalRel,
        action: item.action,
        provenance,
        v1_legacy_sha256: v1Hash,
        frozen_legacy_sha256: frozenLegacyHash,
        canonical_pre_sha256: canonicalPreHash,
        canonical_post_sha256: canonicalPostHash,
        suffix_sha256: suffixHash,
        journal_attempt_id: attemptId,
        verified: true
      })
    } catch (err) {
      try {
        appendDurableJournalEntry({
          journalRoot: witnessRoot,
          journalRel: DEFAULT_C1_JOURNAL_REL,
          operationId,
          entry: {
            attempt_id: attemptId,
            stage: commitStarted ? 'commit_uncertain' : 'failed_pre_commit',
            target_rel: item.canonicalRel,
            action: item.action,
            expected_sha256: expectedSha256,
            pinned_dir_dev: pinnedSt.dev,
            pinned_dir_ino: pinnedSt.ino,
            commit_state: commitStarted ? 'commit_uncertain' : 'not_committed',
            error_code: err instanceof ResolverError ? err.code : err?.code || 'io_error'
          }
        })
      } catch {}
      throw err
    } finally {
      closeSync(dirFd)
    }
  }

  // 5. Reconcile SQLite (WAL-safe online backups + mandatory explicit operator decision)
  let sqliteReceipt = null
  if (sqliteItem) {
    const sqliteAttemptId = randomBytes(16).toString('hex')
    const sqliteParent = openPinnedParentDir(stateRoot, sqliteItem.canonicalRel)
    const sqlitePinned = fstatSync(sqliteParent.dirFd)
    appendDurableJournalEntry({
      journalRoot: witnessRoot,
      journalRel: DEFAULT_C1_JOURNAL_REL,
      operationId,
      entry: {
        attempt_id: sqliteAttemptId,
        stage: 'attempted',
        target_rel: sqliteItem.canonicalRel,
        action: sqliteItem.action,
        expected_sha256: v1ByLegacy.get(sqliteItem.legacyRel),
        pinned_dir_dev: sqlitePinned.dev,
        pinned_dir_ino: sqlitePinned.ino,
        commit_state: 'attempting'
      }
    })
    let sqliteCommitStarted = false
    try {
    if (sqliteDecision === 'promote_legacy') {
      if (typeof sqliteRedactedRecordId !== 'string' || !sqliteRedactedRecordId.trim()) {
        throw new ResolverError('sqlite_record_id_required', 'sqliteRedactedRecordId is required when promoting a legacy case')
      }
      const canonicalDb = new Database(canonicalDbPath)
      const legacyDb = new Database(legacyDbPath, { readonly: true, fileMustExist: true })
      try {
        canonicalDb.pragma('busy_timeout = 5000')
        legacyDb.pragma('busy_timeout = 5000')
        const sourceRow = legacyDb.prepare('SELECT id, payload_json, updated_at FROM cases WHERE id = ?').get(sqliteRedactedRecordId)
        if (!sourceRow) throw new ResolverError('sqlite_record_not_found', 'Redacted case record was not found in the frozen legacy database')
        const tx = canonicalDb.transaction(() => {
          sqliteCommitStarted = true
          const update = canonicalDb.prepare('UPDATE cases SET payload_json = ?, updated_at = ? WHERE id = ?')
          const result = update.run(sourceRow.payload_json, sourceRow.updated_at, sourceRow.id)
          if (result.changes !== 1) throw new ResolverError('sqlite_canonical_record_not_found', 'Canonical case record was not found for promotion')
        })
        tx()
      } finally {
        legacyDb.close()
        canonicalDb.close()
      }
    }

    if (!sqliteIntegrityOk(canonicalDbPath)) {
      throw new ResolverError('sqlite_post_integrity_failed', 'Canonical cases.sqlite failed post-reconciliation integrity_check')
    }
    const canonicalPostSha = sha256Buffer(readRegularBytesAt(stateRoot, sqliteItem.canonicalRel))
    const frozenLegacySqliteSha = sha256Buffer(readRegularBytesAt(stateRoot, sqliteItem.legacyRel))
    updatedLegacyHashes.set(sqliteItem.legacyRel, frozenLegacySqliteSha)

    sqliteReceipt = {
      legacy_rel: sqliteItem.legacyRel,
      canonical_rel: sqliteItem.canonicalRel,
      legacy_backup_rel: legacyBackupRel,
      legacy_backup_sha256: legacyBackupSha,
      canonical_backup_rel: canonicalBackupRel,
      canonical_backup_sha256: canonicalBackupSha,
      legacy_integrity: 'ok',
      canonical_pre_integrity: 'ok',
      canonical_post_integrity: 'ok',
      redacted_record_id: String(sqliteRedactedRecordId || 'not_applicable'),
      changed_columns: [...SQLITE_CHANGED_COLUMNS],
      operator_decision: sqliteDecision,
      canonical_post_sha256: canonicalPostSha,
      verified: true
    }
    appendDurableJournalEntry({
      journalRoot: witnessRoot,
      journalRel: DEFAULT_C1_JOURNAL_REL,
      operationId,
      entry: {
        attempt_id: sqliteAttemptId,
        stage: 'committed',
        target_rel: sqliteItem.canonicalRel,
        action: sqliteItem.action,
        expected_sha256: canonicalPostSha,
        pinned_dir_dev: sqlitePinned.dev,
        pinned_dir_ino: sqlitePinned.ino,
        commit_state: 'committed'
      }
    })
    } catch (err) {
      try {
        appendDurableJournalEntry({
          journalRoot: witnessRoot,
          journalRel: DEFAULT_C1_JOURNAL_REL,
          operationId,
          entry: {
            attempt_id: sqliteAttemptId,
            stage: sqliteCommitStarted ? 'commit_uncertain' : 'failed_pre_commit',
            target_rel: sqliteItem.canonicalRel,
            action: sqliteItem.action,
            pinned_dir_dev: sqlitePinned.dev,
            pinned_dir_ino: sqlitePinned.ino,
            commit_state: sqliteCommitStarted ? 'commit_uncertain' : 'not_committed',
            error_code: err instanceof ResolverError ? err.code : err?.code || 'io_error'
          }
        })
      } catch {}
      throw err
    } finally {
      closeSync(sqliteParent.dirFd)
    }
  }

  // 6. Write strengthened reconciliation receipt
  const receipt = {
    schema_version: '1.0.0',
    generation: 2,
    operation_id: operationId,
    parent_operation_id: v1Authority.operation_id,
    parent_manifest_digest: v1Authority.manifest_digest,
    c1_journal_rel: DEFAULT_C1_JOURNAL_REL,
    created_at: cutoverAt,
    files: fileReceipts,
    sqlite: sqliteReceipt
  }
  const receiptDigest = writeAtomicJsonAtRoot(manifestRoot, DEFAULT_C1_RECEIPT_REL, receipt)

  // 7. Build Generation-2 manifest with frozen legacy hashes
  const v2Entries = v1Raw.entries.map((entry) => {
    if (entry.file_type !== 'file') return { ...entry }
    const nextSha = updatedLegacyHashes.get(entry.rel_path) || entry.sha256
    return { ...entry, sha256: nextSha }
  })
  const v2RegularTuples = v2Entries.filter((e) => e.file_type === 'file').map((e) => [e.rel_path, e.sha256])
  const v2ManifestDigest = computeMigrationManifestV2Digest({
    schema_version: CUTOVER_V2_SCHEMA_VERSION,
    generation: 2,
    parent_operation_id: v1Authority.operation_id,
    parent_manifest_digest: v1Authority.manifest_digest,
    snapshot_scope: v1Raw.snapshot_scope,
    excluded_paths: v1Raw.excluded_paths,
    reconciliation_receipt_digest: receiptDigest,
    entries: v2RegularTuples
  })
  const v2Manifest = {
    schema_version: CUTOVER_V2_SCHEMA_VERSION,
    generation: 2,
    operation_id: operationId,
    parent_operation_id: v1Authority.operation_id,
    parent_manifest_digest: v1Authority.manifest_digest,
    snapshot_scope: v1Raw.snapshot_scope,
    excluded_paths: [...v1Raw.excluded_paths],
    reconciliation_receipt_digest: receiptDigest,
    created_at: cutoverAt,
    file_count: v2RegularTuples.length,
    manifest_digest: v2ManifestDigest,
    entries: v2Entries
  }
  const verifiedV2 = adaptMigrationManifestV2(v2Manifest, { parentAuthority: v1Authority })
  writeAtomicJsonAtRoot(manifestRoot, DEFAULT_MANIFEST_V2_REL, v2Manifest)

  // 8. Commit V2 witness and V2 marker (leaving V1 marker/witness untouched)
  const v2CutoverRecord = {
    schema_version: CUTOVER_V2_SCHEMA_VERSION,
    generation: 2,
    operation_id: operationId,
    parent_operation_id: v1Authority.operation_id,
    parent_manifest_digest: v1Authority.manifest_digest,
    manifest_digest: v2ManifestDigest,
    reconciliation_receipt_digest: receiptDigest,
    cutover_at: cutoverAt
  }
  writeAtomicJsonAtRoot(witnessRoot, DEFAULT_WITNESS_V2_REL, v2CutoverRecord)
  writeCutoverMarkerV2Atomic(stateRoot, v2CutoverRecord, { journalRoot: witnessRoot, journalRel: DEFAULT_C1_JOURNAL_REL })

  return {
    ok: true,
    generation: 2,
    operation_id: operationId,
    parent_operation_id: v1Authority.operation_id,
    manifest_digest: verifiedV2.manifest_digest,
    baseline_digest: verifiedV2.baseline_digest,
    reconciliation_receipt_digest: receiptDigest,
    receipt
  }
}

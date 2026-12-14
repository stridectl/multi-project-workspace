import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as Resolver from '../../scripts/swarm-state-dual-resolver.mjs'
const {
  BASELINE_ABSENT_SENTINEL,
  CUTOVER_MARKER_REL,
  CUTOVER_SCHEMA_VERSION,
  DEFAULT_JOURNAL_REL,
  DEFAULT_WITNESS_REL,
  ResolverError,
  appendDurableJournalEntry,
  buildSqliteManifestEntry,
  computeManifestDigest,
  inspectDurableJournal,
  inspectCanonicalWriteJournal,
  readDualJson,
  readDurableJournal,
  reconcileDurableJournal,
  resolveDualPath,
  sha256FileAt,
  verifyPinnedDirIdentity,
  writeCutoverMarkerAtomic,
  writeDualAtomic
} = Resolver

const RESOLVER_MOD = resolve(fileURLToPath(new URL('../../scripts/swarm-state-dual-resolver.mjs', import.meta.url)))
const OP_ID = '11111111-2222-4333-8444-555555555555'
const LEGACY_REL = 'queue/active/task.json'
const CANONICAL_REL = 'active/queue/active/task.json'

function makeFixture() {
  const base = mkdtempSync(join(tmpdir(), 'f4-cp1-resolver-'))
  const stateRoot = join(base, 'state')
  const witnessRoot = join(base, 'backup')
  const witnessPath = join(witnessRoot, DEFAULT_WITNESS_REL)
  mkdirSync(join(stateRoot, 'active', 'queue', 'active'), { recursive: true })
  mkdirSync(join(stateRoot, 'queue', 'active'), { recursive: true })
  mkdirSync(witnessRoot, { recursive: true })
  return {
    base,
    stateRoot,
    witnessRoot,
    witnessPath,
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

function makeCutoverRecord(manifestDigest, overrides = {}) {
  return {
    schema_version: CUTOVER_SCHEMA_VERSION,
    operation_id: OP_ID,
    manifest_digest: manifestDigest,
    cutover_at: '2026-12-04T07:50:00Z',
    ...overrides
  }
}

function commitCutover(stateRoot, witnessRoot, witnessPath, baselineManifest, overrides = {}) {
  const digest = computeManifestDigest(baselineManifest)
  const record = makeCutoverRecord(digest, overrides)
  writeFileSync(witnessPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  const out = writeCutoverMarkerAtomic(stateRoot, record, { journalRoot: witnessRoot })
  assert.equal(out.markerRel, CUTOVER_MARKER_REL)
  assert.equal(typeof out.attemptId, 'string')
  return record
}

test('1. Pre-cutover (marker absent): legacy-only & staged canonical both read legacy', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    writeFileSync(join(fx.stateRoot, CANONICAL_REL), '{"v":1}\n')
    const res = readDualJson({
      stateRoot: fx.stateRoot,
      logicalKey: 'task',
      legacyRel: LEGACY_REL,
      canonicalRel: CANONICAL_REL,
      witnessRoot: fx.witnessRoot
    })
    assert.equal(res.authority, 'legacy')
    assert.equal(res.resolvedRel, LEGACY_REL)
    assert.equal(res.data.v, 1)
  } finally {
    fx.cleanup()
  }
})

test('2. Pre-cutover: divergent staged canonical & legacy drift both fail closed', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    writeFileSync(join(fx.stateRoot, CANONICAL_REL), '{"v":1}\n')
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":2}\n')
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'pre_cutover_divergence'
    )
  } finally {
    fx.cleanup()
  }
})

test('3. Post-cutover + E1: exclusive writeDualAtomic returns only {authority, targetRel} (no raw path)', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    commitCutover(fx.stateRoot, fx.witnessRoot, fx.witnessPath, baseline)
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'missing_canonical_after_cutover'
    )
    const w = writeDualAtomic({
      stateRoot: fx.stateRoot,
      legacyRel: LEGACY_REL,
      canonicalRel: CANONICAL_REL,
      witnessRoot: fx.witnessRoot,
      baselineManifest: baseline,
      content: '{"v":100}\n',
      journalRoot: fx.witnessRoot
    })
    assert.equal(w.authority, 'canonical')
    assert.equal(w.targetRel, CANONICAL_REL)
    assert.equal(typeof w.attemptId, 'string')
    assert.equal('writePath' in w, false)
    const res = readDualJson({
      stateRoot: fx.stateRoot,
      logicalKey: 'task',
      legacyRel: LEGACY_REL,
      canonicalRel: CANONICAL_REL,
      witnessRoot: fx.witnessRoot,
      baselineManifest: baseline
    })
    assert.equal(res.data.v, 100)
  } finally {
    fx.cleanup()
  }
})

test('4. Witness & marker integrity: deleted marker & truncated marker fail closed', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    writeFileSync(join(fx.stateRoot, CANONICAL_REL), '{"v":2}\n')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    commitCutover(fx.stateRoot, fx.witnessRoot, fx.witnessPath, baseline)
    unlinkSync(join(fx.stateRoot, CUTOVER_MARKER_REL))
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'cutover_marker_deleted_after_commit'
    )
    writeFileSync(join(fx.stateRoot, CUTOVER_MARKER_REL), '{truncated')
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'invalid_cutover_marker'
    )
  } finally {
    fx.cleanup()
  }
})

test('5. EACCES and malformed JSON fail closed with no fallback', () => {
  const fx = makeFixture()
  const canonicalPath = join(fx.stateRoot, CANONICAL_REL)
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    writeFileSync(canonicalPath, '{corrupt')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    commitCutover(fx.stateRoot, fx.witnessRoot, fx.witnessPath, baseline)
    assert.throws(
      () =>
        readDualJson({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'malformed_state'
    )
    chmodSync(canonicalPath, 0o000)
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline
        }),
      (err) => err instanceof ResolverError && err.code === 'permission_denied'
    )
  } finally {
    try { chmodSync(canonicalPath, 0o600) } catch {}
    fx.cleanup()
  }
})

test('6. D1: non-enumerable, getter, symbol, and __proto__ manifest properties rejected', () => {
  const validHash = 'a'.repeat(64)
  const nonEnum = {}
  Object.defineProperty(nonEnum, LEGACY_REL, { value: validHash, enumerable: false })
  assert.throws(() => computeManifestDigest(nonEnum), (e) => e.code === 'invalid_baseline_manifest')

  const withGetter = {}
  Object.defineProperty(withGetter, LEGACY_REL, { get: () => validHash, enumerable: true })
  assert.throws(() => computeManifestDigest(withGetter), (e) => e.code === 'invalid_baseline_manifest')

  const withSymbol = { [Symbol('s')]: validHash }
  assert.throws(() => computeManifestDigest(withSymbol), (e) => e.code === 'invalid_baseline_manifest')

  const withProto = JSON.parse(`{"__proto__": "${validHash}"}`)
  assert.throws(() => computeManifestDigest(withProto), (e) => e.code === 'invalid_baseline_manifest')
})

test('7. C1-R: missing witnessRoot & symlinked witness parent alias rejected', () => {
  const fx = makeFixture()
  try {
    const emptyDir = join(fx.base, 'empty-dir')
    mkdirSync(emptyDir, { recursive: true })
    symlinkSync(emptyDir, join(fx.witnessRoot, 'alias-dir'))
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL
        }),
      (e) => e.code === 'missing_witness_root'
    )
    assert.throws(
      () =>
        resolveDualPath({
          stateRoot: fx.stateRoot,
          logicalKey: 'task',
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          witnessRel: 'alias-dir/cutover-commit-witness.json'
        }),
      (e) => e.code === 'symlink_rejected'
    )
  } finally {
    fx.cleanup()
  }
})

test('8. E1 & E3: production module exports neither resolveWritePath nor __TEST_ONLY__', () => {
  assert.equal('resolveWritePath' in Resolver, false)
  assert.equal('__TEST_ONLY__' in Resolver, false)
  assert.equal(typeof Resolver.writeDualAtomic, 'function')
  assert.equal(typeof Resolver.writeCutoverMarkerAtomic, 'function')
})

test('9. E2: pre-commit vs post-commit detached parent recovery semantics', () => {
  const fx = makeFixture()
  const parentPath = join(fx.stateRoot, 'active', 'queue', 'active')
  const movedOriginal = join(fx.base, 'moved-original')
  const outsideDir = join(fx.base, 'outside-dir')
  mkdirSync(outsideDir, { recursive: true })
  const dirFd = openSync(parentPath, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0))
  try {
    // Replace parentPath with symlink to outsideDir while dirFd remains pinned
    renameSync(parentPath, movedOriginal)
    symlinkSync(outsideDir, parentPath)

    // Pre-commit phase: clean abort, retry_safe=true, commit_state=not_committed
    assert.throws(
      () =>
        verifyPinnedDirIdentity({
          rootDir: fx.stateRoot,
          relPath: CANONICAL_REL,
          pinnedDirFd: dirFd,
          phase: 'pre_commit'
        }),
      (err) =>
        err instanceof ResolverError &&
        err.code === 'parent_dir_changed_before_commit' &&
        err.details.commit_state === 'not_committed' &&
        err.details.retry_safe === true
    )

    // Post-commit phase: commit_uncertain_parent_detached, retry_safe=false, structured recovery metadata
    assert.throws(
      () =>
        verifyPinnedDirIdentity({
          rootDir: fx.stateRoot,
          relPath: CANONICAL_REL,
          pinnedDirFd: dirFd,
          phase: 'post_commit'
        }),
      (err) =>
        err instanceof ResolverError &&
        err.code === 'commit_uncertain_parent_detached' &&
        err.details.commit_state === 'commit_uncertain' &&
        err.details.retry_safe === false &&
        err.details.recovery_action === 'reconcile_detached_parent_via_durable_journal' &&
        typeof err.details.pinned_dir_ino === 'number'
    )
  } finally {
    closeSync(dirFd)
    fx.cleanup()
  }
})

test('10. E4: buildSqliteManifestEntry rejects parent-directory symlink escape & succeeds for valid DB', () => {
  const fx = makeFixture()
  try {
    const outsideDir = join(fx.base, 'outside-sqlite')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, 'cases.sqlite'), 'external-db-bytes')
    writeFileSync(join(fx.stateRoot, 'active', 'cases.sqlite'), 'backup-bytes')
    writeFileSync(join(fx.stateRoot, 'queue', 'cases.sqlite'), 'src-db-bytes')
    writeFileSync(join(fx.stateRoot, 'queue', 'cases.sqlite-wal'), 'wal-bytes')

    const ok = buildSqliteManifestEntry({
      sourceRoot: fx.stateRoot,
      sourceDbRel: 'queue/cases.sqlite',
      backupRoot: fx.stateRoot,
      backupArtifactRel: 'active/cases.sqlite'
    })
    assert.equal(ok.source_sidecars.length, 1)
    assert.equal(ok.backup_artifact.sha256, sha256FileAt(fx.stateRoot, 'active/cases.sqlite'))

    rmSync(join(fx.stateRoot, 'queue'), { recursive: true, force: true })
    symlinkSync(outsideDir, join(fx.stateRoot, 'queue'))
    assert.throws(
      () =>
        buildSqliteManifestEntry({
          sourceRoot: fx.stateRoot,
          sourceDbRel: 'queue/cases.sqlite',
          backupRoot: fx.stateRoot,
          backupArtifactRel: 'active/cases.sqlite'
        }),
      (err) => err instanceof ResolverError && err.code === 'symlink_rejected'
    )
  } finally {
    fx.cleanup()
  }
})

test('11. Real 2-process concurrent writeCutoverMarkerAtomic race (exactly 1 winner)', async () => {
  const fx = makeFixture()
  try {
    const script = `
      import { writeCutoverMarkerAtomic } from ${JSON.stringify(RESOLVER_MOD)};
      const stateRoot = process.argv[1];
      const journalRoot = process.argv[2];
      const digest = process.argv[3];
      try {
        writeCutoverMarkerAtomic(stateRoot, {
          schema_version: '1.0.0',
          operation_id: '11111111-2222-4333-8444-555555555555',
          manifest_digest: digest,
          cutover_at: '2026-12-04T08:00:00Z'
        }, { journalRoot });
        process.stdout.write('WIN');
      } catch (err) {
        process.stdout.write(err.code || err.message);
        process.exit(2);
      }
    `
    const runWorker = (digest) =>
      new Promise((resolvePromise) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, fx.stateRoot, fx.witnessRoot, digest])
        let out = ''
        child.stdout.on('data', (d) => { out += d.toString() })
        child.on('close', (code) => resolvePromise({ code, out }))
      })

    const [r1, r2] = await Promise.all([runWorker('a'.repeat(64)), runWorker('b'.repeat(64))])
    const wins = [r1, r2].filter((r) => r.code === 0 && r.out === 'WIN')
    const conflicts = [r1, r2].filter((r) => r.code === 2 && r.out === 'cutover_marker_already_exists')
    assert.equal(wins.length, 1, `Expected 1 winner, got ${JSON.stringify([r1, r2])}`)
    assert.equal(conflicts.length, 1, `Expected 1 conflict, got ${JSON.stringify([r1, r2])}`)
  } finally {
    fx.cleanup()
  }
})

test('12. E2 Durable Journal: persists attempted/committed & reconciles commit_uncertain_parent_detached', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    commitCutover(fx.stateRoot, fx.witnessRoot, fx.witnessPath, baseline)

    // 1. Normal atomic write persists attempted -> committed in durable journal
    writeDualAtomic({
      stateRoot: fx.stateRoot,
      legacyRel: LEGACY_REL,
      canonicalRel: CANONICAL_REL,
      witnessRoot: fx.witnessRoot,
      baselineManifest: baseline,
      content: '{"v":2}\n',
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    const entries = readDurableJournal({ journalRoot: fx.witnessRoot, journalRel: DEFAULT_JOURNAL_REL })
    // 2 entries from commitCutover + 2 entries from writeDualAtomic
    assert.equal(entries.length, 4)
    assert.equal(entries[2].stage, 'attempted')
    assert.equal(entries[3].stage, 'committed')
    assert.equal(
      reconcileDurableJournal({
        stateRoot: fx.stateRoot,
        journalRoot: fx.witnessRoot,
        operationId: OP_ID
      }).status,
      'clean'
    )

    // 2. Simulate post-commit detached parent error recorded in durable journal
    const parentPath = join(fx.stateRoot, 'active', 'queue', 'active')
    const movedOriginal = join(fx.base, 'moved-orig')
    const outsideDir = join(fx.base, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    const dirFd = openSync(parentPath, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0))
    let caughtErr = null
    try {
      renameSync(parentPath, movedOriginal)
      symlinkSync(outsideDir, parentPath)
      try {
        verifyPinnedDirIdentity({
          rootDir: fx.stateRoot,
          relPath: CANONICAL_REL,
          pinnedDirFd: dirFd,
          phase: 'post_commit'
        })
      } catch (err) {
        caughtErr = err
      }
    } finally {
      closeSync(dirFd)
    }
    assert.ok(caughtErr instanceof ResolverError && caughtErr.code === 'commit_uncertain_parent_detached')

    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: {
        attempt_id: 'att-detached-1',
        stage: 'commit_uncertain',
        target_rel: CANONICAL_REL,
        error_code: caughtErr.code,
        ...caughtErr.details
      }
    })

    // 3. Reconciler detects unresolved detached commit and blocks blind retry
    const rec = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(rec.status, 'blocked_detached_commit')
    assert.equal(rec.unresolved.length, 1)
    assert.equal(rec.unresolved[0].retry_safe, false)
    assert.equal(rec.unresolved[0].verified_at_state_root, false)

    // Durable journal now includes reconciliation_blocked
    const allEntries = readDurableJournal({ journalRoot: fx.witnessRoot })
    assert.equal(allEntries[allEntries.length - 1].stage, 'reconciliation_blocked')
  } finally {
    fx.cleanup()
  }
})

test('13. J1: unmatched attempted entry (crash / EIO / ENOSPC after rename) never reports clean', () => {
  const fx = makeFixture()
  try {
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: {
        attempt_id: 'att-crash-1',
        stage: 'attempted',
        target_rel: CANONICAL_REL,
        expected_sha256: 'a'.repeat(64),
        pinned_dir_dev: 1,
        pinned_dir_ino: 111,
        commit_state: 'attempting',
        retry_safe: false
      }
    })
    const rec = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(rec.status, 'blocked_detached_commit')
    assert.equal(rec.unresolved.length, 1)
    assert.equal(rec.unresolved[0].attempt_id, 'att-crash-1')
    assert.equal(rec.unresolved[0].last_stage, 'attempted')
  } finally {
    fx.cleanup()
  }
})

test('14. J2: older reconciled attempt never hides newer uncertainty & missing operationId fails closed', () => {
  const fx = makeFixture()
  try {
    // Missing operationId fails closed
    assert.throws(
      () => reconcileDurableJournal({ stateRoot: fx.stateRoot, journalRoot: fx.witnessRoot }),
      (err) => err instanceof ResolverError && err.code === 'missing_operation_id'
    )

    // Attempt 1: uncertain -> reconciled
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-1', stage: 'commit_uncertain', target_rel: CANONICAL_REL, pinned_dir_ino: 111 }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-1', stage: 'reconciled', target_rel: CANONICAL_REL, pinned_dir_ino: 111 }
    })
    // Attempt 2: newer uncertainty on the SAME target
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-2', stage: 'commit_uncertain', target_rel: CANONICAL_REL, pinned_dir_ino: 222 }
    })

    const rec = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(rec.status, 'blocked_detached_commit')
    assert.equal(rec.unresolved.length, 1)
    assert.equal(rec.unresolved[0].attempt_id, 'att-2')
  } finally {
    fx.cleanup()
  }
})

test('15. J3: replacement real directory with unrelated file reports parent_identity_matches=false', () => {
  const fx = makeFixture()
  try {
    const parentPath = join(fx.stateRoot, 'active', 'queue', 'active')
    const movedOriginal = join(fx.base, 'moved-orig')
    // Record original parent inode in journal, then replace with a brand new real directory + unrelated file
    renameSync(parentPath, movedOriginal)
    mkdirSync(parentPath, { recursive: true })
    writeFileSync(join(parentPath, 'task.json'), '{"unrelated":true}\n')

    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: {
        attempt_id: 'att-swap-1',
        stage: 'commit_uncertain',
        target_rel: CANONICAL_REL,
        expected_sha256: 'c'.repeat(64),
        pinned_dir_dev: 1,
        pinned_dir_ino: 999999999
      }
    })

    const rec = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(rec.status, 'blocked_detached_commit')
    assert.equal(rec.unresolved[0].parent_identity_matches, false)
    assert.equal(rec.unresolved[0].content_digest_matches, false)
    assert.equal(rec.unresolved[0].verified_at_state_root, false)
  } finally {
    fx.cleanup()
  }
})

test('16. v0.11: mandatory journalRoot & ordered [attempted, committed, commit_uncertain] blocked', () => {
  const fx = makeFixture()
  try {
    writeFileSync(join(fx.stateRoot, LEGACY_REL), '{"v":1}\n')
    const baseline = { [LEGACY_REL]: sha256FileAt(fx.stateRoot, LEGACY_REL) }
    // Missing journalRoot rejected on both writers
    assert.throws(
      () => writeCutoverMarkerAtomic(fx.stateRoot, makeCutoverRecord('a'.repeat(64))),
      (err) => err instanceof ResolverError && err.code === 'missing_journal_root'
    )
    commitCutover(fx.stateRoot, fx.witnessRoot, fx.witnessPath, baseline)
    assert.throws(
      () =>
        writeDualAtomic({
          stateRoot: fx.stateRoot,
          legacyRel: LEGACY_REL,
          canonicalRel: CANONICAL_REL,
          witnessRoot: fx.witnessRoot,
          baselineManifest: baseline,
          content: '{"v":2}\n'
        }),
      (err) => err instanceof ResolverError && err.code === 'missing_journal_root'
    )

    // Ordered journal: [attempted, committed, commit_uncertain] MUST NOT report clean
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-order-1', stage: 'attempted', target_rel: CANONICAL_REL }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-order-1', stage: 'committed', target_rel: CANONICAL_REL }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-order-1', stage: 'commit_uncertain', target_rel: CANONICAL_REL }
    })
    const rec = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(rec.status, 'blocked_detached_commit')
    assert.equal(rec.unresolved.some((u) => u.attempt_id === 'att-order-1'), true)
  } finally {
    fx.cleanup()
  }
})

test('17. v0.12 J4: missing or detached durable journal fails closed (never reports clean)', () => {
  const fx = makeFixture()
  try {
    // Empty journalRoot with no journal file must fail closed, not return 'clean'
    assert.throws(
      () =>
        reconcileDurableJournal({
          stateRoot: fx.stateRoot,
          journalRoot: fx.witnessRoot,
          operationId: OP_ID
        }),
      (err) => err instanceof ResolverError && err.code === 'journal_missing_or_detached'
    )
  } finally {
    fx.cleanup()
  }
})

test('18. v0.14 J4-R: direct fault injection replaces journalRoot immediately after readFileSync in readDurableJournal/reconcile', async () => {
  const fx = makeFixture()
  const movedJournal = join(fx.base, 'moved-journal')
  try {
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-j4r-1', stage: 'attempted', target_rel: CANONICAL_REL }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-j4r-1', stage: 'committed', target_rel: CANONICAL_REL }
    })

    const childScript = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import assert from 'node:assert/strict';

      const [stateRoot, journalRoot, movedJournal, opId, mode] = process.argv.slice(1);
      const origReadFileSync = fs.readFileSync;
      let armed = false;
      let injected = false;
      fs.readFileSync = function (...args) {
        const res = origReadFileSync.apply(this, args);
        if (armed && !injected) {
          injected = true;
          fs.renameSync(journalRoot, movedJournal);
          fs.mkdirSync(journalRoot, { recursive: true });
        }
        return res;
      };
      syncBuiltinESMExports();

      const { readDurableJournal, reconcileDurableJournal, ResolverError } = await import(${JSON.stringify(RESOLVER_MOD)});
      armed = true;
      try {
        if (mode === 'read') {
          readDurableJournal({ journalRoot, requireExists: true });
        } else {
          reconcileDurableJournal({ stateRoot, journalRoot, operationId: opId });
        }
        process.stdout.write('UNEXPECTED_SUCCESS');
        process.exit(1);
      } catch (err) {
        assert.ok(err instanceof ResolverError);
        process.stdout.write(err.code);
      }
    `

    const runInjected = (mode, jRoot, mDir) =>
      new Promise((resolvePromise) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, fx.stateRoot, jRoot, mDir, OP_ID, mode])
        let out = ''
        let errOut = ''
        child.stdout.on('data', (d) => { out += d.toString() })
        child.stderr.on('data', (d) => { errOut += d.toString() })
        child.on('close', (code) => resolvePromise({ code, out, errOut }))
      })

    // Case A: direct readDurableJournal() fault injection
    const rRead = await runInjected('read', fx.witnessRoot, movedJournal)
    assert.equal(rRead.code, 0, `read child failed: ${rRead.errOut}`)
    assert.equal(rRead.out, 'commit_uncertain_parent_detached')

    // Case B: direct reconcileDurableJournal() fault injection (restore movedJournal first)
    rmSync(fx.witnessRoot, { recursive: true, force: true })
    renameSync(movedJournal, fx.witnessRoot)
    const rRec = await runInjected('reconcile', fx.witnessRoot, movedJournal)
    assert.equal(rRec.code, 0, `reconcile child failed: ${rRec.errOut}`)
    assert.equal(rRec.out, 'commit_uncertain_parent_detached')
  } finally {
    fx.cleanup()
  }
})

test('19. Option 1: inspectDurableJournal distinguishes CP-2 milestones, diagnostics & CP-3 write attempt without mutating journal', () => {
  const fx = makeFixture()
  try {
    // Reproduce exact CP-2 + CP-3 journal shape (milestones + committed write + prior reconciliation_blocked rows)
    for (const stage of ['planned', 'cp2_snapshot_completed', 'cp2_snapshot_verified']) {
      appendDurableJournalEntry({ journalRoot: fx.witnessRoot, operationId: OP_ID, entry: { stage } })
    }
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-cutover-1', stage: 'attempted', target_rel: CUTOVER_MARKER_REL }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'att-cutover-1', stage: 'committed', target_rel: CUTOVER_MARKER_REL }
    })
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { attempt_id: 'legacy-seq-0', stage: 'reconciliation_blocked', unresolved_count: 3 }
    })

    const beforeHash = sha256FileAt(fx.witnessRoot, DEFAULT_JOURNAL_REL)
    const report = inspectDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    const afterHash = sha256FileAt(fx.witnessRoot, DEFAULT_JOURNAL_REL)

    assert.equal(afterHash, beforeHash, 'inspectDurableJournal must never modify the journal')
    assert.equal(report.status, 'clean')
    assert.equal(report.milestones.length, 3)
    assert.equal(report.diagnostics_count, 1)
    assert.equal(report.write_attempts_count, 1)
    assert.deepEqual(report.unresolved, [])
  } finally {
    fx.cleanup()
  }
})

test('20. Option 1: unknown stage fails closed & reconcileDurableJournal is idempotent on repeated calls', () => {
  const fx = makeFixture()
  try {
    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { stage: 'unknown_unexpected_stage' }
    })
    const r1 = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(r1.status, 'blocked_detached_commit')
    assert.equal(r1.unresolved.length, 1)
    const countAfter1 = readDurableJournal({ journalRoot: fx.witnessRoot }).length

    // Second call must be idempotent (no duplicate reconciliation_blocked row appended)
    const r2 = reconcileDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(r2.status, 'blocked_detached_commit')
    const countAfter2 = readDurableJournal({ journalRoot: fx.witnessRoot }).length
    assert.equal(countAfter2, countAfter1)
  } finally {
    fx.cleanup()
  }
})

test('21. Option 1: MILESTONE_STAGES is immutable and cannot reclassify unmatched attempted', () => {
  const fx = makeFixture()
  try {
    assert.equal(Array.isArray(Resolver.MILESTONE_STAGES), true)
    assert.equal(Object.isFrozen(Resolver.MILESTONE_STAGES), true)
    assert.throws(() => Resolver.MILESTONE_STAGES.push('attempted'), TypeError)

    appendDurableJournalEntry({
      journalRoot: fx.witnessRoot,
      operationId: OP_ID,
      entry: { stage: 'attempted' }
    })
    const report = inspectDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.witnessRoot,
      operationId: OP_ID
    })
    assert.equal(report.status, 'blocked_detached_commit')
    assert.equal(report.unresolved.length, 1)
  } finally {
    fx.cleanup()
  }
})


test('F4 Gen2 compatibility classifier accepts only exact historical pairs and standalone observations without journal mutation', () => {
  const fx = makeFixture()
  try {
    const journalDir = join(fx.stateRoot, 'ledger')
    mkdirSync(journalDir, { recursive: true })
    const historical = [
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T04:00:35.855Z', stage: 'attempted', target_rel: 'overnight/overnight-report.json', action: 'repair_telemetry_sync_authorized_20261210', expected_sha256: '4e92a79325b49cf8a8c3f3559688193b676ddb717b20df4002e0bccbd3835d67', commit_state: 'attempting' },
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T04:00:35.889Z', stage: 'committed', target_rel: 'overnight/overnight-report.json', action: 'repair_telemetry_sync_authorized_20261210', expected_sha256: '4e92a79325b49cf8a8c3f3559688193b676ddb717b20df4002e0bccbd3835d67', commit_state: 'committed' },
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T04:00:35.925Z', stage: 'attempted', target_rel: 'pre-migration-manifest-v2.json', action: 'repair_rebaseline_authorized_20261210', expected_sha256: '2a95b998fa8f86656109eea6b1e65582827b2ffac265bd96784610e58a2c5408', commit_state: 'attempting' },
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T04:00:35.952Z', stage: 'committed', target_rel: 'pre-migration-manifest-v2.json', action: 'repair_rebaseline_authorized_20261210', expected_sha256: '2a95b998fa8f86656109eea6b1e65582827b2ffac265bd96784610e58a2c5408', commit_state: 'committed' },
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T05:07:45.000Z', stage: 'committed', target_rel: 'active/sessions/swarm-sessions.json', action: 'registry_observation_refresh_authorized_20261210', expected_sha256: '5d8eb9abba820adcf0ab79ecd7fdff82fccd51cc003094dc1ea675fd911441b3', commit_state: 'committed' },
      { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T05:34:58.000Z', stage: 'committed', target_rel: 'active/sessions/swarm-sessions.json', action: 'session_observation_refresh_authorized_20261210', expected_sha256: '29882711606d672944cbf6113353cbcd84a892f71624b40ba4505bd1755bdab2', commit_state: 'committed' }
    ]
    const journalPath = join(journalDir, 'state-io-journal.jsonl')
    writeFileSync(journalPath, '\n' + historical.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const before = readFileSync(journalPath)
    const report = inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: '18abb305-2f62-45ec-9d98-07d460327b91' })
    assert.equal(report.status, 'clean')
    assert.equal(report.attempts, 0)
    assert.equal(report.compatibility.count, 6)
    assert.equal(report.compatibility.pairs.length, 2)
    assert.equal(report.compatibility.standalone.length, 2)
    assert.deepEqual(report.compatibility.pairs[0].lines, [2, 3])
    assert.deepEqual(readFileSync(journalPath), before)
  } finally {
    fx.cleanup()
  }
})

test('F4 Gen2 compatibility classifier blocks dangling attempted entries and rejects altered or non-allowlisted records', () => {
  const fx = makeFixture()
  try {
    const journalDir = join(fx.stateRoot, 'ledger')
    mkdirSync(journalDir, { recursive: true })
    const row = { schema_version: '1.0.0', operation_id: '18abb305-2f62-45ec-9d98-07d460327b91', timestamp: '2026-12-10T04:00:35.855Z', stage: 'attempted', target_rel: 'overnight/overnight-report.json', action: 'repair_telemetry_sync_authorized_20261210', expected_sha256: '4e92a79325b49cf8a8c3f3559688193b676ddb717b20df4002e0bccbd3835d67', commit_state: 'attempting' }
    const journalPath = join(journalDir, 'state-io-journal.jsonl')
    writeFileSync(journalPath, JSON.stringify(row) + '\n')
    const report = inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: row.operation_id })
    assert.equal(report.status, 'blocked')
    assert.equal(report.unresolved[0].reason, 'historical_pair_missing_commit')
    row.target_rel = 'overnight/other.json'
    writeFileSync(journalPath, JSON.stringify(row) + '\n')
    assert.throws(() => inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: row.operation_id }), (err) => err instanceof ResolverError && err.code === 'unclassified_state_io_journal_entry')
    writeFileSync(journalPath, '{malformed json}\n')
    assert.throws(() => inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: row.operation_id }), (err) => err instanceof ResolverError && err.code === 'malformed_journal')
  } finally {
    fx.cleanup()
  }
})

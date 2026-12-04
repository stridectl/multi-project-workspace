import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as Resolver from '../../scripts/swarm-state-dual-resolver.mjs'
import { statePaths, resolveStateRootForPath, legacyCounterpartForCanonical } from '../../scripts/swarm-state-paths.mjs'
import { acquireOrchestratorLock, orchestratorLockPath, releaseOrchestratorLock, renewOrchestratorLock } from '../../scripts/swarm-orchestrator-lock.mjs'
import { writeRingState } from '../../scripts/swarm-ring-state.mjs'
import { advanceGeminiApiRotation } from '../../scripts/swarm-gemini-rotation.mjs'

const OP_ID = '11111111-2222-4333-8444-555555555555'
const FILES = new Map([
  ['queue/active/existing-task.json', '{"taskId":"existing-task","state":"queued"}\n'],
  ['sessions/swarm-sessions.json', '{"sessions":[{"quotaPool":"test","status":"idle"}]}\n'],
  ['plans/existing-plan.md', '# Existing plan\n'],
  ['overnight/pool-calls-5h.jsonl', '{"quotaPool":"old","atMs":1}\n'],
  ['lifecycle-transitions.jsonl', '{"event":"baseline"}\n'],
  ['notifications/wakeup-meta.json', '{"reports":1}\n'],
  ['lessons/decision-lessons.jsonl', '{"lesson":"baseline"}\n'],
  ['relay/ring-state.json', '{"schema":"ring-state/v1","runId":"fixture","generation":0,"siblings":[]}\n'],
  ['overnight/gemini-model-rotation.json', '{"schema":"gemini-model-rotation/v1","counter":0,"updatedAt":"2026-12-04T00:00:00.000Z","updatedAtMs":1796342400000}\n']
])
const hash = (data) => createHash('sha256').update(data).digest('hex')
function writeAt(root, rel, data) {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
  return file
}
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'f4-phase-b-'))
  const stateRoot = join(base, 'state')
  const manifestRoot = join(base, 'backup')
  mkdirSync(manifestRoot, { recursive: true })
  const entries = []
  for (const [rel, data] of FILES) {
    writeAt(stateRoot, rel, data)
    entries.push({ file_type: 'file', rel_path: rel, sha256: hash(data) })
  }
  symlinkSync('swarm-sessions.json', writeAt(stateRoot, 'sessions/.tmp', '') && join(stateRoot, 'sessions/agy-sessions.json'))
  rmSync(join(stateRoot, 'sessions/.tmp'))
  entries.push({ file_type: 'symlink', rel_path: 'sessions/agy-sessions.json', symlink_target: 'swarm-sessions.json' })
  const staged = [
    ['active/queue/active/existing-task.json', FILES.get('queue/active/existing-task.json')],
    ['active/sessions/swarm-sessions.json', FILES.get('sessions/swarm-sessions.json')],
    ['intake/plans/existing-plan.md', FILES.get('plans/existing-plan.md')],
    ['ledger/overnight/pool-calls-5h.jsonl', FILES.get('overnight/pool-calls-5h.jsonl')],
    ['ledger/lifecycle-transitions.jsonl', FILES.get('lifecycle-transitions.jsonl')],
    ['active/notifications/wakeup-meta.json', FILES.get('notifications/wakeup-meta.json')],
    ['active/lessons/decision-lessons.jsonl', FILES.get('lessons/decision-lessons.jsonl')],
    ['active/relay/ring-state.json', FILES.get('relay/ring-state.json')],
    ['active/overnight/gemini-model-rotation.json', FILES.get('overnight/gemini-model-rotation.json')]
  ]
  for (const [rel, data] of staged) writeAt(stateRoot, rel, data)
  const tuples = entries.filter((e) => e.file_type === 'file').map((e) => [e.rel_path, e.sha256])
  const manifest = {
    schema_version: '1.0.0', operation_id: OP_ID, snapshot_scope: 'partial_mutable_state_only',
    excluded_paths: ['archive', 'backups', 'reports', 'segment-shadow'],
    created_at: '2026-12-04T00:00:00.000Z', file_count: tuples.length,
    manifest_digest: Resolver.computeMigrationManifestV1Digest(tuples), entries
  }
  writeAt(manifestRoot, 'pre-migration-manifest.json', JSON.stringify(manifest, null, 2) + '\n')
  const record = { schema_version: '1.0.0', operation_id: OP_ID, manifest_digest: manifest.manifest_digest, cutover_at: '2026-12-04T07:50:00.000Z' }
  writeAt(manifestRoot, Resolver.DEFAULT_WITNESS_REL, JSON.stringify(record, null, 2) + '\n')
  Resolver.writeCutoverMarkerAtomic(stateRoot, record, { journalRoot: manifestRoot })
  return {
    base, stateRoot, manifestRoot, manifest,
    verifiedManifest: Resolver.adaptMigrationManifestV1(manifest),
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

test('V1 adapter matches Python default json.dumps separators and Unicode escaping', () => {
  const tuples = [
    ['active/queue/active/task.json', 'a'.repeat(64)],
    ['plans/PLAN.md', 'b'.repeat(64)],
    ['sessions/雪.json', 'c'.repeat(64)]
  ]
  assert.equal(Resolver.computeMigrationManifestV1Digest(tuples), '940f4cef8efd3370f77d262605f72ed1076353efd616d05537db381f0a79eff7')
  assert.throws(() => Resolver.computeMigrationManifestV1Digest([['../escape', 'a'.repeat(64)]]), (e) => e.code === 'path_traversal_rejected')
  assert.throws(() => Resolver.computeMigrationManifestV1Digest([['bad.json', 'not-a-hash']]), (e) => e.code === 'invalid_v1_manifest_entries')
})

test('V1 adapter validates digest domains, counts, scope and exact symlink allowlist', () => {
  const fx = fixture()
  try {
    assert.equal(fx.verifiedManifest.regular_file_count, 9)
    assert.equal(fx.verifiedManifest.symlink_count, 1)
    assert.equal(fx.verifiedManifest.entry_count, 10)
    assert.notEqual(fx.verifiedManifest.manifest_digest, fx.verifiedManifest.baseline_digest)
    assert.throws(() => Resolver.adaptMigrationManifestV1({ ...fx.manifest, manifest_digest: 'f'.repeat(64) }), (e) => e.code === 'v1_manifest_digest_mismatch')
    const bad = { ...fx.manifest, entries: [...fx.manifest.entries, { file_type: 'symlink', rel_path: 'queue/active/rogue', symlink_target: 'other' }] }
    assert.throws(() => Resolver.adaptMigrationManifestV1(bad), (e) => e.code === 'unapproved_v1_manifest_symlink')
    assert.throws(() => Resolver.classifyCanonicalPath({ verifiedManifest: {}, canonicalRel: 'active/queue/active/new.json' }), (e) => e.code === 'unverified_v1_manifest')
  } finally { fx.cleanup() }
})

test('canonical-only create/update/delete and baseline-backed update/append are separated', () => {
  const fx = fixture()
  try {
    const common = { stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: fx.verifiedManifest }
    assert.equal(Resolver.classifyCanonicalPath({ verifiedManifest: fx.verifiedManifest, canonicalRel: 'active/queue/active/new.json' }).classification, 'canonical_only')
    assert.equal(Resolver.classifyCanonicalPath({ verifiedManifest: fx.verifiedManifest, canonicalRel: 'active/sessions/swarm-sessions.json' }).classification, 'baseline_backed')
    assert.throws(() => Resolver.classifyCanonicalPath({ verifiedManifest: fx.verifiedManifest, canonicalRel: 'active/relay/ring-state.json' }), (e) => e.code === 'canonical_namespace_not_allowlisted')

    const first = '{"taskId":"new","state":"queued"}\n'
    Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/new.json', content: first })
    const target = join(fx.stateRoot, 'active/queue/active/new.json')
    assert.equal(readFileSync(target, 'utf8'), first)
    assert.equal(existsSync(join(fx.stateRoot, 'queue/active/new.json')), false)
    assert.throws(() => Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/new.json', content: first }), (e) => e.code === 'canonical_target_exists')
    const second = '{"taskId":"new","state":"planning"}\n'
    Resolver.updateCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/new.json', content: second, expectedSha256: hash(first) })
    assert.equal(readFileSync(target, 'utf8'), second)
    assert.throws(() => Resolver.updateCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/new.json', content: first, expectedSha256: hash(first) }), (e) => e.code === 'canonical_revision_conflict')

    const session = '{"sessions":[{"quotaPool":"test","status":"active"}]}\n'
    Resolver.updateBaselineAtomic({ ...common, canonicalRel: 'active/sessions/swarm-sessions.json', legacyRel: 'sessions/swarm-sessions.json', content: session })
    assert.equal(readFileSync(join(fx.stateRoot, 'active/sessions/swarm-sessions.json'), 'utf8'), session)
    assert.equal(readFileSync(join(fx.stateRoot, 'sessions/swarm-sessions.json'), 'utf8'), FILES.get('sessions/swarm-sessions.json'))

    const notification = '{"reports":2}\n'
    Resolver.updateBaselineAtomic({ ...common, canonicalRel: 'active/notifications/wakeup-meta.json', legacyRel: 'notifications/wakeup-meta.json', content: notification })
    assert.equal(readFileSync(join(fx.stateRoot, 'active/notifications/wakeup-meta.json'), 'utf8'), notification)
    assert.equal(readFileSync(join(fx.stateRoot, 'notifications/wakeup-meta.json'), 'utf8'), FILES.get('notifications/wakeup-meta.json'))

    Resolver.appendBaselineOnlyDurable({ ...common, canonicalRel: 'active/lessons/decision-lessons.jsonl', record: { lesson: 'canonical' } })
    assert.ok(readFileSync(join(fx.stateRoot, 'active/lessons/decision-lessons.jsonl'), 'utf8').endsWith('{"lesson":"canonical"}\n'))
    assert.equal(readFileSync(join(fx.stateRoot, 'lessons/decision-lessons.jsonl'), 'utf8'), FILES.get('lessons/decision-lessons.jsonl'))

    Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'ledger/STOP_SWARM', content: 'stop=1\n' })
    assert.equal(existsSync(join(fx.stateRoot, 'overnight/STOP_SWARM')), false)
    Resolver.deleteCanonicalOnlyAtomic({ ...common, canonicalRel: 'ledger/STOP_SWARM', expectedSha256: hash('stop=1\n') })
    const journal = Resolver.inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: OP_ID })
    assert.equal(journal.status, 'clean')
    assert.equal(journal.unresolved.length, 0)
  } finally { fx.cleanup() }
})

test('canonical append affects only canonical JSONL targets and leaves legacy bytes unchanged', () => {
  const fx = fixture()
  try {
    const common = { stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: fx.verifiedManifest }
    const legacyLedger = join(fx.stateRoot, 'overnight/pool-calls-5h.jsonl')
    const before = readFileSync(legacyLedger, 'utf8')
    Resolver.appendCanonicalOnlyDurable({ ...common, canonicalRel: 'ledger/overnight/pool-calls-5h.jsonl', record: { quotaPool: 'test', atMs: 42 } })
    assert.ok(readFileSync(join(fx.stateRoot, 'ledger/overnight/pool-calls-5h.jsonl'), 'utf8').endsWith('{"quotaPool":"test","atMs":42}\n'))
    assert.equal(readFileSync(legacyLedger, 'utf8'), before)
    Resolver.appendCanonicalOnlyDurable({ ...common, canonicalRel: 'ledger/lifecycle-transitions.jsonl', record: { event: 'fixture-test' } })
    assert.equal(readFileSync(join(fx.stateRoot, 'lifecycle-transitions.jsonl'), 'utf8'), FILES.get('lifecycle-transitions.jsonl'))
    assert.equal(Resolver.inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: OP_ID }).status, 'clean')
  } finally { fx.cleanup() }
})

test('approved sessions symlink reads exact alias and rejects arbitrary target', () => {
  const fx = fixture()
  try {
    const result = Resolver.readApprovedSessionsAlias({ stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: fx.verifiedManifest })
    assert.equal(result.resolvedRel, 'active/sessions/swarm-sessions.json')
    assert.equal(result.data.sessions[0].quotaPool, 'test')
    rmSync(join(fx.stateRoot, 'sessions/agy-sessions.json'))
    symlinkSync('/etc/passwd', join(fx.stateRoot, 'sessions/agy-sessions.json'))
    assert.throws(() => Resolver.readApprovedSessionsAlias({ stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: fx.verifiedManifest }), (e) => e.code === 'sessions_alias_target_mismatch')
  } finally { fx.cleanup() }
})

test('canonical paths and resource locks remain within explicit opt-in root', () => {
  const fx = fixture()
  const saved = {
    layout: process.env.SWARM_STATE_LAYOUT,
    root: process.env.SWARM_STATE_DIR,
    manifest: process.env.SWARM_MIGRATION_MANIFEST_ROOT,
    witness: process.env.SWARM_MIGRATION_WITNESS_ROOT
  }
  try {
    process.env.SWARM_STATE_LAYOUT = 'canonical'
    process.env.SWARM_STATE_DIR = fx.stateRoot
    process.env.SWARM_MIGRATION_MANIFEST_ROOT = fx.manifestRoot
    process.env.SWARM_MIGRATION_WITNESS_ROOT = fx.manifestRoot
    const paths = statePaths()
    assert.equal(paths.queueActiveDir, join(fx.stateRoot, 'active/queue/active'))
    assert.equal(paths.poolCallsPath, join(fx.stateRoot, 'ledger/overnight/pool-calls-5h.jsonl'))
    assert.equal(resolveStateRootForPath(paths.quotaLedgerDir), fx.stateRoot)
    const path = orchestratorLockPath(fx.stateRoot, { resource: 'orchestrator' })
    assert.equal(path, join(fx.stateRoot, 'ledger/orchestrator.lock.json'))
    const acquired = acquireOrchestratorLock({ stateDir: fx.stateRoot, runId: 'test', resource: 'orchestrator', holder: 'test', pid: process.pid })
    assert.equal(acquired.ok, true)
    assert.equal(renewOrchestratorLock({ stateDir: fx.stateRoot, runId: 'test', resource: 'orchestrator', generation: acquired.lock.generation, pid: process.pid }).ok, true)
    assert.equal(releaseOrchestratorLock({ stateDir: fx.stateRoot, runId: 'test', resource: 'orchestrator', generation: acquired.lock.generation, pid: process.pid }).released, true)
    assert.equal(existsSync(path), false)

    const relayLockPath = orchestratorLockPath(paths.relayDir, { resource: 'relay-ring' })
    assert.equal(relayLockPath, join(fx.stateRoot, 'ledger/relay-ring.lock.json'))
    const relayLock = acquireOrchestratorLock({
      stateDir: paths.relayDir,
      runId: 'relay-ring-test',
      resource: 'relay-ring',
      holder: 'test',
      pid: process.pid
    })
    assert.equal(relayLock.ok, true)
    assert.equal(existsSync(relayLockPath), true)
    assert.equal(existsSync(join(fx.stateRoot, 'relay/relay-ring.lock.json')), false)
    assert.equal(releaseOrchestratorLock({
      stateDir: paths.relayDir,
      runId: 'relay-ring-test',
      resource: 'relay-ring',
      generation: relayLock.lock.generation,
      pid: process.pid
    }).released, true)

    const legacyRing = join(fx.stateRoot, 'relay/ring-state.json')
    const legacyRingBefore = readFileSync(legacyRing, 'utf8')
    const ring = JSON.parse(readFileSync(join(paths.relayDir, 'ring-state.json'), 'utf8'))
    writeRingState(paths.relayDir, { ...ring, generation: 1, updatedAt: '2026-12-04T08:00:00.000Z' })
    assert.equal(JSON.parse(readFileSync(join(paths.relayDir, 'ring-state.json'), 'utf8')).generation, 1)
    assert.equal(readFileSync(legacyRing, 'utf8'), legacyRingBefore)

    const legacyRotation = join(fx.stateRoot, 'overnight/gemini-model-rotation.json')
    const legacyRotationBefore = readFileSync(legacyRotation, 'utf8')
    const rotation = advanceGeminiApiRotation(paths.overnightDir, {
      nowMs: Date.parse('2026-12-04T08:00:00.000Z'),
      models: ['fixture-model-a', 'fixture-model-b']
    })
    assert.equal(rotation.primaryModel, 'fixture-model-a')
    assert.equal(JSON.parse(readFileSync(paths.rotationPath, 'utf8')).counter, 1)
    assert.equal(readFileSync(legacyRotation, 'utf8'), legacyRotationBefore)
  } finally {
    if (saved.layout === undefined) delete process.env.SWARM_STATE_LAYOUT; else process.env.SWARM_STATE_LAYOUT = saved.layout
    if (saved.root === undefined) delete process.env.SWARM_STATE_DIR; else process.env.SWARM_STATE_DIR = saved.root
    if (saved.manifest === undefined) delete process.env.SWARM_MIGRATION_MANIFEST_ROOT; else process.env.SWARM_MIGRATION_MANIFEST_ROOT = saved.manifest
    if (saved.witness === undefined) delete process.env.SWARM_MIGRATION_WITNESS_ROOT; else process.env.SWARM_MIGRATION_WITNESS_ROOT = saved.witness
    fx.cleanup()
  }
})

test('concurrent createCanonicalOnlyAtomic race: exactly one writer succeeds with no partial or leftover files', async () => {
  const fx = fixture()
  try {
    const resolverUrl = new URL('../../scripts/swarm-state-dual-resolver.mjs', import.meta.url).href
    const workerCode = `
      import * as Resolver from ${JSON.stringify(resolverUrl)};
      const { stateRoot, manifestRoot, workerId, canonicalRel, content } = JSON.parse(process.argv[1]);
      const verifiedManifest = Resolver.readAndAdaptMigrationManifestV1({ manifestRoot });
      try {
        const res = Resolver.createCanonicalOnlyAtomic({
          stateRoot,
          witnessRoot: manifestRoot,
          verifiedManifest,
          canonicalRel,
          content
        });
        process.stdout.write(JSON.stringify({ ok: true, workerId, attemptId: res.attemptId }));
      } catch (err) {
        process.stdout.write(JSON.stringify({ ok: false, workerId, code: err?.code || 'unknown', message: err?.message || String(err) }));
      }
    `
    const canonicalRel = 'active/queue/active/race-task.json'
    const runWorker = (workerId) => new Promise((resolvePromise, rejectPromise) => {
      const content = JSON.stringify({ taskId: 'race-task', winner: workerId }) + '\n'
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, JSON.stringify({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        workerId,
        canonicalRel,
        content
      })], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
      child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })
      child.on('error', rejectPromise)
      child.on('close', (code) => {
        if (code !== 0) return rejectPromise(new Error(`worker ${workerId} exited ${code}: ${err}`))
        resolvePromise({ ...JSON.parse(out), content })
      })
    })

    const results = await Promise.all([1, 2, 3, 4].map(runWorker))
    const winners = results.filter((r) => r.ok)
    const losers = results.filter((r) => !r.ok)

    assert.equal(winners.length, 1, `expected exactly 1 winner, got ${JSON.stringify(results)}`)
    assert.equal(losers.length, 3)
    for (const loser of losers) {
      assert.equal(loser.code, 'canonical_target_exists')
    }

    const targetPath = join(fx.stateRoot, canonicalRel)
    assert.equal(readFileSync(targetPath, 'utf8'), winners[0].content)
    const activeEntries = readdirSync(join(fx.stateRoot, 'active/queue/active'))
    assert.equal(activeEntries.some((name) => name.includes('.tmp.')), false, 'no leftover temp files')
    assert.equal(Resolver.inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: OP_ID }).status, 'clean')
  } finally {
    fx.cleanup()
  }
})

test('parent-directory replacement and symlink substitution fail closed for create, update, and append', () => {
  const fx = fixture()
  try {
    const common = { stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: fx.verifiedManifest }
    const outsideDir = join(fx.base, 'outside-escape')
    mkdirSync(outsideDir, { recursive: true })

    // 1. Seed a canonical-only file, then replace its parent directory with a symlink to outsideDir
    const initial = '{"taskId":"sym-test","state":"queued"}\n'
    Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/sym-test.json', content: initial })
    rmSync(join(fx.stateRoot, 'active/queue/active'), { recursive: true, force: true })
    symlinkSync(outsideDir, join(fx.stateRoot, 'active/queue/active'))

    assert.throws(
      () => Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/escaped-create.json', content: '{"escaped":true}\n' }),
      (e) => e.code === 'symlink_rejected'
    )
    assert.throws(
      () => Resolver.updateCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/sym-test.json', content: '{"escaped":true}\n', expectedSha256: hash(initial) }),
      (e) => e.code === 'symlink_rejected'
    )
    assert.deepEqual(readdirSync(outsideDir), [], 'no files written outside pinned directory')

    // 2. Replace ledger/overnight parent directory with a symlink to outsideDir -> appendCanonicalOnlyDurable fails closed
    rmSync(join(fx.stateRoot, 'ledger/overnight'), { recursive: true, force: true })
    symlinkSync(outsideDir, join(fx.stateRoot, 'ledger/overnight'))
    assert.throws(
      () => Resolver.appendCanonicalOnlyDurable({ ...common, canonicalRel: 'ledger/overnight/pool-calls-5h.jsonl', record: { quotaPool: 'escape' } }),
      (e) => e.code === 'symlink_rejected'
    )
    assert.deepEqual(readdirSync(outsideDir), [], 'append wrote nothing outside pinned directory')

    // 3. Symlink substitution on the target leaf itself -> update and append fail closed without modifying symlink target
    rmSync(join(fx.stateRoot, 'active/queue/active'))
    mkdirSync(join(fx.stateRoot, 'active/queue/active'), { recursive: true })
    const outsideFile = join(outsideDir, 'victim.txt')
    writeFileSync(outsideFile, 'untouched\n')
    symlinkSync(outsideFile, join(fx.stateRoot, 'active/queue/active/leaf-link.json'))
    assert.throws(
      () => Resolver.updateCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/leaf-link.json', content: 'pwned\n', expectedSha256: hash('untouched\n') }),
      (e) => e.code === 'ELOOP' || e.code === 'symlink_rejected'
    )

    rmSync(join(fx.stateRoot, 'ledger/overnight'))
    mkdirSync(join(fx.stateRoot, 'ledger/overnight'), { recursive: true })
    symlinkSync(outsideFile, join(fx.stateRoot, 'ledger/overnight/leaf-link.jsonl'))
    assert.throws(
      () => Resolver.appendCanonicalOnlyDurable({ ...common, canonicalRel: 'ledger/overnight/leaf-link.jsonl', record: { escaped: true } }),
      (e) => e.code === 'ELOOP' || e.code === 'symlink_rejected' || e.code === 'io_error'
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), 'untouched\n', 'symlink target file remains untouched')
  } finally {
    fx.cleanup()
  }
})

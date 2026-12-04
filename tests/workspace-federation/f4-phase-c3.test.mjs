import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as Resolver from '../../scripts/swarm-state-dual-resolver.mjs'
import { executeC1Rebase } from '../../scripts/swarm-state-c1-rebase.mjs'
import { acquireOrchestratorLock, orchestratorLockPath, releaseOrchestratorLock } from '../../scripts/swarm-orchestrator-lock.mjs'

const V1_OP_ID = 'bd39ee85-b47c-47d5-9a1d-08ff5dba628c'
const V2_OP_ID = '22222222-3333-4444-8555-666666666666'
const hash = (data) => createHash('sha256').update(data).digest('hex')
const ResolverTargets = () => [
  'active/lessons/decision-lessons.jsonl',
  'ledger/lifecycle-transitions.jsonl',
  'active/overnight/overnight-report.json',
  'active/overnight/last-tick-status.txt',
  'active/overnight/cron.log',
  'active/queue/cases/cases.sqlite'
]

function writeAt(root, rel, data) {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
  return file
}

function createCasesDb(dbPath, payloadValue, updatedAt) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  try {
    db.pragma('journal_mode = WAL')
    db.exec('CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, payload_json TEXT, updated_at TEXT)')
    db.prepare('INSERT OR REPLACE INTO cases (id, payload_json, updated_at) VALUES (?, ?, ?)').run('case-001', payloadValue, updatedAt)
  } finally {
    db.close()
  }
}

function createV1DivergedFixture() {
  const base = mkdtempSync(join(tmpdir(), 'f4-phase-c3-'))
  const stateRoot = join(base, 'state')
  const manifestRoot = join(base, 'backup')
  mkdirSync(manifestRoot, { recursive: true })

  const v1Files = new Map([
    ['queue/active/existing-task.json', '{"taskId":"existing-task","state":"queued"}\n'],
    ['sessions/swarm-sessions.json', '{"sessions":[{"quotaPool":"test","status":"idle"}]}\n'],
    ['plans/existing-plan.md', '# Existing plan\n'],
    ['overnight/pool-calls-5h.jsonl', '{"quotaPool":"old","atMs":1}\n'],
    ['lifecycle-transitions.jsonl', '{"event":"baseline"}\n'],
    ['lessons/decision-lessons.jsonl', '{"lesson":"baseline"}\n'],
    ['overnight/overnight-report.json', '{"ticksExecuted":0}\n'],
    ['overnight/last-tick-status.txt', '[00:00 IST] idle\n'],
    ['overnight/cron.log', '[00:00] baseline\n'],
    ['relay/ring-state.json', '{"schema":"ring-state/v1","generation":0}\n']
  ])

  const entries = []
  for (const [rel, data] of v1Files) {
    writeAt(stateRoot, rel, data)
    entries.push({ file_type: 'file', rel_path: rel, sha256: hash(data) })
  }
  // Seed SQLite DB in both legacy and canonical (identical at V1 snapshot)
  createCasesDb(join(stateRoot, 'queue/cases/cases.sqlite'), '{"status":"v1"}', '2026-12-04T00:00:00.000Z')
  createCasesDb(join(stateRoot, 'active/queue/cases/cases.sqlite'), '{"status":"v1"}', '2026-12-04T00:00:00.000Z')
  entries.push({
    file_type: 'file',
    rel_path: 'queue/cases/cases.sqlite',
    sha256: hash(readFileSync(join(stateRoot, 'queue/cases/cases.sqlite')))
  })

  // Approved sessions symlink
  writeAt(stateRoot, 'sessions/.tmp', '')
  symlinkSync('swarm-sessions.json', join(stateRoot, 'sessions/agy-sessions.json'))
  rmSync(join(stateRoot, 'sessions/.tmp'))
  entries.push({ file_type: 'symlink', rel_path: 'sessions/agy-sessions.json', symlink_target: 'swarm-sessions.json' })

  // Stage canonical copies matching V1
  const staged = [
    ['active/queue/active/existing-task.json', v1Files.get('queue/active/existing-task.json')],
    ['active/sessions/swarm-sessions.json', v1Files.get('sessions/swarm-sessions.json')],
    ['intake/plans/existing-plan.md', v1Files.get('plans/existing-plan.md')],
    ['ledger/overnight/pool-calls-5h.jsonl', v1Files.get('overnight/pool-calls-5h.jsonl')],
    ['ledger/lifecycle-transitions.jsonl', v1Files.get('lifecycle-transitions.jsonl')],
    ['active/lessons/decision-lessons.jsonl', v1Files.get('lessons/decision-lessons.jsonl')],
    ['active/overnight/overnight-report.json', v1Files.get('overnight/overnight-report.json')],
    ['active/overnight/last-tick-status.txt', v1Files.get('overnight/last-tick-status.txt')],
    ['active/overnight/cron.log', v1Files.get('overnight/cron.log')],
    ['active/relay/ring-state.json', v1Files.get('relay/ring-state.json')]
  ]
  for (const [rel, data] of staged) writeAt(stateRoot, rel, data)

  const tuples = entries.filter((e) => e.file_type === 'file').map((e) => [e.rel_path, e.sha256])
  const v1Manifest = {
    schema_version: '1.0.0',
    operation_id: V1_OP_ID,
    snapshot_scope: 'partial_mutable_state_only',
    excluded_paths: ['archive', 'backups', 'reports', 'segment-shadow'],
    created_at: '2026-12-04T00:00:00.000Z',
    file_count: tuples.length,
    manifest_digest: Resolver.computeMigrationManifestV1Digest(tuples),
    entries
  }
  writeAt(manifestRoot, 'pre-migration-manifest.json', JSON.stringify(v1Manifest, null, 2) + '\n')
  const v1Record = {
    schema_version: '1.0.0',
    operation_id: V1_OP_ID,
    manifest_digest: v1Manifest.manifest_digest,
    cutover_at: '2026-12-04T07:50:00.000Z'
  }
  writeAt(manifestRoot, Resolver.DEFAULT_WITNESS_REL, JSON.stringify(v1Record, null, 2) + '\n')
  Resolver.writeCutoverMarkerAtomic(stateRoot, v1Record, { journalRoot: manifestRoot })

  // Introduce the 6 post-V1 legacy divergences
  writeAt(stateRoot, 'lessons/decision-lessons.jsonl', v1Files.get('lessons/decision-lessons.jsonl') + '{"lesson":"delta-1"}\n{"lesson":"delta-2"}\n')
  writeAt(stateRoot, 'lifecycle-transitions.jsonl', v1Files.get('lifecycle-transitions.jsonl') + '{"event":"delta-1"}\n')
  writeAt(stateRoot, 'overnight/overnight-report.json', '{"ticksExecuted":3}\n')
  writeAt(stateRoot, 'overnight/last-tick-status.txt', '[13:30 IST] queue_idle\n')
  writeAt(stateRoot, 'overnight/cron.log', v1Files.get('overnight/cron.log') + '[13:30] tick ok\n')
  createCasesDb(join(stateRoot, 'queue/cases/cases.sqlite'), '{"status":"v2-legacy"}', '2026-12-04T13:30:00.000Z')

  return {
    base,
    stateRoot,
    manifestRoot,
    v1Manifest,
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

test('Generation-2 authority fails closed with zero fallback to V1 when V2 marker/witness is absent', () => {
  const fx = createV1DivergedFixture()
  try {
    assert.throws(
      () => Resolver.resolveVerifiedCanonicalContext({
        stateRoot: fx.stateRoot,
        env: {
          SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot,
          SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot,
          SWARM_MIGRATION_GENERATION: '2'
        }
      }),
      (e) => e.code === 'v2_authority_missing'
    )
    assert.throws(
      () => Resolver.resolveVerifiedCanonicalContext({
        stateRoot: fx.stateRoot,
        env: {
          SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot,
          SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot,
          SWARM_MIGRATION_GENERATION: '3'
        }
      }),
      (e) => e.code === 'invalid_migration_generation'
    )
  } finally {
    fx.cleanup()
  }
})

test('C1 one-time 6-destination rebase commits Generation-2 authority, preserves V1, and blocks reuse', async () => {
  const fx = createV1DivergedFixture()
  try {
    const v1MarkerBefore = readFileSync(join(fx.stateRoot, Resolver.CUTOVER_MARKER_REL), 'utf8')
    const v1WitnessBefore = readFileSync(join(fx.manifestRoot, Resolver.DEFAULT_WITNESS_REL), 'utf8')

    const result = await executeC1Rebase({
      stateRoot: fx.stateRoot,
      manifestRoot: fx.manifestRoot,
      operationId: V2_OP_ID,
      sqliteDecision: 'promote_legacy',
      sqliteRedactedRecordId: 'case-001'
    })

    assert.equal(result.ok, true)
    assert.equal(result.generation, 2)
    assert.equal(result.operation_id, V2_OP_ID)
    assert.equal(result.parent_operation_id, V1_OP_ID)
    assert.equal(result.receipt.files.length, 5)
    assert.equal(result.receipt.sqlite.operator_decision, 'promote_legacy')
    assert.equal(result.receipt.sqlite.canonical_post_integrity, 'ok')

    // V1 artifacts remain untouched
    assert.equal(readFileSync(join(fx.stateRoot, Resolver.CUTOVER_MARKER_REL), 'utf8'), v1MarkerBefore)
    assert.equal(readFileSync(join(fx.manifestRoot, Resolver.DEFAULT_WITNESS_REL), 'utf8'), v1WitnessBefore)

    // Canonical files reconciled cleanly
    assert.ok(readFileSync(join(fx.stateRoot, 'active/lessons/decision-lessons.jsonl'), 'utf8').includes('delta-2'))
    assert.ok(readFileSync(join(fx.stateRoot, 'ledger/lifecycle-transitions.jsonl'), 'utf8').includes('delta-1'))
    assert.equal(readFileSync(join(fx.stateRoot, 'active/overnight/overnight-report.json'), 'utf8'), '{"ticksExecuted":3}\n')

    // Canonical SQLite promoted cleanly
    const db = new Database(join(fx.stateRoot, 'active/queue/cases/cases.sqlite'), { readonly: true })
    try {
      const row = db.prepare('SELECT payload_json, updated_at FROM cases WHERE id = ?').get('case-001')
      assert.equal(row.payload_json, '{"status":"v2-legacy"}')
      assert.equal(row.updated_at, '2026-12-04T13:30:00.000Z')
    } finally {
      db.close()
    }

    // Independent C1 journal is clean
    const c1Journal = Resolver.inspectDurableJournal({
      stateRoot: fx.stateRoot,
      journalRoot: fx.manifestRoot,
      journalRel: Resolver.DEFAULT_C1_JOURNAL_REL,
      operationId: V2_OP_ID
    })
    assert.equal(c1Journal.status, 'clean')
    const journalRows = readFileSync(join(fx.manifestRoot, Resolver.DEFAULT_C1_JOURNAL_REL), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const sqliteStages = journalRows.filter((row) => row.operation_id === V2_OP_ID && row.target_rel === 'active/queue/cases/cases.sqlite').map((row) => row.stage)
    assert.deepEqual(sqliteStages, ['attempted', 'committed'])

    // Generation-2 context resolves and authorizes canonical-only writes
    const ctx = Resolver.resolveVerifiedCanonicalContext({
      stateRoot: fx.stateRoot,
      env: {
        SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot,
        SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot,
        SWARM_MIGRATION_GENERATION: '2'
      }
    })
    assert.equal(ctx.generation, 2)
    assert.equal(ctx.authority.operation_id, V2_OP_ID)
    assert.equal(ctx.verifiedManifest.reconciliation_receipt_digest, result.reconciliation_receipt_digest)
    const markerPath = join(fx.stateRoot, Resolver.CUTOVER_MARKER_V2_REL)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
    const originalCutoverAt = marker.cutover_at
    marker.cutover_at = '2026-12-05T00:00:00.000Z'
    writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n')
    assert.throws(
      () => Resolver.resolveVerifiedCanonicalContext({ stateRoot: fx.stateRoot, env: { SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot, SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot, SWARM_MIGRATION_GENERATION: '2' } }),
      (e) => e.code === 'cutover_v2_mismatch'
    )
    marker.cutover_at = originalCutoverAt
    writeFileSync(markerPath, JSON.stringify(marker, null, 2) + '\n')
    const receiptPath = join(fx.manifestRoot, Resolver.DEFAULT_C1_RECEIPT_REL)
    writeFileSync(receiptPath, readFileSync(receiptPath, 'utf8') + ' ')
    assert.throws(
      () => Resolver.resolveVerifiedCanonicalContext({ stateRoot: fx.stateRoot, env: { SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot, SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot, SWARM_MIGRATION_GENERATION: '2' } }),
      (e) => e.code === 'v2_receipt_digest_mismatch'
    )

    // Reuse is blocked (one-time enforcement)
    await assert.rejects(
      () => executeC1Rebase({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        sqliteDecision: 'retain_canonical'
      }),
      (e) => e.code === 'c1_rebase_already_committed'
    )
  } finally {
    fx.cleanup()
  }
})

test('C1 rebase rejects unallowlisted destinations, preimage mismatch, prefix mismatch, and missing sqliteDecision', async () => {
  const fx = createV1DivergedFixture()
  try {
    await assert.rejects(
      () => executeC1Rebase({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        targets: ['active/relay/ring-state.json'],
        sqliteDecision: 'retain_canonical'
      }),
      (e) => e.code === 'c1_destination_not_allowlisted'
    )

    await assert.rejects(
      () => executeC1Rebase({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        targets: ResolverTargets(),
      }),
      (e) => e.code === 'sqlite_decision_required'
    )

    // Corrupt legacy prefix on lessons ledger
    writeAt(fx.stateRoot, 'lessons/decision-lessons.jsonl', '{"lesson":"tampered-prefix"}\n')
    await assert.rejects(
      () => executeC1Rebase({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        targets: ResolverTargets(),
        sqliteDecision: 'retain_canonical'
      }),
      (e) => e.code === 'legacy_prefix_mismatch'
    )

    // Restore the frozen lessons source, then corrupt canonical preimage on overnight-report.json
    writeAt(fx.stateRoot, 'lessons/decision-lessons.jsonl', '{"lesson":"baseline"}\n{"lesson":"delta-1"}\n{"lesson":"delta-2"}\n')
    writeAt(fx.stateRoot, 'active/overnight/overnight-report.json', '{"ticksExecuted":999}\n')
    await assert.rejects(
      () => executeC1Rebase({
        stateRoot: fx.stateRoot,
        manifestRoot: fx.manifestRoot,
        targets: ResolverTargets(),
        sqliteDecision: 'retain_canonical'
      }),
      (e) => e.code === 'canonical_preimage_mismatch'
    )
  } finally {
    fx.cleanup()
  }
})

test('swarm-tick-notify wrapper enforces canonical overrides, broken-symlink STOP_SWARM, and non-symlink logs', () => {
  const base = mkdtempSync(join(tmpdir(), 'f4-wrapper-c3-'))
  const wrapper = '/home/sunilkr/Code/entry/swarm-tick-notify'
  try {
    const stateRoot = join(base, 'state')
    const dispatchDir = join(base, 'dispatch')
    mkdirSync(join(stateRoot, 'ledger'), { recursive: true })
    mkdirSync(join(stateRoot, 'active/overnight'), { recursive: true })

    // 1. Inconsistent SWARM_OVERNIGHT_STATE_DIR in canonical mode fails closed (exit 2)
    assert.throws(
      () => execFileSync(wrapper, [], {
        env: {
          ...process.env,
          SWARM_STATE_DIR: stateRoot,
          SWARM_STATE_LAYOUT: 'canonical',
          SWARM_OVERNIGHT_STATE_DIR: join(stateRoot, 'overnight'),
          DISPATCH_STATE_DIR: dispatchDir
        },
        stdio: 'pipe'
      }),
      (err) => err.status === 2
    )

    // 2. Broken symlink at ledger/STOP_SWARM stops cleanly before creating dispatchDir
    symlinkSync(join(base, 'nonexistent-target'), join(stateRoot, 'ledger/STOP_SWARM'))
    execFileSync(wrapper, [], {
      env: {
        ...process.env,
        SWARM_STATE_DIR: stateRoot,
        SWARM_STATE_LAYOUT: 'canonical',
        DISPATCH_STATE_DIR: dispatchDir,
        SWARM_OVERNIGHT_BIN: '/bin/false'
      },
      stdio: 'pipe'
    })
    assert.equal(existsSync(dispatchDir), false, 'stopped before creating dispatchDir or invoking swarm')
    rmSync(join(stateRoot, 'ledger/STOP_SWARM'))

    // 3. Symlinked dispatch state is rejected before invoking swarm.
    const dispatchTarget = join(base, 'dispatch-target')
    mkdirSync(dispatchTarget, { recursive: true })
    symlinkSync(dispatchTarget, dispatchDir)
    assert.throws(
      () => execFileSync(wrapper, [], {
        env: {
          ...process.env,
          SWARM_STATE_DIR: stateRoot,
          SWARM_STATE_LAYOUT: 'canonical',
          DISPATCH_STATE_DIR: dispatchDir,
          SWARM_OVERNIGHT_BIN: '/bin/false'
        },
        stdio: 'pipe'
      }),
      (err) => err.status === 2
    )
    rmSync(dispatchDir)

    // 4. Symlinked cron.log in canonical mode fails closed (exit 2)
    rmSync(join(stateRoot, 'active/overnight/cron.log'), { force: true })
    symlinkSync(join(base, 'escape.log'), join(stateRoot, 'active/overnight/cron.log'))
    assert.throws(
      () => execFileSync(wrapper, [], {
        env: {
          ...process.env,
          SWARM_STATE_DIR: stateRoot,
          SWARM_STATE_LAYOUT: 'canonical',
          DISPATCH_STATE_DIR: dispatchDir,
          SWARM_OVERNIGHT_BIN: '/bin/false'
        },
        stdio: 'pipe'
      }),
      (err) => err.status === 2
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Generation-2 canonical ops (locks, create, append, baseline update, sessions alias) succeed and fail closed without V2 marker', async () => {
  const fx = createV1DivergedFixture()
  const saved = {
    layout: process.env.SWARM_STATE_LAYOUT,
    root: process.env.SWARM_STATE_DIR,
    manifest: process.env.SWARM_MIGRATION_MANIFEST_ROOT,
    witness: process.env.SWARM_MIGRATION_WITNESS_ROOT,
    gen: process.env.SWARM_MIGRATION_GENERATION
  }
  try {
    await executeC1Rebase({
      stateRoot: fx.stateRoot,
      manifestRoot: fx.manifestRoot,
      operationId: V2_OP_ID,
      sqliteDecision: 'retain_canonical',
      sqliteRedactedRecordId: 'case-001'
    })

    process.env.SWARM_STATE_LAYOUT = 'canonical'
    process.env.SWARM_STATE_DIR = fx.stateRoot
    process.env.SWARM_MIGRATION_MANIFEST_ROOT = fx.manifestRoot
    process.env.SWARM_MIGRATION_WITNESS_ROOT = fx.manifestRoot
    process.env.SWARM_MIGRATION_GENERATION = '2'

    const ctx = Resolver.resolveVerifiedCanonicalContext({ stateRoot: fx.stateRoot })
    assert.equal(ctx.generation, 2)
    const common = { stateRoot: fx.stateRoot, witnessRoot: fx.manifestRoot, verifiedManifest: ctx.verifiedManifest }

    // 1. acquireOrchestratorLock / releaseOrchestratorLock under Generation-2
    const lockPath = orchestratorLockPath(fx.stateRoot, { resource: 'orchestrator' })
    assert.equal(lockPath, join(fx.stateRoot, 'ledger/orchestrator.lock.json'))
    const acquired = acquireOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'gen2-canary-test',
      resource: 'orchestrator',
      holder: 'test',
      pid: process.pid
    })
    assert.equal(acquired.ok, true)
    assert.equal(existsSync(lockPath), true)
    const released = releaseOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'gen2-canary-test',
      resource: 'orchestrator',
      generation: acquired.lock.generation,
      pid: process.pid
    })
    assert.equal(released.released, true)
    assert.equal(existsSync(lockPath), false)

    // 2. createCanonicalOnlyAtomic under Generation-2
    const createdContent = '{"taskId":"gen2-task","state":"queued"}\n'
    Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/gen2-task.json', content: createdContent })
    assert.equal(readFileSync(join(fx.stateRoot, 'active/queue/active/gen2-task.json'), 'utf8'), createdContent)

    // 3. appendCanonicalOnlyDurable under Generation-2
    Resolver.appendCanonicalOnlyDurable({
      ...common,
      canonicalRel: 'ledger/overnight/pool-calls-5h.jsonl',
      record: { quotaPool: 'gen2-test', atMs: 123 }
    })
    assert.ok(readFileSync(join(fx.stateRoot, 'ledger/overnight/pool-calls-5h.jsonl'), 'utf8').includes('gen2-test'))

    // 4. updateBaselineAtomic under Generation-2 (updates canonical ring-state, leaves legacy untouched)
    const legacyRingBefore = readFileSync(join(fx.stateRoot, 'relay/ring-state.json'), 'utf8')
    const nextRing = '{"schema":"ring-state/v1","generation":2}\n'
    Resolver.updateBaselineAtomic({
      ...common,
      canonicalRel: 'active/relay/ring-state.json',
      legacyRel: 'relay/ring-state.json',
      content: nextRing
    })
    assert.equal(readFileSync(join(fx.stateRoot, 'active/relay/ring-state.json'), 'utf8'), nextRing)
    assert.equal(readFileSync(join(fx.stateRoot, 'relay/ring-state.json'), 'utf8'), legacyRingBefore)

    // 5. readApprovedSessionsAlias under Generation-2
    const alias = Resolver.readApprovedSessionsAlias(common)
    assert.equal(alias.resolvedRel, 'active/sessions/swarm-sessions.json')
    assert.equal(alias.data.sessions[0].quotaPool, 'test')

    // 6. State I/O journal is clean for V2 operation_id
    const journal = Resolver.inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: V2_OP_ID })
    assert.equal(journal.status, 'clean')

    // 7. No fallback to V1: removing V2 marker causes Generation-2 capability to fail closed
    rmSync(join(fx.stateRoot, Resolver.CUTOVER_MARKER_V2_REL))
    assert.throws(
      () => Resolver.createCanonicalOnlyAtomic({ ...common, canonicalRel: 'active/queue/active/gen2-fail.json', content: '{}\n' }),
      (e) => e.code === 'v2_authority_missing'
    )
  } finally {
    if (saved.layout === undefined) delete process.env.SWARM_STATE_LAYOUT; else process.env.SWARM_STATE_LAYOUT = saved.layout
    if (saved.root === undefined) delete process.env.SWARM_STATE_DIR; else process.env.SWARM_STATE_DIR = saved.root
    if (saved.manifest === undefined) delete process.env.SWARM_MIGRATION_MANIFEST_ROOT; else process.env.SWARM_MIGRATION_MANIFEST_ROOT = saved.manifest
    if (saved.witness === undefined) delete process.env.SWARM_MIGRATION_WITNESS_ROOT; else process.env.SWARM_MIGRATION_WITNESS_ROOT = saved.witness
    if (saved.gen === undefined) delete process.env.SWARM_MIGRATION_GENERATION; else process.env.SWARM_MIGRATION_GENERATION = saved.gen
    fx.cleanup()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  rmSync, symlinkSync, utimesSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { collectHealthSummary } from '../../scripts/swarm-health-summary.mjs'
import { appendDurableJournalEntry, inspectCanonicalWriteJournal, ResolverError } from '../../scripts/swarm-state-dual-resolver.mjs'
import { backupOne } from '../../scripts/swarm-backup.mjs'

const OP = '18abb305-2f62-45ec-9ec9-07d460327b91'
const NOW = Date.parse('2026-12-05T03:30:00.000Z')

function writeAt(root, rel, value) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
  return path
}

function makeDb(path) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  try {
    db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample(value) VALUES ('ok')")
  } finally {
    db.close()
  }
}

function drillFixture() {
  const base = mkdtempSync(join(tmpdir(), 'f4-phase-f-drill-'))
  const stateRoot = join(base, 'state')
  const dispatchDir = join(base, 'dispatch')
  const repoRoot = join(base, 'workspace')
  const entryRoot = join(base, 'entry')
  mkdirSync(dispatchDir, { mode: 0o700 })
  mkdirSync(repoRoot)
  mkdirSync(entryRoot)
  const reportPath = writeAt(stateRoot, 'active/overnight/overnight-report.json', JSON.stringify({
    stopReason: 'queue_idle',
    ticksExecuted: 1,
    consecutiveFailures: 0,
    ticks: [{ tick: 1, status: 'idle', reason: 'no_actionable_tasks' }]
  }) + '\n')
  const statusPath = writeAt(stateRoot, 'active/overnight/last-tick-status.txt', '[09:00 IST] idle | task=none | pool=none | ticks=1 | stop=queue_idle\n')
  const stamp = (NOW - 60_000) / 1000
  utimesSync(reportPath, stamp, stamp)
  utimesSync(statusPath, stamp, stamp)
  makeDb(join(stateRoot, 'active/queue/cases/cases.sqlite'))
  makeDb(join(stateRoot, 'queue/cases/cases.sqlite'))
  mkdirSync(join(stateRoot, 'ledger/overnight'), { recursive: true })
  appendDurableJournalEntry({
    journalRoot: stateRoot,
    journalRel: 'ledger/state-io-journal.jsonl',
    operationId: OP,
    entry: { attempt_id: 'baseline-att-0', stage: 'committed', target_rel: 'active/overnight/overnight-report.json', commit_state: 'committed' }
  })
  const env = { SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(base, 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(base, 'witness') }
  const systemctl = (unit) => {
    if (unit === 'swarm-overnight.timer') {
      return { ActiveState: 'active', UnitFileState: 'enabled', NextElapseUSecRealtime: 'Sat 2026-12-05 03:45:00 UTC' }
    }
    if (unit === 'swarm-overnight.service') {
      return {
        ActiveState: 'inactive',
        Result: 'success',
        ExecMainStatus: '0',
        ExecMainExitTimestamp: 'Sat 2026-12-05 03:29:00 UTC',
        Environment: 'DISPATCH_STATE_DIR="' + dispatchDir + '"'
      }
    }
    return { ActiveState: 'inactive' }
  }
  const git = (_repo, args) => {
    if (args[0] === 'status') return ''
    if (args[1] === 'HEAD') return 'd65c7cc'
    if (args[1] === 'origin/master' || args[1] === 'origin/main') return 'd65c7cc'
    throw new Error('unexpected_git_call')
  }
  const options = {
    env,
    now: () => NOW,
    systemctl,
    git,
    repoRoot,
    entryRoot,
    authorityResolver: () => ({
      generation: 2,
      authority: {
        generation: 2,
        operation_id: OP,
        parent_operation_id: 'bd39ee85-b47c-47d5-9a1d-08ff5dba628c',
        manifest_digest: 'f'.repeat(64)
      }
    })
  }
  return { base, stateRoot, options, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

test('Phase F Drill 1: unresolved commit_uncertain journal entry is CRITICAL and clears after manual reconciliation', () => {
  const fx = drillFixture()
  try {
    appendDurableJournalEntry({
      journalRoot: fx.stateRoot,
      journalRel: 'ledger/state-io-journal.jsonl',
      operationId: OP,
      entry: { attempt_id: 'drill-att-1', stage: 'attempted', target_rel: 'ledger/orchestrator.lock.json', commit_state: 'attempting' }
    })
    appendDurableJournalEntry({
      journalRoot: fx.stateRoot,
      journalRel: 'ledger/state-io-journal.jsonl',
      operationId: OP,
      entry: { attempt_id: 'drill-att-1', stage: 'commit_uncertain', target_rel: 'ledger/orchestrator.lock.json', commit_state: 'commit_uncertain' }
    })

    const before = collectHealthSummary(fx.options)
    assert.equal(before.classification, 'CRITICAL')
    assert.equal(before.signals.journal.state, 'critical')
    assert.equal(before.signals.journal.unresolved.length, 1)

    // Simulated operator-authorized manual reconciliation record
    appendDurableJournalEntry({
      journalRoot: fx.stateRoot,
      journalRel: 'ledger/state-io-journal.jsonl',
      operationId: OP,
      entry: { attempt_id: 'drill-att-1', stage: 'committed', target_rel: 'ledger/orchestrator.lock.json', commit_state: 'committed' }
    })

    const journal = inspectCanonicalWriteJournal({ stateRoot: fx.stateRoot, operationId: OP })
    assert.equal(journal.status, 'clean')
    const after = collectHealthSummary(fx.options)
    assert.equal(after.classification, 'HEALTHY')
  } finally {
    fx.cleanup()
  }
})

test('Phase F Drill 2: missing V2 marker under accessible root is CRITICAL while unreadable backup root is UNKNOWN', () => {
  const fx = drillFixture()
  try {
    const missingMarker = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => {
        throw new ResolverError('v2_authority_missing', 'Generation-2 marker absent')
      }
    })
    assert.equal(missingMarker.classification, 'CRITICAL')
    assert.equal(missingMarker.signals.authority.state, 'critical')

    const unreadableRoot = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => {
        const err = new Error('Permission denied')
        err.code = 'EACCES'
        throw err
      }
    })
    assert.equal(unreadableRoot.classification, 'UNKNOWN')
    assert.equal(unreadableRoot.signals.authority.state, 'unknown')
  } finally {
    fx.cleanup()
  }
})

test('Phase F Drill 3: corrupt canonical cases.sqlite is CRITICAL and recovers via WAL-safe online backup', async () => {
  const fx = drillFixture()
  try {
    const canonicalDb = join(fx.stateRoot, 'active/queue/cases/cases.sqlite')
    const backupDir = join(fx.base, 'sqlite-backups')
    const bak = await backupOne(canonicalDb, backupDir, '20261205T033000Z', 'cases')
    assert.equal(bak.ok, true)
    assert.equal(bak.integrity, 'ok')

    // Corrupt canonical database B-tree payload in isolated fixture (preserves SQLite header so PRAGMA integrity_check detects corruption)
    const rawDb = readFileSync(canonicalDb)
    const corrupted = Buffer.from(rawDb)
    corrupted.fill(0xff, Math.min(4096, corrupted.length - 16), corrupted.length)
    writeFileSync(canonicalDb, corrupted)
    const corrupt = collectHealthSummary(fx.options)
    assert.equal(corrupt.classification, 'CRITICAL')
    assert.equal(corrupt.signals.sqlite.canonical.state, 'corrupt')

    // Manual restore from verified WAL-safe online backup
    copyFileSync(bak.path, canonicalDb)
    const restored = collectHealthSummary(fx.options)
    assert.equal(restored.classification, 'HEALTHY')
    assert.equal(restored.signals.sqlite.canonical.state, 'ok')
  } finally {
    fx.cleanup()
  }
})

test('Phase F Drill 4: expired orchestrator lock with dead PID is CRITICAL, never auto-reclaimed, and clears after manual reclaim', () => {
  const fx = drillFixture()
  try {
    const lockPath = writeAt(fx.stateRoot, 'ledger/orchestrator.lock.json', JSON.stringify({
      schema: 'orchestrator-lock/v1',
      runId: 'dead-run',
      generation: 1,
      pid: 999999,
      expiresAtMs: NOW - 60_000
    }) + '\n')
    const deadKill = () => {
      const err = new Error('ESRCH')
      err.code = 'ESRCH'
      throw err
    }

    const before = collectHealthSummary({ ...fx.options, kill: deadKill })
    assert.equal(before.classification, 'CRITICAL')
    assert.equal(existsSync(lockPath), true, 'monitoring must never reclaim locks')

    // Simulated operator-authorized manual lock reclaim
    rmSync(lockPath)
    const after = collectHealthSummary({ ...fx.options, kill: deadKill })
    assert.equal(after.classification, 'HEALTHY')
  } finally {
    fx.cleanup()
  }
})

test('Phase F Drill 5: broken symlink at ledger/STOP_SWARM is PAUSED, never auto-removed, and clears after manual removal', () => {
  const fx = drillFixture()
  try {
    const stopLink = join(fx.stateRoot, 'ledger/STOP_SWARM')
    symlinkSync(join(fx.base, 'missing-target'), stopLink)

    const paused = collectHealthSummary(fx.options)
    assert.equal(paused.classification, 'PAUSED')
    assert.equal(lstatSync(stopLink).isSymbolicLink(), true, 'monitoring must never remove stop-switch symlinks')
    assert.equal(readlinkSync(stopLink), join(fx.base, 'missing-target'))

    // Simulated operator-authorized removal after provenance check
    rmSync(stopLink)
    const resumed = collectHealthSummary(fx.options)
    assert.equal(resumed.classification, 'HEALTHY')
  } finally {
    fx.cleanup()
  }
})

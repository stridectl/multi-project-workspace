import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, utimesSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import {
  classifyHealth, collectHealthSummary, inspectSqliteIntegrity
} from '../../scripts/swarm-health-summary.mjs'

const OP = '18abb305-2f62-45ec-9ec9-07d460327b91'
const NOW = Date.parse('2026-12-05T00:00:00.000Z')
const hash = (data) => createHash('sha256').update(data).digest('hex')

function writeAt(root, rel, value) {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
  return path
}
function makeDb(path) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  try { db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO sample(value) VALUES ('ok')") }
  finally { db.close() }
}
function snapshotTree(root) {
  const rows = []
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const st = lstatSync(path)
      const rel = relative(root, path)
      rows.push([rel, st.mode, st.size, st.mtimeMs, st.isSymbolicLink() ? importReadlink(path) : null])
      if (st.isDirectory()) walk(path)
      else if (st.isFile()) rows[rows.length - 1][4] = hash(readFileSync(path))
      else if (st.isSymbolicLink()) rows[rows.length - 1][4] = requireLink(path)
    }
  }
  walk(root)
  return rows.sort((a, b) => a[0].localeCompare(b[0]))
}
function requireLink(path) {
  // readlink is deliberately isolated to fixture snapshotting.
  return importReadlink(path)
}
import { readlinkSync as importReadlink } from 'node:fs'

function fixture({ ageSeconds = 60 } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'f4-phase-e1-'))
  const stateRoot = join(base, 'state')
  const dispatchDir = join(base, 'dispatch')
  const repoRoot = join(base, 'workspace')
  const entryRoot = join(base, 'entry')
  mkdirSync(dispatchDir, { mode: 0o700 })
  mkdirSync(repoRoot)
  mkdirSync(entryRoot)
  const reportPath = writeAt(stateRoot, 'active/overnight/overnight-report.json', JSON.stringify({
    stopReason: 'queue_idle', ticksExecuted: 1, consecutiveFailures: 0,
    ticks: [{ tick: 1, status: 'done' }]
  }) + '\n')
  const statusPath = writeAt(stateRoot, 'active/overnight/last-tick-status.txt', '[00:00 IST] idle | task=none | pool=none | ticks=1 | stop=queue_idle\n')
  const stamp = (NOW - ageSeconds * 1000) / 1000
  utimesSync(reportPath, stamp, stamp)
  utimesSync(statusPath, stamp, stamp)
  makeDb(join(stateRoot, 'active/queue/cases/cases.sqlite'))
  makeDb(join(stateRoot, 'queue/cases/cases.sqlite'))
  mkdirSync(join(stateRoot, 'ledger/overnight'), { recursive: true })
  const env = { SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(base, 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(base, 'witness') }
  const systemctl = (unit) => {
    if (unit === 'swarm-overnight.timer') return {
      ActiveState: 'active', UnitFileState: 'enabled', NextElapseUSecRealtime: 'Sat 2026-12-05 00:15:00 UTC'
    }
    if (unit === 'swarm-overnight.service') return {
      ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0',
      ExecMainExitTimestamp: 'Sat 2026-12-05 00:00:00 UTC',
      Environment: 'DISPATCH_STATE_DIR="' + dispatchDir + '"'
    }
    return { ActiveState: 'inactive' }
  }
  const git = (_repo, args) => {
    if (args[0] === 'status') return ''
    if (args[1] === 'HEAD') return 'abc123'
    if (args[1] === 'origin/master' || args[1] === 'origin/main') return 'abc123'
    throw new Error('unexpected_git_call')
  }
  const options = {
    env, now: () => NOW, systemctl, git, repoRoot, entryRoot,
    authorityResolver: () => ({
      generation: 2,
      authority: { generation: 2, operation_id: OP, parent_operation_id: 'bd39ee85-b47c-47d5-9a1d-08ff5dba628c', manifest_digest: 'a'.repeat(64) }
    }),
    journalInspector: () => ({ status: 'clean', attempts: 0, unresolved: [] }),
    journalReader: () => [],
    isPidAlive: () => true
  }
  return { base, stateRoot, dispatchDir, reportPath, statusPath, options, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

test('synthetic Generation-2 healthy fixture is deterministic and read-only', () => {
  const fx = fixture()
  try {
    const before = snapshotTree(fx.base)
    const first = collectHealthSummary(fx.options)
    const second = collectHealthSummary(fx.options)
    assert.equal(first.classification, 'HEALTHY')
    assert.deepEqual(first, second)
    assert.deepEqual(snapshotTree(fx.base), before)
    assert.equal(first.signals.authority.operationId, OP)
    assert.equal(first.signals.dropbox.state, 'inactive')
  } finally { fx.cleanup() }
})

test('tick freshness boundary is strict at 1800 seconds', () => {
  for (const [age, expected] of [[1799, 'HEALTHY'], [1800, 'DEGRADED'], [1801, 'DEGRADED']]) {
    const fx = fixture({ ageSeconds: age })
    try {
      const report = collectHealthSummary(fx.options)
      assert.equal(report.classification, expected, 'age=' + age)
      assert.equal(report.signals.tick.state, age < 1800 ? 'fresh' : 'stale')
    } finally { fx.cleanup() }
  }
})

test('deferred successful tick refreshes liveness and remains visible', () => {
  const fx = fixture()
  try {
    const report = JSON.parse(readFileSync(fx.reportPath, 'utf8'))
    report.ticks[0].status = 'deferred_resource_gate'
    report.stopReason = 'deferred_resource_gate'
    writeFileSync(fx.reportPath, JSON.stringify(report))
    const status = '[00:00 IST] deferred | task=none | pool=none | ticks=1\n'
    writeFileSync(fx.statusPath, status)
    const result = collectHealthSummary(fx.options)
    assert.equal(result.signals.tick.status, 'deferred')
    assert.equal(result.classification, 'HEALTHY')
  } finally { fx.cleanup() }
})

test('authority absence is CRITICAL while unreadable authority remains UNKNOWN', () => {
  const fx = fixture()
  try {
    const missing = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => { throw Object.assign(new Error('V2 evidence missing'), { code: 'v2_authority_missing' }) }
    })
    assert.equal(missing.classification, 'CRITICAL')
    const unreadable = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => { throw Object.assign(new Error('backup root inaccessible'), { code: 'EACCES' }) }
    })
    assert.equal(unreadable.classification, 'UNKNOWN')
  } finally { fx.cleanup() }
})

test('foreign journal operation and unresolved write attempts are CRITICAL', () => {
  const fx = fixture()
  try {
    const foreign = collectHealthSummary({ ...fx.options, journalReader: () => [{ operation_id: 'foreign' }] })
    assert.equal(foreign.classification, 'CRITICAL')
    const unresolved = collectHealthSummary({
      ...fx.options,
      journalInspector: () => ({ status: 'blocked', attempts: 1, unresolved: [{ attempt_id: 'a1' }] })
    })
    assert.equal(unresolved.classification, 'CRITICAL')
  } finally { fx.cleanup() }
})

test('SQLite integrity inspection is read-only and does not inspect existing WAL sidecars', () => {
  const fx = fixture()
  try {
    const dbPath = join(fx.stateRoot, 'active/queue/cases/cases.sqlite')
    const before = lstatSync(dbPath)
    assert.equal(inspectSqliteIntegrity(dbPath).state, 'ok')
    assert.equal(lstatSync(dbPath).mtimeMs, before.mtimeMs)
    writeFileSync(dbPath + '-wal', '')
    const result = inspectSqliteIntegrity(dbPath)
    assert.equal(result.state, 'unknown')
    assert.equal(result.error, 'sqlite_sidecar_readonly_invariance_unproven')
    assert.equal(existsSync(dbPath + '-shm'), false)
  } finally { fx.cleanup() }
})

test('expired lease with dead PID is CRITICAL; no reclamation occurs', () => {
  const fx = fixture()
  try {
    const lockPath = writeAt(fx.stateRoot, 'ledger/orchestrator.lock.json', JSON.stringify({
      schema: 'orchestrator-lock/v1', runId: 'synthetic-run', pid: 991991, expiresAtMs: NOW - 1
    }))
    const before = readFileSync(lockPath)
    const report = collectHealthSummary({ ...fx.options, isPidAlive: () => false })
    assert.equal(report.classification, 'CRITICAL')
    assert.deepEqual(readFileSync(lockPath), before)
  } finally { fx.cleanup() }
})

test('broken stop-switch symlink is PAUSED and dispatch symlink is CRITICAL', () => {
  const fx = fixture()
  try {
    symlinkSync('missing-target', join(fx.stateRoot, 'active/overnight/STOP_SWARM'))
    const paused = collectHealthSummary(fx.options)
    assert.equal(paused.classification, 'PAUSED')
    rmSync(join(fx.stateRoot, 'active/overnight/STOP_SWARM'))
    const moved = fx.dispatchDir + '-real'
    rmSync(fx.dispatchDir, { recursive: true })
    mkdirSync(moved, { mode: 0o700 })
    symlinkSync(moved, fx.dispatchDir)
    const critical = collectHealthSummary(fx.options)
    assert.equal(critical.classification, 'CRITICAL')
  } finally { fx.cleanup() }
})

test('classification precedence is CRITICAL > UNKNOWN > PAUSED > DEGRADED > HEALTHY', () => {
  const base = {
    scheduler: { state: 'healthy', timerState: 'active', timerEnabled: true, serviceState: 'inactive', serviceExitStatus: 0 },
    tick: { state: 'fresh', status: 'idle', consecutiveFailures: 0 },
    authority: { state: 'valid' }, journal: { state: 'clean' },
    sqlite: { canonical: { state: 'ok' }, legacy: { state: 'ok' } },
    guards: [], locks: [], dispatchStateDir: { state: 'ok' }, repositories: [{ state: 'clean' }, { state: 'clean' }]
  }
  assert.equal(classifyHealth(base), 'HEALTHY')
  assert.equal(classifyHealth({ ...base, repositories: [{ state: 'degraded' }] }), 'DEGRADED')
  assert.equal(classifyHealth({ ...base, guards: [{ state: 'active' }] }), 'PAUSED')
  assert.equal(classifyHealth({ ...base, guards: [{ state: 'active' }], journal: { state: 'unknown' } }), 'UNKNOWN')
  assert.equal(classifyHealth({ ...base, guards: [{ state: 'active' }], journal: { state: 'unknown' }, authority: { state: 'critical' } }), 'CRITICAL')
})

test('missing and malformed tick evidence never passes', () => {
  const fx = fixture()
  try {
    rmSync(fx.statusPath)
    assert.equal(collectHealthSummary(fx.options).classification, 'UNKNOWN')
    writeAt(fx.stateRoot, 'active/overnight/last-tick-status.txt', '   \n')
    assert.equal(collectHealthSummary(fx.options).classification, 'UNKNOWN')
  } finally { fx.cleanup() }
})


test('WAL with existing SHM is inspected read-only without sidecar changes', () => {
  const fx = fixture()
  let writer
  try {
    const dbPath = join(fx.base, 'wal-fixture.sqlite')
    writer = new Database(dbPath)
    writer.pragma('journal_mode = WAL')
    writer.exec("CREATE TABLE wal_sample (value TEXT); INSERT INTO wal_sample VALUES ('committed-in-wal')")
    const paths = [dbPath, dbPath + '-wal', dbPath + '-shm']
    assert.ok(paths.every((path) => existsSync(path)))
    const before = paths.map((path) => {
      const st = lstatSync(path)
      return [st.size, st.mtimeMs, hash(readFileSync(path))]
    })
    const result = inspectSqliteIntegrity(dbPath)
    const after = paths.map((path) => {
      const st = lstatSync(path)
      return [st.size, st.mtimeMs, hash(readFileSync(path))]
    })
    assert.equal(result.state, 'unknown')
    assert.equal(result.error, 'sqlite_sidecar_readonly_invariance_unproven')
    assert.deepEqual(after, before)
  } finally {
    if (writer) writer.close()
    fx.cleanup()
  }
})

test('dirty local repository and missing dispatch directory are DEGRADED', () => {
  const fx = fixture()
  try {
    const dirtyGit = (repo, args) => {
      if (args[0] === 'status') return repo.endsWith('/workspace') ? ' M README.md' : ''
      if (args[1] === 'HEAD') return 'abc123'
      if (args[1] === 'origin/master' || args[1] === 'origin/main') return 'abc123'
      throw new Error('unexpected_git_call')
    }
    const dirty = collectHealthSummary({ ...fx.options, git: dirtyGit })
    assert.equal(dirty.classification, 'DEGRADED')
    const missingDispatch = collectHealthSummary({
      ...fx.options,
      systemctl: (unit) => unit === 'swarm-overnight.timer'
        ? { ActiveState: 'active', UnitFileState: 'enabled' }
        : unit === 'swarm-overnight.service'
          ? { ActiveState: 'inactive', Result: 'success', ExecMainStatus: '0', Environment: 'DISPATCH_STATE_DIR="' + join(fx.base, 'missing-dispatch') + '"' }
          : { ActiveState: 'inactive' }
    })
    assert.equal(missingDispatch.classification, 'DEGRADED')
  } finally { fx.cleanup() }
})


test('malformed overnight report schema is UNKNOWN and freshness is recorded per signal', () => {
  const fx = fixture()
  try {
    const report = collectHealthSummary(fx.options)
    assert.equal(report.freshness.tick, 'fresh')
    assert.equal(report.freshness.scheduler, 'point_in_time')
    writeFileSync(fx.reportPath, JSON.stringify({ stopReason: 'queue_idle' }))
    const malformed = collectHealthSummary(fx.options)
    assert.equal(malformed.classification, 'UNKNOWN')
    assert.equal(malformed.signals.tick.state, 'unknown')
  } finally { fx.cleanup() }
})


test('unexpired lease with dead PID is UNKNOWN, never reclaimed', () => {
  const fx = fixture()
  try {
    const lockPath = writeAt(fx.stateRoot, 'ledger/orchestrator.lock.json', JSON.stringify({
      schema: 'orchestrator-lock/v1', runId: 'synthetic-run', pid: 991992, expiresAtMs: NOW + 60000
    }))
    const before = readFileSync(lockPath)
    const report = collectHealthSummary({ ...fx.options, isPidAlive: () => false })
    assert.equal(report.classification, 'UNKNOWN')
    assert.deepEqual(readFileSync(lockPath), before)
  } finally { fx.cleanup() }
})


test('missing authority root and confirmed parent-chain tampering are CRITICAL', () => {
  const fx = fixture()
  try {
    const inaccessible = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => { throw Object.assign(new Error('authority root not mounted'), { code: 'ENOENT' }) }
    })
    assert.equal(inaccessible.classification, 'CRITICAL')
    const tampered = collectHealthSummary({
      ...fx.options,
      authorityResolver: () => { throw Object.assign(new Error('V1 witness mismatch'), { code: 'cutover_witness_mismatch' }) }
    })
    assert.equal(tampered.classification, 'CRITICAL')
  } finally { fx.cleanup() }
})

test('symlinked canonical cron log is CRITICAL', () => {
  const fx = fixture()
  try {
    symlinkSync('elsewhere.log', join(fx.stateRoot, 'active/overnight/cron.log'))
    const report = collectHealthSummary(fx.options)
    assert.equal(report.classification, 'CRITICAL')
    assert.equal(report.signals.canonicalPathSafety.state, 'critical')
  } finally { fx.cleanup() }
})

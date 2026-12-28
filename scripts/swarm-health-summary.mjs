#!/usr/bin/env node
/**
 * F4 Phase E1 — read-only canonical swarm health summary.
 * Manual use: node scripts/swarm-health-summary.mjs [--json] [--now=<ISO-8601>]
 * No remediation, service control, network access, or state writes are performed.
 */
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { userInfo } from 'node:os'
import Database from 'better-sqlite3'
import { inspectCanonicalWriteJournal, readDurableJournal, resolveVerifiedCanonicalContext } from './swarm-state-dual-resolver.mjs'
import { resolveStateRoot, statePaths } from './swarm-state-paths.mjs'
import { resolveDispatchStateDir } from '../apps/api/src/toolchain/dispatch/lease-store.js'

export const HEALTH_PRECEDENCE = Object.freeze(['CRITICAL', 'UNKNOWN', 'PAUSED', 'DEGRADED', 'HEALTHY'])
const CRITICAL_AUTH_CODES = new Set([
  'v2_authority_missing', 'invalid_cutover_marker_v2', 'invalid_cutover_witness_v2',
  'cutover_v2_mismatch', 'v2_parent_authority_mismatch', 'v2_manifest_missing',
  'v2_manifest_digest_mismatch', 'v2_receipt_missing', 'v2_receipt_digest_mismatch',
  'invalid_v2_manifest', 'invalid_c1_receipt', 'manifest_authority_mismatch',
  'v1_parent_authority_required', 'v1_manifest_missing', 'cutover_marker_deleted_after_commit',
  'cutover_witness_mismatch', 'invalid_cutover_marker', 'invalid_cutover_witness'
])
const errorCode = (error) => String(error?.code || error?.cause?.code || 'unknown_error')

export function classifyError(error, missingIsCritical = false) {
  const code = errorCode(error)
  if (CRITICAL_AUTH_CODES.has(code) || ['symlink_rejected', 'ELOOP'].includes(code) || code.startsWith('v2_manifest_') || code.startsWith('invalid_v2_manifest_') || code.startsWith('cutover_') || code.startsWith('invalid_cutover_')) return 'CRITICAL'
  if (missingIsCritical && (code === 'ENOENT' || code.endsWith('_missing'))) return 'CRITICAL'
  if (['EACCES', 'EPERM', 'EIO', 'ENODEV', 'ENOTCONN'].includes(code)) return 'UNKNOWN'
  return 'UNKNOWN'
}
function parseProperties(text) {
  const result = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const at = line.indexOf('=')
    if (at > 0) result[line.slice(0, at)] = line.slice(at + 1)
  }
  return result
}
function systemctlShow(unit, properties, exec = execFileSync) {
  return parseProperties(exec('systemctl', ['--user', 'show', unit, '--no-pager', '--property=' + properties.join(',')], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000
  }))
}
function gitRead(repo, args, exec = execFileSync) {
  return exec('git', ['--no-optional-locks', ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  }).trim()
}
function lstatOptional(path) {
  try { return { exists: true, stat: lstatSync(path) } } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, stat: null }
    throw error
  }
}
function readJson(path) {
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('invalid_json_shape'), { code: 'invalid_json_shape' })
  return value
}
function parseStatusLine(text) {
  const value = String(text || '').trim()
  const lower = value.toLowerCase()
  if (!value) throw Object.assign(new Error('empty_tick_status'), { code: 'malformed_tick_status' })
  let status = 'done'
  if (/\bfailed\b|\bfail\b/.test(lower)) status = 'failed'
  else if (/deferred/.test(lower)) status = 'deferred'
  else if (/queue_idle|\bidle\b/.test(lower)) status = 'idle'
  return { raw: value, status }
}
function pidIsAlive(pid, kill = process.kill) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return false
  try { kill(value, 0); return true } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}
export function readLock(path, nowMs, isPidAlive) {
  const item = lstatOptional(path)
  if (!item.exists) return { state: 'absent', path }
  if (item.stat.isSymbolicLink()) return { state: 'critical', path, error: 'canonical_lock_symlink' }
  if (!item.stat.isFile()) return { state: 'unknown', path, error: 'lock_not_regular_file' }
  let lock
  try { lock = readJson(path) } catch (error) { return { state: 'unknown', path, error: errorCode(error) } }
  const expiry = Number.isFinite(lock.expiresAtMs) ? lock.expiresAtMs : Date.parse(lock.expiresAt)
  const pid = Number(lock.pid)
  if (lock.schema !== 'orchestrator-lock/v1' || typeof lock.runId !== 'string' || !lock.runId || !Number.isFinite(expiry) || !Number.isInteger(pid) || pid <= 0) {
    return { state: 'unknown', path, error: 'lock_schema_invalid' }
  }
  let alive
  try { alive = isPidAlive(pid) } catch (error) { return { state: 'unknown', path, error: errorCode(error) } }
  if (expiry <= nowMs && !alive) return { state: 'stale', path, pid, expiresAtMs: expiry }
  if (!alive) return { state: 'unknown', path, pid, expiresAtMs: expiry, error: 'lease_unexpired_pid_dead' }
  return { state: 'active', path, pid, expiresAtMs: expiry, pidAlive: true }
}
export function inspectSqliteIntegrity(path) {
  const main = lstatOptional(path)
  if (main.exists && main.stat.isSymbolicLink()) return { state: 'critical', path, error: 'canonical_sqlite_symlink' }
  const wal = lstatOptional(path + '-wal')
  const shm = lstatOptional(path + '-shm')
  if ((wal.exists && wal.stat.isSymbolicLink()) || (shm.exists && shm.stat.isSymbolicLink())) return { state: 'critical', path, error: 'sqlite_sidecar_symlink' }
  // better-sqlite3/SQLite may update shared-memory metadata even for a read-only connection.
  // Without a proven sidecar-invariant reader, fail closed rather than touch any existing sidecar set.
  if (wal.exists || shm.exists) return { state: 'unknown', path, wal: wal.exists, shm: shm.exists, error: 'sqlite_sidecar_readonly_invariance_unproven' }
  let db
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 })
    const rows = db.pragma('integrity_check')
    const ok = rows.length === 1 && Object.values(rows[0])[0] === 'ok'
    return { state: ok ? 'ok' : 'corrupt', path, wal: wal.exists, shm: shm.exists, result: rows }
  } catch (error) {
    const code = errorCode(error)
    const state = code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB' ? 'corrupt' : classifyError(error).toLowerCase()
    return { state, path, wal: wal.exists, shm: shm.exists, error: code }
  } finally { if (db) db.close() }
}
function inspectDispatchStateDir(path, uid = process.getuid?.() ?? userInfo().uid) {
  if (!path) return { state: 'degraded', path: null, error: 'DISPATCH_STATE_DIR_not_configured' }
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return { state: 'critical', path, error: 'dispatch_state_dir_symlink' }
    if (!st.isDirectory()) return { state: 'degraded', path, error: 'dispatch_state_dir_not_directory' }
    const mode = st.mode & 0o7777
    if (st.uid !== uid || mode !== 0o700) return { state: 'degraded', path, uid: st.uid, mode: mode.toString(8), expectedUid: uid, expectedMode: '700' }
    return { state: 'ok', path, uid: st.uid, mode: '700' }
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'degraded' : 'unknown', path, error: errorCode(error) }
  }
}
function inspectRepository(repo, branch, git = gitRead) {
  try {
    const status = git(repo, ['status', '--porcelain'])
    const head = git(repo, ['rev-parse', 'HEAD'])
    const upstream = git(repo, ['rev-parse', 'origin/' + branch])
    return { state: status || head !== upstream ? 'degraded' : 'clean', path: repo, branch, dirty: Boolean(status), head, upstream }
  } catch (error) { return { state: 'unknown', path: repo, branch, error: errorCode(error) } }
}
function parseUnitEnvironment(value) {
  const env = {}
  const pattern = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:\\.|[^"])*)"|([^\s]*))/g
  let match
  while ((match = pattern.exec(String(value || '')))) env[match[1]] = (match[2] ?? match[3] ?? '').replace(/\\(["\\])/g, '$1')
  return env
}
export function collectTick(paths, nowMs) {
  const reportPath = join(paths.overnightDir, 'overnight-report.json')
  const statusPath = join(paths.overnightDir, 'last-tick-status.txt')
  try {
    const reportLstat = lstatOptional(reportPath)
    const statusLstat = lstatOptional(statusPath)
    if ((reportLstat.exists && reportLstat.stat.isSymbolicLink()) || (statusLstat.exists && statusLstat.stat.isSymbolicLink())) {
      return { state: 'critical', error: 'canonical_tick_telemetry_symlink' }
    }
    if (!reportLstat.exists || !statusLstat.exists || !reportLstat.stat.isFile() || !statusLstat.stat.isFile()) {
      return { state: 'unknown', error: 'tick_telemetry_not_regular_file' }
    }
    const reportStat = statSync(reportPath)
    const statusStat = statSync(statusPath)
    const report = readJson(reportPath)
    if (typeof report.stopReason !== 'string' || !Number.isInteger(report.ticksExecuted) || report.ticksExecuted < 0 || !Number.isInteger(report.consecutiveFailures) || report.consecutiveFailures < 0 || !Array.isArray(report.ticks)) {
      throw Object.assign(new Error('overnight_report_schema_invalid'), { code: 'malformed_tick_report' })
    }
    const lastTickRecord = report.ticks.length ? report.ticks[report.ticks.length - 1] : null
    if (lastTickRecord !== null && (!lastTickRecord || typeof lastTickRecord !== 'object' || typeof lastTickRecord.status !== 'string')) {
      throw Object.assign(new Error('overnight_tick_record_invalid'), { code: 'malformed_tick_record' })
    }
    const status = parseStatusLine(readFileSync(statusPath, 'utf8'))
    const mtimeMs = Math.max(reportStat.mtimeMs, statusStat.mtimeMs)
    const ageSeconds = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000))
    const lastTick = lastTickRecord
    let tickStatus = status.status
    if (lastTick?.status === 'failed' || Number(report.consecutiveFailures) > 0) tickStatus = 'failed'
    else if (String(lastTick?.status || '').startsWith('deferred')) tickStatus = 'deferred'
    else if (report.stopReason === 'queue_idle' || status.status === 'idle') tickStatus = 'idle'
    return {
      state: ageSeconds < 1800 ? 'fresh' : 'stale', timestamp: new Date(mtimeMs).toISOString(), ageSeconds,
      status: tickStatus, stopReason: report.stopReason ?? null,
      ticksExecuted: Number(report.ticksExecuted ?? 0), consecutiveFailures: Number(report.consecutiveFailures ?? 0)
    }
  } catch (error) {
    const code = error instanceof SyntaxError ? 'malformed_tick_report' : errorCode(error)
    return { state: classifyError(error).toLowerCase(), error: code }
  }
}
function collectAuthority(stateRoot, env, resolver = resolveVerifiedCanonicalContext) {
  try {
    const context = resolver({ stateRoot, env })
    if (context.generation !== 2 || context.authority?.generation !== 2) return { state: 'critical', error: 'generation_2_required' }
    return {
      state: 'valid', generation: context.generation, operationId: context.authority.operation_id,
      parentOperationId: context.authority.parent_operation_id, manifestDigest: context.authority.manifest_digest
    }
  } catch (error) {
    return { state: classifyError(error, true).toLowerCase(), error: errorCode(error), message: error.message }
  }
}
function collectJournal(stateRoot, operationId, inspector = inspectCanonicalWriteJournal, reader = readDurableJournal) {
  try {
    const journalPath = join(stateRoot, 'ledger/state-io-journal.jsonl')
    const journalStat = lstatOptional(journalPath)
    if (journalStat.exists && journalStat.stat.isSymbolicLink()) return { state: 'critical', error: 'canonical_journal_symlink' }
    if (journalStat.exists && !journalStat.stat.isFile()) return { state: 'unknown', error: 'journal_not_regular_file' }
    const entries = reader({ journalRoot: stateRoot, journalRel: 'ledger/state-io-journal.jsonl', requireExists: true })
    if (!Array.isArray(entries)) return { state: 'unknown', error: 'journal_reader_invalid_shape' }
    const foreign = entries.filter((entry) => entry.operation_id !== operationId)
    const current = inspector({ stateRoot, operationId })
    const unresolved = Array.isArray(current.unresolved) ? current.unresolved : []
    return {
      state: current.status === 'blocked' || unresolved.length || foreign.length ? 'critical' : 'clean',
      attempts: current.attempts, unresolved, foreignOperationCount: foreign.length
    }
  } catch (error) { return { state: classifyError(error).toLowerCase(), error: errorCode(error), message: error.message } }
}
function collectSqlite(paths, integrity = inspectSqliteIntegrity) {
  return {
    canonical: integrity(join(paths.casesDir, 'cases.sqlite')),
    legacy: integrity(join(paths.root, 'queue', 'cases', 'cases.sqlite'))
  }
}
function inspectCanonicalPathSafety(stateRoot) {
  const relatives = [
    '.', 'active', 'active/overnight', 'active/queue', 'active/queue/cases', 'ledger', 'ledger/overnight',
    'queue', 'queue/cases', 'active/overnight/cron.log', 'active/overnight/overnight-report.json',
    'active/overnight/last-tick-status.txt', 'ledger/state-io-journal.jsonl',
    'active/queue/cases/cases.sqlite', 'queue/cases/cases.sqlite'
  ]
  const findings = []
  for (const rel of relatives) {
    try {
      const item = lstatOptional(join(stateRoot, rel))
      if (item.exists && item.stat.isSymbolicLink()) findings.push({ path: rel, state: 'symlink' })
    } catch (error) { findings.push({ path: rel, state: 'unknown', error: errorCode(error) }) }
  }
  return { state: findings.some((x) => x.state === 'symlink') ? 'critical' : findings.length ? 'unknown' : 'safe', findings }
}
export function classifyHealth(signals) {
  const states = []
  const add = (state) => { if (state) states.push(String(state).toUpperCase()) }
  const scheduler = signals.scheduler || {}
  if (scheduler.state === 'unknown' || scheduler.timerState === 'unknown' || scheduler.serviceState === 'unknown' || (scheduler.timerEnabled !== true && scheduler.timerState !== 'disabled')) add('UNKNOWN')
  if ((scheduler.serviceExitStatus !== null && scheduler.serviceExitStatus !== undefined && Number(scheduler.serviceExitStatus) !== 0) || (scheduler.serviceResult && !['success', ''].includes(String(scheduler.serviceResult).toLowerCase()))) add('CRITICAL')
  if (Number(signals.tick?.consecutiveFailures || 0) > 0 || signals.tick?.status === 'failed' || signals.tick?.state === 'critical') add('CRITICAL')
  if (signals.authority?.state === 'critical') add('CRITICAL')
  if (signals.authority?.state === 'unknown') add('UNKNOWN')
  if (signals.journal?.state === 'critical') add('CRITICAL')
  if (signals.journal?.state === 'unknown') add('UNKNOWN')
  if (['corrupt', 'critical'].includes(signals.sqlite?.canonical?.state) || ['corrupt', 'critical'].includes(signals.sqlite?.legacy?.state)) add('CRITICAL')
  if (signals.sqlite?.canonical?.state !== 'ok' || signals.sqlite?.legacy?.state !== 'ok') add('UNKNOWN')
  if (signals.locks?.some((lock) => ['stale', 'critical'].includes(lock.state))) add('CRITICAL')
  if (signals.locks?.some((lock) => lock.state === 'unknown')) add('UNKNOWN')
  if (signals.canonicalPathSafety?.state === 'critical') add('CRITICAL')
  if (signals.canonicalPathSafety?.state === 'unknown') add('UNKNOWN')
  if (signals.dispatchStateDir?.state === 'critical') add('CRITICAL')
  if (signals.dispatchStateDir?.state === 'unknown') add('UNKNOWN')
  if (signals.dispatchStateDir?.state === 'degraded') add('DEGRADED')
  if (signals.repositories?.some((repo) => repo.state === 'unknown')) add('UNKNOWN')
  if (signals.repositories?.some((repo) => repo.state === 'degraded')) add('DEGRADED')
  if (signals.tick?.state === 'unknown') add('UNKNOWN')
  if (signals.tick?.state === 'stale' && scheduler.timerState === 'active') add('DEGRADED')
  if (signals.guards?.some((guard) => guard.state === 'unknown')) add('UNKNOWN')
  if (signals.guards?.some((guard) => ['active', 'broken_symlink'].includes(guard.state))) add('PAUSED')
  if (scheduler.timerState === 'inactive' || scheduler.timerState === 'disabled') add('PAUSED')
  return HEALTH_PRECEDENCE.find((severity) => states.includes(severity)) || 'HEALTHY'
}
export function collectHealthSummary({
  env = process.env, now = () => Date.now(), systemctl = systemctlShow, git = gitRead,
  isPidAlive = (pid) => pidIsAlive(pid), authorityResolver = resolveVerifiedCanonicalContext,
  journalInspector = inspectCanonicalWriteJournal, journalReader = readDurableJournal,
  sqliteInspector = inspectSqliteIntegrity,
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'), entryRoot = resolve(repoRoot, '..', 'entry')
} = {}) {
  const nowMs = Number(now())
  if (!Number.isFinite(nowMs)) throw new TypeError('now provider must return a finite epoch-millisecond value')
  const observedAt = new Date(nowMs).toISOString()
  let timerProps = {}; let serviceProps = {}; let unitEnv = {}
  try {
    timerProps = systemctl('swarm-overnight.timer', ['ActiveState', 'UnitFileState', 'NextElapseUSecRealtime'])
    serviceProps = systemctl('swarm-overnight.service', ['ActiveState', 'Result', 'ExecMainStatus', 'ExecMainExitTimestamp', 'Environment'])
    unitEnv = parseUnitEnvironment(serviceProps.Environment)
  } catch (error) {
    timerProps = { __error: errorCode(error) }; serviceProps = { __error: errorCode(error) }
  }
  const timerState = timerProps.ActiveState === 'active' ? 'active' : timerProps.ActiveState === 'inactive' ? 'inactive' : 'unknown'
  // Masked units are never enabled; treat them like 'disabled' so an
  // intentionally masked timer yields PAUSED (per spec), not UNKNOWN.
  const timerEnabled = ['enabled', 'enabled-runtime', 'linked', 'linked-runtime', 'static'].includes(timerProps.UnitFileState)
  const unitDisabled = ['disabled', 'masked'].includes(timerProps.UnitFileState)
  const serviceExitStatus = serviceProps.ExecMainStatus === undefined || serviceProps.ExecMainStatus === '' ? null : Number(serviceProps.ExecMainStatus)
  const scheduler = {
    state: timerProps.__error || serviceProps.__error ? 'unknown' : 'healthy',
    timerState: unitDisabled ? 'disabled' : timerState,
    timerEnabled, nextTrigger: timerProps.NextElapseUSecRealtime || null,
    serviceState: serviceProps.ActiveState || 'unknown', serviceResult: serviceProps.Result || null,
    serviceExitStatus, serviceExitTimestamp: serviceProps.ExecMainExitTimestamp || null
  }
  const effectiveEnv = { ...unitEnv, ...env }
  const stateRoot = resolveStateRoot(effectiveEnv)
  const paths = statePaths({ ...effectiveEnv, SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'canonical' })
  const authority = collectAuthority(stateRoot, effectiveEnv, authorityResolver)
  const journal = authority.operationId
    ? collectJournal(stateRoot, authority.operationId, journalInspector, journalReader)
    : { state: 'unknown', error: 'authority_operation_id_unavailable' }
  const tick = collectTick(paths, nowMs)
  const sqlite = collectSqlite(paths, sqliteInspector)
  const guards = ['active/overnight/STOP_SWARM', 'ledger/STOP_SWARM'].map((rel) => {
    const full = join(stateRoot, rel)
    try {
      const st = lstatOptional(full)
      if (!st.exists) return { state: 'absent', path: full }
      return { state: st.stat.isSymbolicLink() ? 'broken_symlink' : 'active', path: full }
    } catch (error) { return { state: 'unknown', path: full, error: errorCode(error) } }
  })
  const locks = [
    readLock(join(stateRoot, 'ledger/orchestrator.lock.json'), nowMs, isPidAlive),
    readLock(join(stateRoot, 'ledger/overnight/quota-ledger.lock.json'), nowMs, isPidAlive)
  ]
  const canonicalPathSafety = inspectCanonicalPathSafety(stateRoot)
  const dispatchStateDir = inspectDispatchStateDir(effectiveEnv.DISPATCH_STATE_DIR || resolveDispatchStateDir({ env: effectiveEnv }))
  const repositories = [
    inspectRepository(repoRoot, 'master', git), inspectRepository(entryRoot, 'main', git)
  ]
  let dropbox
  try { dropbox = { state: systemctl('dropbox.service', ['ActiveState']).ActiveState || 'unknown' } }
  catch (error) { dropbox = { state: 'unknown', error: errorCode(error) } }
  const signals = { scheduler, tick, authority, journal, sqlite, guards, locks, canonicalPathSafety, dispatchStateDir, repositories, dropbox }
  const freshness = Object.fromEntries(Object.keys(signals).map((key) => [key, key === 'tick' ? tick.state : 'point_in_time']))
  return {
    schema: 'f4.swarm-health-summary/v1', observed_at: observedAt, now_ms: nowMs, freshness,
    classification: classifyHealth(signals), signals
  }
}
export function formatHealthSummary(report) {
  const s = report.signals
  return [
    'swarm-health-summary: ' + report.classification,
    'observed_at: ' + report.observed_at,
    'scheduler: timer=' + s.scheduler.timerState + ' enabled=' + s.scheduler.timerEnabled + ' service=' + s.scheduler.serviceState + ' result=' + (s.scheduler.serviceResult ?? 'unknown') + ' next=' + (s.scheduler.nextTrigger ?? 'unknown'),
    'tick: ' + (s.tick.status ?? 'unknown') + ' age=' + (s.tick.ageSeconds ?? 'unknown') + 's freshness=' + s.tick.state + ' stop=' + (s.tick.stopReason ?? 'unknown') + ' failures=' + (s.tick.consecutiveFailures ?? 'unknown'),
    'authority: ' + s.authority.state + ' generation=' + (s.authority.generation ?? 'unknown') + ' operation=' + (s.authority.operationId ?? 'unknown'),
    'journal: ' + s.journal.state + ' attempts=' + (s.journal.attempts ?? 'unknown') + ' unresolved=' + (s.journal.unresolved?.length ?? 'unknown') + ' foreign=' + (s.journal.foreignOperationCount ?? 'unknown'),
    'sqlite: canonical=' + s.sqlite.canonical.state + ' legacy=' + s.sqlite.legacy.state,
    'guards: ' + s.guards.map((g) => g.state).join(', ') + ' locks: ' + s.locks.map((l) => l.state).join(', '),
    'canonical-path-safety: ' + s.canonicalPathSafety.state,
    'dispatch-state-dir: ' + s.dispatchStateDir.state + ' repositories: ' + s.repositories.map((r) => r.state).join(', ') + ' dropbox=' + s.dropbox.state
  ].join('\n')
}
export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('Usage: npm run swarm:health-summary -- [--json] [--now=<ISO-8601>]\n')
    return 0
  }
  const json = argv.includes('--json')
  const nowArg = argv.find((arg) => arg.startsWith('--now='))
  const now = nowArg ? () => Date.parse(nowArg.slice('--now='.length)) : () => Date.now()
  if (nowArg && !Number.isFinite(now())) {
    process.stderr.write('Invalid --now value; expected an ISO-8601 timestamp\n')
    return 2
  }
  if (argv.some((arg) => arg !== '--json' && !arg.startsWith('--now='))) {
    process.stderr.write('Usage: swarm-health-summary [--json] [--now=<ISO-8601>]\n')
    return 2
  }
  const report = collectHealthSummary({ now })
  process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : formatHealthSummary(report) + '\n')
  return 0
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) {
    process.stderr.write('swarm-health-summary: UNKNOWN: ' + error.message + '\n')
    process.exitCode = 1
  }
}

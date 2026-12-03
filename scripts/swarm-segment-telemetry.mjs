#!/usr/bin/env node
/**
 * Read-only telemetry adapter for SWARM-SEGMENT-002.
 * Converts relay window reports plus post-report leased pool-call rows into
 * the event contract consumed by swarm-segment-scheduler.mjs.
 * Never probes providers or mutates scheduler/queue/quota state.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { statePaths } from './swarm-state-paths.mjs'

const REPORT_NAME = /^relay-(?:pipeline|discover|fix)-.*-r\d+-w\d+-.+\.json$/
const SUCCESS = /^(?:ok(?:_.*)?|success|completed|exit_0)$/i
const asTime = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const n = Date.parse(value ?? '')
  return Number.isFinite(n) ? n : null
}
const finiteNonnegative = (value) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null

function failureFromAttempts(attempts = []) {
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const value = attempts[i]?.failureClass ?? attempts[i]?.failure_class
    if (value) return String(value)
  }
  return null
}

function readRelayReports(reportsDir, quality) {
  const events = []
  if (!reportsDir || !existsSync(reportsDir)) return events
  for (const name of readdirSync(reportsDir).filter((file) => REPORT_NAME.test(file) && !file.endsWith('-findings.json') && !file.endsWith('-summary.json'))) {
    const path = join(reportsDir, name)
    let row
    try { row = JSON.parse(readFileSync(path, 'utf8')) } catch {
      quality.malformedReports += 1
      continue
    }
    const pool = String(row.pool ?? row.quotaPool ?? '').trim()
    const atMs = asTime(row.finishedAt ?? row.startedAt ?? row.atMs)
    const status = String(row.status ?? '').trim()
    if (!pool || atMs === null || !status) {
      quality.incompleteReports += 1
      continue
    }
    const attempts = Array.isArray(row.attemptedModels) ? row.attemptedModels : []
    events.push({
      pool, status: SUCCESS.test(status) ? 'ok' : status,
      atMs, elapsedMs: finiteNonnegative(row.elapsedMs),
      failureClass: SUCCESS.test(status) ? null : (failureFromAttempts(attempts) ?? row.failureClass ?? null),
      retryCount: Math.max(0, attempts.length - 1),
      source: 'relay-window-report', eventId: name
    })
    quality.relayReportsAccepted += 1
  }
  return events
}

function readLeasedLedgerRows(ledgerPath, reportEvents, quality) {
  if (!ledgerPath || !existsSync(ledgerPath)) return []
  const newestReportByPool = new Map()
  for (const event of reportEvents) {
    newestReportByPool.set(event.pool, Math.max(newestReportByPool.get(event.pool) ?? 0, event.atMs))
  }
  const events = []
  const lines = readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean)
  for (const line of lines) {
    let row
    try { row = JSON.parse(line) } catch {
      quality.malformedLedgerRows += 1
      continue
    }
    // The quota ledger is also used by one-shot probes/diagnostics. Only leased
    // orchestration calls are admissible performance evidence.
    if (!row.leaseRunId || row.unleasedOperator === true) {
      quality.unleasedOrOperatorRowsExcluded += 1
      continue
    }
    const pool = String(row.quotaPool ?? '').trim()
    const atMs = asTime(row.atMs ?? row.at)
    const rawStatus = String(row.status ?? '').trim()
    if (!pool || atMs === null || !rawStatus) {
      quality.incompleteLedgerRows += 1
      continue
    }
    // Reports already represent these historical windows with richer duration
    // data. Use ledger rows only after the latest report for that pool.
    if (atMs <= (newestReportByPool.get(pool) ?? 0)) continue
    const attempts = Array.isArray(row.attemptedModels) ? row.attemptedModels : []
    events.push({
      pool, status: SUCCESS.test(rawStatus) ? 'ok' : rawStatus,
      atMs, ...(finiteNonnegative(row.elapsedMs) !== null ? { elapsedMs: finiteNonnegative(row.elapsedMs) } : {}),
      failureClass: SUCCESS.test(rawStatus) ? null : failureFromAttempts(attempts),
      retryCount: 0, source: 'leased-pool-call-ledger',
      eventId: `${pool}:${atMs}:${row.taskId ?? 'task'}`
    })
    quality.leasedLedgerRowsAccepted += 1
  }
  return events
}

/** Build scheduler input and explicit quality metadata from existing local state. */
export function buildSegmentTelemetry({
  reportsDir, poolCallsPath, registryPath, nowMs = Date.now()
} = {}) {
  const quality = {
    relayReportsAccepted: 0, malformedReports: 0, incompleteReports: 0,
    leasedLedgerRowsAccepted: 0, malformedLedgerRows: 0,
    incompleteLedgerRows: 0, unleasedOrOperatorRowsExcluded: 0
  }
  const reportEvents = readRelayReports(reportsDir, quality)
  const ledgerEvents = readLeasedLedgerRows(poolCallsPath, reportEvents, quality)
  const events = [...reportEvents, ...ledgerEvents].sort((a, b) => a.atMs - b.atMs)
  let registry = null
  try { if (registryPath && existsSync(registryPath)) registry = JSON.parse(readFileSync(registryPath, 'utf8')) } catch { quality.registryReadError = true }
  const sessions = Array.isArray(registry?.sessions) ? registry.sessions : []
  const poolNames = [...new Set(sessions.map((session) => String(session?.quotaPool ?? '').trim()).filter(Boolean))].sort()
  const pools = poolNames.map((pool) => ({ pool, admitted: true, available: true, shadowOnly: true }))
  const windows = { fiveHour: 5 * 60 * 60 * 1000, daily: 24 * 60 * 60 * 1000, weekly: 7 * 24 * 60 * 60 * 1000, monthly: 30 * 24 * 60 * 60 * 1000 }
  const coverage = Object.fromEntries(Object.entries(windows).map(([name, duration]) => [
    name, { events: events.filter((event) => event.atMs >= nowMs - duration && event.atMs <= nowMs).length }
  ]))
  const newest = events.length ? events.at(-1).atMs : null
  return {
    schema: 'swarm-segment-telemetry/v1', generatedAt: new Date(nowMs).toISOString(),
    pools, events, quality: {
      ...quality, totalEvents: events.length,
      reportTimeRange: reportEvents.length ? [new Date(Math.min(...reportEvents.map((e) => e.atMs))).toISOString(), new Date(Math.max(...reportEvents.map((e) => e.atMs))).toISOString()] : null,
      newestEventAt: newest === null ? null : new Date(newest).toISOString(),
      coverage, registryUpdatedAt: registry?.updatedAt ?? null,
      poolRosterCount: pools.length,
      rosterFreshness: registry?.updatedAt ? Math.max(0, nowMs - Date.parse(registry.updatedAt)) : null,
      admissionNote: 'Registry roster is a shadow candidate list only; availability and quota admission must be refreshed before any live dispatch.'
    }
  }
}

function parseArgs(argv) {
  const opts = { stateDir: null, output: null, now: Date.now() }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--state-dir') opts.stateDir = argv[++i]
    else if (argv[i] === '--output') opts.output = argv[++i]
    else if (argv[i] === '--now') opts.now = Date.parse(argv[++i])
    else if (argv[i] === '--help' || argv[i] === '-h') opts.help = true
    else throw new Error(`unknown_argument:${argv[i]}`)
  }
  return opts
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write('Usage: node scripts/swarm-segment-telemetry.mjs [--state-dir DIR] [--now ISO] [--output FILE]\n')
    } else {
      if (!Number.isFinite(opts.now)) throw new Error('now_invalid')
      const paths = statePaths(opts.stateDir ? { ...process.env, SWARM_STATE_DIR: opts.stateDir } : process.env)
      const data = buildSegmentTelemetry({
        reportsDir: paths.reportsDir, poolCallsPath: paths.poolCallsPath,
        registryPath: paths.sessionsRegistryPath, nowMs: opts.now
      })
      const output = `${JSON.stringify(data, null, 2)}\n`
      if (opts.output) writeFileSync(resolve(opts.output), output, { flag: 'wx', mode: 0o600 })
      else process.stdout.write(output)
    }
  } catch (error) {
    process.stderr.write(`swarm-segment-telemetry: ${error.message}\n`)
    process.exitCode = 1
  }
}

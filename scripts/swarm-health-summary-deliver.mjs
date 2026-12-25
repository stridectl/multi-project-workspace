#!/usr/bin/env node
/**
 * F4 Phase E3 — Optional Delivery Wrapper for Read-Only Health Summary.
 *
 * Invokes `scripts/swarm-health-summary.mjs --json` (strictly read-only) and
 * optionally delivers the summary to independent opt-in channels:
 *   --desktop   Desktop notification via `notify-send` (fails open with warning)
 *   --dropbox   Governed Dropbox status update via `swarm-dropbox-sync.mjs` (fails open on lease contention)
 *   --json      Print structured delivery result JSON to stdout
 *
 * Delivery errors never rewrite the health classification and never mutate F4 state.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HEALTH_PRECEDENCE } from './swarm-health-summary.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_HEALTH_CLI = join(HERE, 'swarm-health-summary.mjs')
export const DEFAULT_DROPBOX_SYNC_CLI = join(HERE, 'swarm-dropbox-sync.mjs')
export const DEFAULT_NOTIFY_SEND_BIN = 'notify-send'

export const URGENCY_BY_CLASSIFICATION = Object.freeze({
  HEALTHY: 'low',
  PAUSED: 'low',
  DEGRADED: 'normal',
  UNKNOWN: 'normal',
  CRITICAL: 'critical'
})

const VALID_CLASSIFICATIONS = new Set(HEALTH_PRECEDENCE)

/**
 * Strictly validate health-summary CLI stdout and exit code.
 * Never invents or rewrites a classification on collection error.
 */
export function parseHealthSummaryOutput(rawStdout, exitCode = 0) {
  if (exitCode !== 0) {
    return {
      ok: false,
      errorCode: 'health_cli_nonzero_exit',
      message: `swarm-health-summary exited with code ${exitCode}`
    }
  }
  let parsed
  try {
    parsed = JSON.parse(String(rawStdout || '').trim())
  } catch {
    return {
      ok: false,
      errorCode: 'health_json_malformed',
      message: 'swarm-health-summary output was not valid JSON'
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errorCode: 'health_json_invalid_shape',
      message: 'swarm-health-summary JSON must be an object'
    }
  }
  const signals = parsed.signals
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const tickValid = isObject(signals?.tick)
    && typeof signals.tick.state === 'string' && signals.tick.state.trim()
    && (signals.tick.ageSeconds === undefined || signals.tick.ageSeconds === null || (typeof signals.tick.ageSeconds === 'number' && Number.isFinite(signals.tick.ageSeconds)))
  const authorityValid = isObject(signals?.authority)
    && typeof signals.authority.state === 'string' && signals.authority.state.trim()
    && (signals.authority.state !== 'valid' || (Number.isInteger(signals.authority.generation) && signals.authority.generation > 0))
    && (signals.authority.generation === undefined || (Number.isInteger(signals.authority.generation) && signals.authority.generation > 0))
  const requiredNestedFieldsPresent = Boolean(
    isObject(signals)
    && tickValid
    && isObject(signals.journal)
    && typeof signals.journal.state === 'string' && signals.journal.state.trim()
    && isObject(signals.sqlite)
    && isObject(signals.sqlite.canonical)
    && typeof signals.sqlite.canonical.state === 'string' && signals.sqlite.canonical.state.trim()
    && authorityValid
  )
  if (!VALID_CLASSIFICATIONS.has(parsed.classification)
    || typeof parsed.observed_at !== 'string'
    || !parsed.observed_at.trim()
    || !requiredNestedFieldsPresent) {
    return {
      ok: false,
      errorCode: 'health_json_missing_fields',
      message: 'swarm-health-summary JSON missing required classification, observed_at, or delivery signal fields'
    }
  }
  return { ok: true, report: parsed }
}

/** Build a concise, deterministic delivery payload from a verified health report. */
export function formatDeliveryPayload(report) {
  const cls = report.classification
  const urgency = URGENCY_BY_CLASSIFICATION[cls] || 'normal'
  const s = report.signals || {}
  const tickAge = s.tick?.ageSeconds ?? 'unknown'
  const journalState = s.journal?.state ?? 'unknown'
  const sqliteCanon = s.sqlite?.canonical?.state ?? 'unknown'
  const gen = s.authority?.generation ?? 'unknown'
  const line = `[${cls}] tick_age=${tickAge}s | journal=${journalState} | sqlite=${sqliteCanon} | gen=${gen}`
  return {
    classification: cls,
    urgency,
    title: `Swarm Daily Health: ${cls}`,
    body: `tick_age=${tickAge}s, journal=${journalState}, sqlite=${sqliteCanon}, gen=${gen} (${report.observed_at})`,
    line,
    observed_at: report.observed_at
  }
}

/**
 * Collect health summary read-only and deliver to selected independent channels.
 */
export function deliverHealthSummary({
  desktop = false,
  dropbox = false,
  healthCliBin = DEFAULT_HEALTH_CLI,
  dropboxSyncBin = DEFAULT_DROPBOX_SYNC_CLI,
  dropboxDir = null,
  dropboxStatusFile = null,
  notifySendBin = DEFAULT_NOTIFY_SEND_BIN,
  nodeBin = process.execPath,
  exec = spawnSync,
  env = { ...process.env, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${process.getuid()}/bus` },
  healthArgs = ['--json']
} = {}) {
  const healthRun = exec(nodeBin, [healthCliBin, ...healthArgs], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000
  })

  const exitCode = healthRun.error ? 1 : (healthRun.status ?? 1)
  const parsed = parseHealthSummaryOutput(healthRun.stdout, exitCode)
  if (!parsed.ok) {
    return {
      ok: false,
      classification: null,
      observed_at: null,
      collectionError: {
        code: healthRun.error ? 'health_cli_spawn_error' : parsed.errorCode,
        message: healthRun.error ? healthRun.error.message : parsed.message,
        stderr: String(healthRun.stderr || '').trim() || null
      },
      channels: {
        desktop: { attempted: false, skipped: true, ok: false, warning: null },
        dropbox: { attempted: false, skipped: true, ok: false, warning: null }
      }
    }
  }

  const report = parsed.report
  const payload = formatDeliveryPayload(report)
  const channels = {
    desktop: { attempted: false, skipped: !desktop, ok: true, warning: null },
    dropbox: { attempted: false, skipped: !dropbox, ok: true, warning: null }
  }

  if (desktop) {
    channels.desktop.attempted = true
    try {
      const notifyRun = exec(notifySendBin, ['-u', payload.urgency, '-a', 'StrideCtl Swarm', payload.title, payload.body], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000
      })
      if (notifyRun.error || notifyRun.status !== 0) {
        channels.desktop.ok = false
        channels.desktop.warning = notifyRun.error
          ? `notify_send_unavailable:${notifyRun.error.code || notifyRun.error.message}`
          : `notify_send_failed:rc=${notifyRun.status}:${String(notifyRun.stderr || '').trim()}`
      }
    } catch (error) {
      channels.desktop.ok = false
      channels.desktop.warning = `notify_send_exception:${error.code || error.message}`
    }
  }

  if (dropbox) {
    channels.dropbox.attempted = true
    try {
      const summaryJson = JSON.stringify({
        notify: true,
        urgency: payload.urgency,
        title: payload.title,
        body: payload.body,
        line: payload.line
      })
      const args = [dropboxSyncBin, '--update-status-tick', '--summary-json', summaryJson, '--json']
      if (dropboxDir) args.push('--dir', dropboxDir)
      if (dropboxStatusFile) args.push('--status-file', dropboxStatusFile)
      const dbxRun = exec(nodeBin, args, {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000
      })
      if (dbxRun.error || dbxRun.status !== 0) {
        channels.dropbox.ok = false
        channels.dropbox.warning = dbxRun.error
          ? `dropbox_sync_spawn_error:${dbxRun.error.code || dbxRun.error.message}`
          : `dropbox_sync_failed:rc=${dbxRun.status}:${String(dbxRun.stderr || dbxRun.stdout || '').trim()}`
      }
    } catch (error) {
      channels.dropbox.ok = false
      channels.dropbox.warning = `dropbox_sync_exception:${error.code || error.message}`
    }
  }

  return {
    ok: true,
    classification: report.classification,
    observed_at: report.observed_at,
    payload,
    collectionError: null,
    channels
  }
}

export function main(argv = process.argv.slice(2), options = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'Usage: node scripts/swarm-health-summary-deliver.mjs [--desktop] [--dropbox] [--dropbox-dir <dir>] [--dropbox-status-file <path>] [--now=<ISO-8601>] [--json]\n'
    )
    return 0
  }
  const desktop = argv.includes('--desktop')
  const dropbox = argv.includes('--dropbox')
  const json = argv.includes('--json')
  const opt = (flag) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null
  }
  const nowArg = argv.find((arg) => arg.startsWith('--now='))
  const healthArgs = ['--json', ...(nowArg ? [nowArg] : [])]

  const result = deliverHealthSummary({
    ...options,
    desktop,
    dropbox,
    dropboxDir: opt('--dropbox-dir') || process.env.SWARM_DROPBOX_DIR || null,
    dropboxStatusFile: opt('--dropbox-status-file') || process.env.SWARM_DROPBOX_STATUS_FILE || null,
    healthArgs
  })

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else if (result.ok) {
    process.stdout.write(`${result.payload.line}\n`)
    if (result.channels.desktop.warning) process.stderr.write(`warning: ${result.channels.desktop.warning}\n`)
    if (result.channels.dropbox.warning) process.stderr.write(`warning: ${result.channels.dropbox.warning}\n`)
  } else {
    process.stderr.write(`swarm-health-summary-deliver: ${result.collectionError.code}: ${result.collectionError.message}\n`)
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  URGENCY_BY_CLASSIFICATION,
  deliverHealthSummary,
  formatDeliveryPayload,
  parseHealthSummaryOutput
} from '../../scripts/swarm-health-summary-deliver.mjs'
import { acquireDropboxWriteLease, WRITE_LEASE_FILENAME } from '../../apps/api/src/toolchain/dispatch/dropbox-sync.js'

const hash = (buf) => createHash('sha256').update(buf).digest('hex')

function makeSyntheticReport(classification) {
  return {
    classification,
    observed_at: '2026-12-05T03:30:00.000Z',
    signals: {
      tick: { status: 'idle', ageSeconds: 120, state: 'fresh' },
      journal: { state: 'clean', attempts: 16, unresolved: [] },
      sqlite: { canonical: { state: 'ok' }, legacy: { state: 'ok' } },
      authority: { state: 'ok', generation: 2, operationId: '18abb305-2f62-45ec-9d98-07d460327b91' }
    }
  }
}

function setupMockDropbox(baseDir) {
  const dbxDir = join(baseDir, 'dropbox')
  mkdirSync(dbxDir, { recursive: true })
  const statusFile = join(dbxDir, 'status.json')
  writeFileSync(statusFile, JSON.stringify({
    handoff_revision: 10,
    updated_at: '2026-12-05T00:00:00.000Z',
    last_tick: null
  }, null, 2) + '\n', 'utf8')
  return { dbxDir, statusFile }
}

test('all five health classifications map to exact urgency and deterministic payload', () => {
  const expected = {
    HEALTHY: 'low',
    PAUSED: 'low',
    DEGRADED: 'normal',
    UNKNOWN: 'normal',
    CRITICAL: 'critical'
  }
  for (const [cls, urgency] of Object.entries(expected)) {
    assert.equal(URGENCY_BY_CLASSIFICATION[cls], urgency)
    const report = makeSyntheticReport(cls)
    const parsed = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.equal(parsed.ok, true)
    const payload = formatDeliveryPayload(parsed.report)
    assert.equal(payload.classification, cls)
    assert.equal(payload.urgency, urgency)
    assert.equal(payload.title, `Swarm Daily Health: ${cls}`)
    assert.ok(payload.line.startsWith(`[${cls}]`))
  }
})

test('malformed JSON, missing fields, and nonzero health CLI exit never rewrite classification', () => {
  const malformed = deliverHealthSummary({
    desktop: true,
    dropbox: true,
    exec: () => ({ status: 0, stdout: '{bad json', stderr: '' })
  })
  assert.equal(malformed.ok, false)
  assert.equal(malformed.classification, null)
  assert.equal(malformed.collectionError.code, 'health_json_malformed')
  assert.equal(malformed.channels.desktop.skipped, true)
  assert.equal(malformed.channels.dropbox.skipped, true)

  const missingFields = deliverHealthSummary({
    desktop: true,
    exec: () => ({ status: 0, stdout: JSON.stringify({ classification: 'HEALTHY' }), stderr: '' })
  })
  assert.equal(missingFields.ok, false)
  assert.equal(missingFields.classification, null)
  assert.equal(missingFields.collectionError.code, 'health_json_missing_fields')

  const missingNestedFields = deliverHealthSummary({
    desktop: true,
    exec: () => ({ status: 0, stdout: JSON.stringify({
      classification: 'HEALTHY', observed_at: '2026-12-05T03:30:00.000Z', signals: { tick: {} }
    }), stderr: '' })
  })
  assert.equal(missingNestedFields.ok, false)
  assert.equal(missingNestedFields.classification, null)
  assert.equal(missingNestedFields.collectionError.code, 'health_json_missing_fields')

  const legitimateUnknownSignals = makeSyntheticReport('UNKNOWN')
  legitimateUnknownSignals.signals.tick = { state: 'unknown', error: 'telemetry_unavailable' }
  legitimateUnknownSignals.signals.authority = { state: 'unknown', error: 'EACCES' }
  const unknownRun = deliverHealthSummary({
    desktop: true,
    exec: () => ({ status: 0, stdout: JSON.stringify(legitimateUnknownSignals), stderr: '' })
  })
  assert.equal(unknownRun.ok, true, 'valid UNKNOWN health evidence may omit unavailable measurements')
  assert.equal(unknownRun.classification, 'UNKNOWN')
  assert.match(unknownRun.payload.line, /tick_age=unknowns/)
  assert.match(unknownRun.payload.line, /gen=unknown/)

  const nonzero = deliverHealthSummary({
    desktop: true,
    exec: () => ({ status: 2, stdout: JSON.stringify(makeSyntheticReport('HEALTHY')), stderr: 'bad arg' })
  })
  assert.equal(nonzero.ok, false)
  assert.equal(nonzero.classification, null)
  assert.equal(nonzero.collectionError.code, 'health_cli_nonzero_exit')
})

test('desktop and Dropbox channels fail open independently without altering classification', () => {
  const calls = []
  const report = makeSyntheticReport('DEGRADED')
  const resDesktopFail = deliverHealthSummary({
    desktop: true,
    dropbox: true,
    exec: (cmd, args) => {
      calls.push(cmd)
      if (args[0].endsWith('swarm-health-summary.mjs')) {
        return { status: 0, stdout: JSON.stringify(report), stderr: '' }
      }
      if (cmd === 'notify-send') {
        return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }
      }
      return { status: 0, stdout: '{"ok":true}', stderr: '' }
    }
  })
  assert.equal(resDesktopFail.ok, true)
  assert.equal(resDesktopFail.classification, 'DEGRADED')
  assert.equal(resDesktopFail.channels.desktop.attempted, true)
  assert.equal(resDesktopFail.channels.desktop.ok, false)
  assert.match(resDesktopFail.channels.desktop.warning, /notify_send_unavailable/)
  assert.equal(resDesktopFail.channels.dropbox.attempted, true)
  assert.equal(resDesktopFail.channels.dropbox.ok, true)
})


test('unexpected channel exceptions are isolated and do not block the other channel', () => {
  const report = makeSyntheticReport('UNKNOWN')
  const desktopThrows = deliverHealthSummary({
    desktop: true,
    dropbox: true,
    exec: (cmd, args) => {
      if (args[0].endsWith('swarm-health-summary.mjs')) return { status: 0, stdout: JSON.stringify(report), stderr: '' }
      if (cmd === 'notify-send') throw Object.assign(new Error('mock notify exception'), { code: 'EIO' })
      return { status: 0, stdout: '{"ok":true}', stderr: '' }
    }
  })
  assert.equal(desktopThrows.ok, true)
  assert.equal(desktopThrows.classification, 'UNKNOWN')
  assert.equal(desktopThrows.channels.desktop.ok, false)
  assert.match(desktopThrows.channels.desktop.warning, /notify_send_exception:EIO/)
  assert.equal(desktopThrows.channels.dropbox.ok, true)

  const dropboxThrows = deliverHealthSummary({
    desktop: true,
    dropbox: true,
    exec: (cmd, args) => {
      if (args[0].endsWith('swarm-health-summary.mjs')) return { status: 0, stdout: JSON.stringify(report), stderr: '' }
      if (cmd === 'notify-send') return { status: 0, stdout: '', stderr: '' }
      throw Object.assign(new Error('mock Dropbox exception'), { code: 'EACCES' })
    }
  })
  assert.equal(dropboxThrows.ok, true)
  assert.equal(dropboxThrows.classification, 'UNKNOWN')
  assert.equal(dropboxThrows.channels.desktop.ok, true)
  assert.equal(dropboxThrows.channels.dropbox.ok, false)
  assert.match(dropboxThrows.channels.dropbox.warning, /dropbox_sync_exception:EACCES/)
})

test('governed Dropbox delivery uses isolated Dropbox lease, handles contention, and never mutates F4 state', () => {
  const base = mkdtempSync(join(tmpdir(), 'f4-e3-deliver-'))
  try {
    const { dbxDir, statusFile } = setupMockDropbox(base)
    const f4SentinelDir = join(base, 'f4-state')
    mkdirSync(f4SentinelDir, { recursive: true })
    const f4File = join(f4SentinelDir, 'sentinel.json')
    writeFileSync(f4File, '{"untouched":true}\n', 'utf8')
    const f4HashBefore = hash(readFileSync(f4File))

    const stubHealthCli = join(base, 'stub-health.mjs')
    writeFileSync(stubHealthCli, `process.stdout.write(${JSON.stringify(JSON.stringify(makeSyntheticReport('HEALTHY')))} + '\\n')\n`, 'utf8')
    const stubNotify = join(base, 'stub-notify')
    writeFileSync(stubNotify, '#!/usr/bin/env bash\nexit 0\n', 'utf8')
    chmodSync(stubNotify, 0o755)

    // 1. Happy path: updates isolated Dropbox status.json and releases Dropbox lease
    const okRun = deliverHealthSummary({
      desktop: true,
      dropbox: true,
      healthCliBin: stubHealthCli,
      notifySendBin: stubNotify,
      dropboxDir: dbxDir,
      dropboxStatusFile: statusFile
    })
    assert.equal(okRun.ok, true)
    assert.equal(okRun.classification, 'HEALTHY')
    assert.equal(okRun.channels.desktop.ok, true)
    assert.equal(okRun.channels.dropbox.ok, true)
    assert.equal(JSON.parse(readFileSync(statusFile, 'utf8')).handoff_revision, 11)
    assert.equal(existsSync(join(dbxDir, WRITE_LEASE_FILENAME)), false)
    assert.equal(hash(readFileSync(f4File)), f4HashBefore, 'F4 state must remain untouched')

    // 2. Dropbox lease contention: Dropbox fails open with warning while desktop still succeeds
    const held = acquireDropboxWriteLease({ dropboxDir: dbxDir, holder: 'other-agent', runId: 'hold-e3', ttlMs: 60_000 })
    assert.equal(held.ok, true)
    const contended = deliverHealthSummary({
      desktop: true,
      dropbox: true,
      healthCliBin: stubHealthCli,
      notifySendBin: stubNotify,
      dropboxDir: dbxDir,
      dropboxStatusFile: statusFile
    })
    assert.equal(contended.ok, true)
    assert.equal(contended.classification, 'HEALTHY')
    assert.equal(contended.channels.desktop.ok, true)
    assert.equal(contended.channels.dropbox.ok, false)
    assert.match(contended.channels.dropbox.warning, /dropbox_sync_failed/)
    assert.equal(JSON.parse(readFileSync(statusFile, 'utf8')).handoff_revision, 11)
    assert.equal(hash(readFileSync(f4File)), f4HashBefore)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('drafted systemd timer and service enforce Asia/Kolkata timezone, read-only F4 paths, and no STOP_SWARM skip', () => {
  const timerDraft = readFileSync(new URL('../../docs/systemd/swarm-health-summary.timer.draft', import.meta.url), 'utf8')
  const serviceDraft = readFileSync(new URL('../../docs/systemd/swarm-health-summary.service.draft', import.meta.url), 'utf8')

  assert.match(timerDraft, /OnCalendar=\*-\*-\* 09:00:00 Asia\/Kolkata/)
  assert.match(timerDraft, /Persistent=false/)
  assert.match(timerDraft, /RandomizedDelaySec=60/)

  assert.match(serviceDraft, /SWARM_STATE_LAYOUT=canonical/)
  assert.match(serviceDraft, /SWARM_MIGRATION_GENERATION=2/)
  assert.match(serviceDraft, /ReadOnlyPaths=.*curl-ai-bridge/)
  assert.doesNotMatch(serviceDraft, /^ConditionPathExists=!/m)
})

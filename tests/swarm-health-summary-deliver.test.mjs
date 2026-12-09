import { test, describe, before, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  parseHealthSummaryOutput,
  formatDeliveryPayload,
  deliverHealthSummary,
  main,
  DEFAULT_HEALTH_CLI,
  DEFAULT_DROPBOX_SYNC_CLI,
  DEFAULT_NOTIFY_SEND_BIN,
  URGENCY_BY_CLASSIFICATION
} from '../scripts/swarm-health-summary-deliver.mjs'

// Test utilities
const createTempDir = () => mkdtempSync(join(tmpdir(), 'swarm-health-test-'))
const removeDir = (dir) => { try { rmSync(dir, { recursive: true, force: true }) } catch {} }

const createMockHealthReport = (overrides = {}) => {
  const baseSignals = {
    tick: { state: 'fresh', status: 'done', ageSeconds: 100, stopReason: 'queue_idle', ticksExecuted: 5, consecutiveFailures: 0 },
    authority: { state: 'valid', generation: 2, operationId: 'op-123', parentOperationId: 'op-122', manifestDigest: 'sha256:abc123' },
    journal: { state: 'clean', attempts: 1, unresolved: [], foreignOperationCount: 0 },
    sqlite: { canonical: { state: 'ok' }, legacy: { state: 'ok' } },
  }
  const mergedSignals = overrides.signals
    ? { ...baseSignals, ...overrides.signals }
    : baseSignals
  const { signals, ...topOverrides } = overrides
  return {
    schema: 'f4.swarm-health-summary/v1',
    observed_at: '2026-12-09T12:00:00.000Z',
    now_ms: Date.now(),
    classification: 'HEALTHY',
    signals: mergedSignals,
    ...topOverrides
  }
}

describe('parseHealthSummaryOutput', () => {
  test('returns error for non-zero exit code', () => {
    const result = parseHealthSummaryOutput('{}', 1)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_cli_nonzero_exit')
    assert.match(result.message, /exited with code 1/)
  })

  test('returns error for empty stdout', () => {
    const result = parseHealthSummaryOutput('', 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_malformed')
  })

  test('returns error for invalid JSON', () => {
    const result = parseHealthSummaryOutput('not json', 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_malformed')
  })

  test('returns error for non-object JSON', () => {
    const result = parseHealthSummaryOutput('[]', 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_invalid_shape')
  })

  test('returns error for null JSON', () => {
    const result = parseHealthSummaryOutput('null', 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_invalid_shape')
  })

  test('returns error for missing classification', () => {
    const report = { observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for invalid classification value', () => {
    const report = { classification: 'INVALID', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing observed_at', () => {
    const report = { classification: 'HEALTHY', signals: { tick: { state: 'fresh' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for empty observed_at', () => {
    const report = { classification: 'HEALTHY', observed_at: '', signals: { tick: { state: 'fresh' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing signals.tick', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: {} }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for tick missing state', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { ageSeconds: 100 } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for tick with empty state', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: '' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for tick with invalid ageSeconds', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh', ageSeconds: 'invalid' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing signals.authority', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for authority missing state', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { generation: 2 } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for authority state valid but missing generation', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for authority state valid with non-integer generation', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 1.5 } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for authority state valid with non-positive generation', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 0 } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing signals.journal', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 2 } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for journal missing state', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 2 }, journal: {} } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing signals.sqlite', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 2 }, journal: { state: 'clean' } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for missing signals.sqlite.canonical', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 2 }, journal: { state: 'clean' }, sqlite: {} } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('returns error for canonical missing state', () => {
    const report = { classification: 'HEALTHY', observed_at: '2026-12-09T12:00:00.000Z', signals: { tick: { state: 'fresh' }, authority: { state: 'valid', generation: 2 }, journal: { state: 'clean' }, sqlite: { canonical: {} } } }
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errorCode, 'health_json_missing_fields')
  })

  test('accepts valid HEALTHY report with all required fields', () => {
    const report = createMockHealthReport()
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, true)
    assert.deepStrictEqual(result.report, report)
  })

  test('accepts all valid classification values', () => {
    for (const cls of ['HEALTHY', 'PAUSED', 'DEGRADED', 'UNKNOWN', 'CRITICAL']) {
      const report = createMockHealthReport({ classification: cls })
      const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
      assert.strictEqual(result.ok, true, `Failed for classification: ${cls}`)
      assert.strictEqual(result.report.classification, cls)
    }
  })

  test('accepts authority state other than valid without requiring generation', () => {
    const report = createMockHealthReport({ signals: { ...createMockHealthReport().signals, authority: { state: 'unknown', error: 'some_error' } } })
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.report.signals.authority.state, 'unknown')
  })

  test('accepts authority with undefined generation when state is not valid', () => {
    const report = createMockHealthReport({ signals: { ...createMockHealthReport().signals, authority: { state: 'critical' } } })
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, true)
  })

  test('accepts tick with undefined ageSeconds', () => {
    const report = createMockHealthReport({ signals: { ...createMockHealthReport().signals, tick: { state: 'fresh' } } })
    delete report.signals.tick.ageSeconds
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, true)
  })

  test('accepts tick with null ageSeconds', () => {
    const report = createMockHealthReport({ signals: { ...createMockHealthReport().signals, tick: { state: 'fresh', ageSeconds: null } } })
    const result = parseHealthSummaryOutput(JSON.stringify(report), 0)
    assert.strictEqual(result.ok, true)
  })
})

describe('formatDeliveryPayload', () => {
  test('formats HEALTHY payload correctly', () => {
    const report = createMockHealthReport({ classification: 'HEALTHY' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.classification, 'HEALTHY')
    assert.strictEqual(payload.urgency, 'low')
    assert.strictEqual(payload.title, 'Swarm Daily Health: HEALTHY')
    assert.match(payload.body, /tick_age=100s/)
    assert.match(payload.body, /journal=clean/)
    assert.match(payload.body, /sqlite=ok/)
    assert.match(payload.body, /gen=2/)
    assert.match(payload.line, /\[HEALTHY\]/)
  })

  test('formats PAUSED payload with low urgency', () => {
    const report = createMockHealthReport({ classification: 'PAUSED' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.urgency, 'low')
    assert.strictEqual(payload.title, 'Swarm Daily Health: PAUSED')
  })

  test('formats DEGRADED payload with normal urgency', () => {
    const report = createMockHealthReport({ classification: 'DEGRADED' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.urgency, 'normal')
    assert.strictEqual(payload.title, 'Swarm Daily Health: DEGRADED')
  })

  test('formats UNKNOWN payload with normal urgency', () => {
    const report = createMockHealthReport({ classification: 'UNKNOWN' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.urgency, 'normal')
    assert.strictEqual(payload.title, 'Swarm Daily Health: UNKNOWN')
  })

  test('formats CRITICAL payload with critical urgency', () => {
    const report = createMockHealthReport({ classification: 'CRITICAL' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.urgency, 'critical')
    assert.strictEqual(payload.title, 'Swarm Daily Health: CRITICAL')
  })

  test('handles missing signals gracefully with unknown values', () => {
    const report = createMockHealthReport({ signals: { tick: null, authority: null, journal: null, sqlite: null } })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.classification, 'HEALTHY')
    assert.strictEqual(payload.urgency, 'low')
    assert.match(payload.body, /tick_age=unknown/)
    assert.match(payload.body, /journal=unknown/)
    assert.match(payload.body, /sqlite=unknown/)
    assert.match(payload.body, /gen=unknown/)
  })

  test('handles partial signals', () => {
    const report = createMockHealthReport({
      signals: {
        tick: { state: 'stale', ageSeconds: 5000 },
        authority: { state: 'valid', generation: 3 },
        journal: { state: 'critical' },
        sqlite: { canonical: { state: 'corrupt' } }
      }
    })
    const payload = formatDeliveryPayload(report)
    assert.match(payload.body, /tick_age=5000s/)
    assert.match(payload.body, /journal=critical/)
    assert.match(payload.body, /sqlite=corrupt/)
    assert.match(payload.body, /gen=3/)
  })

  test('includes observed_at in payload', () => {
    const report = createMockHealthReport({ observed_at: '2026-12-09T15:30:00.000Z' })
    const payload = formatDeliveryPayload(report)
    assert.strictEqual(payload.observed_at, '2026-12-09T15:30:00.000Z')
    assert.match(payload.body, /2026-12-09T15:30:00.000Z/)
  })

  test('handles null/undefined values in nested signals', () => {
    const report = createMockHealthReport({
      signals: {
        tick: { state: 'fresh', ageSeconds: null },
        authority: { state: 'valid', generation: 2 },
        journal: { state: null },
        sqlite: { canonical: { state: null } }
      }
    })
    const payload = formatDeliveryPayload(report)
    assert.match(payload.body, /tick_age=unknown/)
    assert.match(payload.body, /journal=unknown/)
    assert.match(payload.body, /sqlite=unknown/)
  })
})

describe('deliverHealthSummary', () => {
  let tempDir
  let mockExec

  beforeEach(() => {
    tempDir = createTempDir()
    mockExec = mock.fn((cmd, args, opts) => {
      // Default mock for health CLI - returns valid JSON
      if (args[0]?.includes('swarm-health-summary')) {
        const report = createMockHealthReport()
        return { stdout: JSON.stringify(report), stderr: '', status: 0, error: null }
      }
      // Default mock for notify-send
      if (cmd === 'notify-send' || args[0] === 'notify-send') {
        return { stdout: '', stderr: '', status: 0, error: null }
      }
      // Default mock for dropbox sync
      if (args[0]?.includes('swarm-dropbox-sync')) {
        return { stdout: '{"ok":true}', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
  })

  afterEach(() => {
    removeDir(tempDir)
    mock.reset()
  })

  test('collects health summary and delivers to no channels by default', async () => {
    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.classification, 'HEALTHY')
    assert.strictEqual(result.channels.desktop.attempted, false)
    assert.strictEqual(result.channels.desktop.skipped, true)
    assert.strictEqual(result.channels.dropbox.attempted, false)
    assert.strictEqual(result.channels.dropbox.skipped, true)
    assert.strictEqual(mockExec.mock.callCount(), 1)
  })

  test('delivers desktop notification when requested', async () => {
    const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.desktop.attempted, true)
    assert.strictEqual(result.channels.desktop.skipped, false)
    assert.strictEqual(result.channels.desktop.ok, true)
    assert.strictEqual(mockExec.mock.callCount(), 2) // health + notify-send
    // Verify notify-send was called with correct args
    const notifyCall = mockExec.mock.calls[1]
    assert.strictEqual(notifyCall.arguments[0], 'notify-send')
    assert.deepStrictEqual(notifyCall.arguments[1].slice(0, 5), ['-u', 'low', '-a', 'StrideCtl Swarm', 'Swarm Daily Health: HEALTHY'])
    assert.match(notifyCall.arguments[1][5], /tick_age=/)
  })

  test('delivers to dropbox when requested', async () => {
    const result = await deliverHealthSummary({ dropbox: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.dropbox.attempted, true)
    assert.strictEqual(result.channels.dropbox.skipped, false)
    assert.strictEqual(result.channels.dropbox.ok, true)
    assert.strictEqual(mockExec.mock.callCount(), 2) // health + dropbox
    // Verify dropbox sync was called with correct args
    const dbxCall = mockExec.mock.calls[1]
    assert.strictEqual(dbxCall.arguments[0], process.execPath)
    assert.ok(dbxCall.arguments[1][0].includes('swarm-dropbox-sync'))
    assert.ok(dbxCall.arguments[1].includes('--update-status-tick'))
    assert.ok(dbxCall.arguments[1].includes('--summary-json'))
  })

  test('delivers to both desktop and dropbox', async () => {
    const result = await deliverHealthSummary({ desktop: true, dropbox: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.desktop.attempted, true)
    assert.strictEqual(result.channels.dropbox.attempted, true)
    assert.strictEqual(mockExec.mock.callCount(), 3) // health + notify + dropbox
  })

  test('handles health CLI spawn error', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation(() => ({ stdout: '', stderr: 'command not found', status: 1, error: { code: 'ENOENT', message: 'spawn ENOENT' } }))

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.classification, null)
    assert.strictEqual(result.collectionError.code, 'health_cli_spawn_error')
    assert.match(result.collectionError.message, /ENOENT/)
    assert.strictEqual(result.channels.desktop.attempted, false)
    assert.strictEqual(result.channels.dropbox.attempted, false)
  })

  test('handles health CLI non-zero exit', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation(() => ({ stdout: '', stderr: 'error', status: 2, error: null }))

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.collectionError.code, 'health_cli_nonzero_exit')
  })

  test('handles health CLI malformed JSON', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation(() => ({ stdout: 'not json', stderr: '', status: 0, error: null }))

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.collectionError.code, 'health_json_malformed')
  })

  test('handles health CLI missing required fields', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation(() => ({ stdout: '{"classification":"HEALTHY"}', stderr: '', status: 0, error: null }))

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.collectionError.code, 'health_json_missing_fields')
  })

  test('handles notify-send failure gracefully', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'notify-send') {
        return { stdout: '', stderr: 'notify-send: command not found', status: 127, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
    assert.strictEqual(result.ok, true) // Overall still ok
    assert.strictEqual(result.channels.desktop.attempted, true)
    assert.strictEqual(result.channels.desktop.ok, false)
    assert.match(result.channels.desktop.warning, /notify_send_failed:rc=127/)
  })

  test('handles notify-send spawn error', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'notify-send') {
        return { stdout: '', stderr: '', status: 1, error: { code: 'ENOENT', message: 'spawn ENOENT' } }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.desktop.ok, false)
    assert.match(result.channels.desktop.warning, /notify_send_unavailable:ENOENT/)
  })

  test('handles notify-send exception', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'notify-send') {
        throw new Error('unexpected error')
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.desktop.ok, false)
    assert.match(result.channels.desktop.warning, /notify_send_exception/)
  })

  test('handles dropbox sync failure gracefully', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        return { stdout: '', stderr: 'lease contention', status: 1, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ dropbox: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.dropbox.attempted, true)
    assert.strictEqual(result.channels.dropbox.ok, false)
    assert.match(result.channels.dropbox.warning, /dropbox_sync_failed:rc=1/)
  })

  test('handles dropbox sync spawn error', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        return { stdout: '', stderr: '', status: 1, error: { code: 'ENOENT', message: 'spawn ENOENT' } }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ dropbox: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.dropbox.ok, false)
    assert.match(result.channels.dropbox.warning, /dropbox_sync_spawn_error:ENOENT/)
  })

  test('handles dropbox sync exception', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        throw new Error('unexpected dropbox error')
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ dropbox: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.channels.dropbox.ok, false)
    assert.match(result.channels.dropbox.warning, /dropbox_sync_exception/)
  })

  test('passes dropboxDir and dropboxStatusFile to dropbox sync', async () => {
    const customDir = join(tempDir, 'dropbox')
    const customStatus = join(customDir, 'status.json')
    mkdirSync(customDir, { recursive: true })

    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        // Verify args contain our custom paths
        assert.ok(args.includes('--dir'))
        assert.ok(args.includes(customDir))
        assert.ok(args.includes('--status-file'))
        assert.ok(args.includes(customStatus))
        return { stdout: '{"ok":true}', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({
      dropbox: true,
      dropboxDir: customDir,
      dropboxStatusFile: customStatus,
      exec: mockExec
    })
  })

  test('uses custom healthCliBin and healthArgs', async () => {
    const customCli = join(tempDir, 'custom-health.mjs')
    writeFileSync(customCli, 'console.log(JSON.stringify({classification:"HEALTHY",observed_at:"2026-01-01T00:00:00.000Z",signals:{tick:{state:"fresh",ageSeconds:0},authority:{state:"valid",generation:1},journal:{state:"clean"},sqlite:{canonical:{state:"ok"}}}))')

    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0] === customCli) {
        return { stdout: '{"classification":"HEALTHY","observed_at":"2026-01-01T00:00:00.000Z","signals":{"tick":{"state":"fresh","ageSeconds":0},"authority":{"state":"valid","generation":1},"journal":{"state":"clean"},"sqlite":{"canonical":{"state":"ok"}}}}', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({
      healthCliBin: customCli,
      healthArgs: ['--json', '--now=2026-01-01T00:00:00.000Z'],
      exec: mockExec
    })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(mockExec.mock.calls[0].arguments[1][0], customCli)
    assert.ok(mockExec.mock.calls[0].arguments[1].includes('--now=2026-01-01T00:00:00.000Z'))
  })

  test('uses custom notifySendBin', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'custom-notify') {
        return { stdout: '', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({
      desktop: true,
      notifySendBin: 'custom-notify',
      exec: mockExec
    })
    const notifyCall = mockExec.mock.calls[1]
    assert.strictEqual(notifyCall.arguments[0], 'custom-notify')
  })

  test('uses custom nodeBin', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (cmd === '/custom/node' && args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({
      nodeBin: '/custom/node',
      exec: mockExec
    })
    assert.strictEqual(mockExec.mock.calls[0].arguments[0], '/custom/node')
  })

  test('includes payload in successful result', async () => {
    const result = await deliverHealthSummary({ exec: mockExec })
    assert.ok(result.payload)
    assert.strictEqual(result.payload.classification, 'HEALTHY')
    assert.strictEqual(result.payload.urgency, 'low')
    assert.ok(result.payload.title)
    assert.ok(result.payload.body)
    assert.ok(result.payload.line)
    assert.ok(result.payload.observed_at)
  })

  test('returns collectionError as null on success', async () => {
    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.collectionError, null)
  })

  test('handles CRITICAL classification with correct urgency', async () => {
    mockExec.mock.resetCalls()
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport({ classification: 'CRITICAL' })), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.strictEqual(result.classification, 'CRITICAL')
    assert.strictEqual(result.payload.urgency, 'critical')
    // Verify notify-send called with critical urgency
    const notifyCall = mockExec.mock.calls[1]
    assert.ok(notifyCall.arguments[1].includes('-u'))
    assert.ok(notifyCall.arguments[1].includes('critical'))
  })

  test('timeout is passed to exec calls', async () => {
    mockExec.mock.resetCalls()
    let capturedTimeout
    mockExec.mock.mockImplementation((cmd, args, opts) => {
      capturedTimeout = opts.timeout
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(capturedTimeout, 15000) // health CLI timeout
  })
})

describe('main', () => {
  let tempDir
  let originalArgv
  let originalExit
  let originalStdoutWrite
  let originalStderrWrite
  let stdoutBuffer
  let stderrBuffer

  beforeEach(() => {
    tempDir = createTempDir()
    originalArgv = process.argv
    originalExit = process.exit
    process.exit = () => {}
    stdoutBuffer = []
    stderrBuffer = []
    originalStdoutWrite = process.stdout.write
    originalStderrWrite = process.stderr.write
    process.stdout.write = (str) => { stdoutBuffer.push(str); return true }
    process.stderr.write = (str) => { stderrBuffer.push(str); return true }
  })

  afterEach(() => {
    removeDir(tempDir)
    process.argv = originalArgv
    process.exit = originalExit
    process.stdout.write = originalStdoutWrite
    process.stderr.write = originalStderrWrite
  })

  const mockDeliver = mock.fn(() => ({
    ok: true,
    classification: 'HEALTHY',
    observed_at: '2026-12-09T12:00:00.000Z',
    payload: { line: '[HEALTHY] test', title: 'test', body: 'test', urgency: 'low', observed_at: '2026-12-09T12:00:00.000Z' },
    collectionError: null,
    channels: { desktop: { attempted: false, skipped: true, ok: true, warning: null }, dropbox: { attempted: false, skipped: true, ok: true, warning: null } }
  }))

  // We need to mock the deliverHealthSummary function
  // Since it's an ES module, we can't easily mock it from outside
  // Instead, we'll test the main function by calling it with a mocked exec that works

  test('shows help and returns 0', async () => {
    const mockExec = mock.fn(() => ({ stdout: '', stderr: '', status: 0, error: null }))
    const code = await main(['--help'], { exec: mockExec })
    assert.strictEqual(code, 0)
    assert.ok(stdoutBuffer.join('').includes('Usage:'))
  })

  test('shows help with -h and returns 0', async () => {
    const mockExec = mock.fn(() => ({ stdout: '', stderr: '', status: 0, error: null }))
    const code = await main(['-h'], { exec: mockExec })
    assert.strictEqual(code, 0)
    assert.ok(stdoutBuffer.join('').includes('Usage:'))
  })

  test('calls deliverHealthSummary with desktop flag', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'notify-send') {
        return { stdout: '', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    const code = await main(['--desktop'], { exec: mockExec })
    assert.strictEqual(code, 0)
    // Should have called health + notify
    assert.strictEqual(mockExec.mock.callCount(), 2)
  })

  test('calls deliverHealthSummary with dropbox flag', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        return { stdout: '{"ok":true}', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    const code = await main(['--dropbox'], { exec: mockExec })
    assert.strictEqual(code, 0)
    assert.strictEqual(mockExec.mock.callCount(), 2)
  })

  test('calls deliverHealthSummary with --json flag and outputs JSON', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    const code = await main(['--json'], { exec: mockExec })
    assert.strictEqual(code, 0)
    const output = stdoutBuffer.join('')
    assert.match(output, /"ok"\s*:\s*true/)
    assert.match(output, /"classification"\s*:\s*"HEALTHY"/)
  })

  test('passes --now argument to health CLI', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        assert.ok(args.includes('--now=2026-01-01T00:00:00.000Z'))
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    await main(['--json', '--now=2026-01-01T00:00:00.000Z'], { exec: mockExec })
  })

  test('passes --dropbox-dir and --dropbox-status-file', async () => {
    const customDir = join(tempDir, 'dropbox')
    const customStatus = join(customDir, 'status.json')
    mkdirSync(customDir, { recursive: true })

    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (args[0]?.includes('swarm-dropbox-sync')) {
        assert.ok(args.includes('--dir'))
        assert.ok(args.includes(customDir))
        assert.ok(args.includes('--status-file'))
        assert.ok(args.includes(customStatus))
        return { stdout: '{"ok":true}', stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    await main(['--dropbox', '--dropbox-dir', customDir, '--dropbox-status-file', customStatus], { exec: mockExec })
  })

  test('outputs payload line on success without --json', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    await main([], { exec: mockExec })
    const output = stdoutBuffer.join('')
    assert.ok(output.includes('[HEALTHY]'))
  })

  test('outputs warnings to stderr on channel failures', async () => {
    const mockExec = mock.fn((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      if (cmd === 'notify-send') {
        return { stdout: '', stderr: 'failed', status: 1, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })
    await main(['--desktop'], { exec: mockExec })
    const stderr = stderrBuffer.join('')
    assert.ok(stderr.includes('warning:'))
  })

  test('returns 1 and outputs error on collection failure', async () => {
    const mockExec = mock.fn(() => ({ stdout: '', stderr: 'not found', status: 1, error: { code: 'ENOENT', message: 'spawn ENOENT' } }))
    const code = await main([], { exec: mockExec })
    assert.strictEqual(code, 1)
    const stderr = stderrBuffer.join('')
    assert.ok(stderr.includes('swarm-health-summary-deliver:'))
    assert.ok(stderr.includes('health_cli_spawn_error'))
  })
})

describe('URGENCY_BY_CLASSIFICATION', () => {
  test('maps all classifications to correct urgency', () => {
    assert.strictEqual(URGENCY_BY_CLASSIFICATION.HEALTHY, 'low')
    assert.strictEqual(URGENCY_BY_CLASSIFICATION.PAUSED, 'low')
    assert.strictEqual(URGENCY_BY_CLASSIFICATION.DEGRADED, 'normal')
    assert.strictEqual(URGENCY_BY_CLASSIFICATION.UNKNOWN, 'normal')
    assert.strictEqual(URGENCY_BY_CLASSIFICATION.CRITICAL, 'critical')
  })

  test('is frozen', () => {
    assert.throws(() => { URGENCY_BY_CLASSIFICATION.NEW = 'high' }, /Cannot add property/)
  })
})

describe('DEFAULT constants', () => {
  test('DEFAULT_HEALTH_CLI points to swarm-health-summary.mjs in same directory', () => {
    assert.ok(DEFAULT_HEALTH_CLI.endsWith('swarm-health-summary.mjs'))
    assert.ok(DEFAULT_HEALTH_CLI.includes('scripts'))
  })

  test('DEFAULT_DROPBOX_SYNC_CLI points to swarm-dropbox-sync.mjs in same directory', () => {
    assert.ok(DEFAULT_DROPBOX_SYNC_CLI.endsWith('swarm-dropbox-sync.mjs'))
    assert.ok(DEFAULT_DROPBOX_SYNC_CLI.includes('scripts'))
  })

  test('DEFAULT_NOTIFY_SEND_BIN is notify-send', () => {
    assert.strictEqual(DEFAULT_NOTIFY_SEND_BIN, 'notify-send')
  })
})

describe('Edge cases and error handling', () => {
  let tempDir
  let mockExec

  beforeEach(() => {
    tempDir = createTempDir()
    mockExec = mock.fn()
  })

  afterEach(() => {
    removeDir(tempDir)
    mock.reset()
  })

  test('handles very large health report JSON', async () => {
    const largeReport = createMockHealthReport({
      signals: {
        ...createMockHealthReport().signals,
        tick: { ...createMockHealthReport().signals.tick, ageSeconds: 999999 },
        authority: { ...createMockHealthReport().signals.authority, generation: 999999, operationId: 'x'.repeat(10000) }
      }
    })
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(largeReport), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, true)
    assert.match(result.payload.body, /gen=999999/)
  })

  test('handles health CLI timeout (simulated via error)', async () => {
    mockExec.mock.mockImplementation(() => ({
      stdout: '',
      stderr: '',
      status: 1,
      error: { code: 'ETIMEDOUT', message: 'timeout' }
    }))

    const result = await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.collectionError.code, 'health_cli_spawn_error')
  })

  test('handles multiple notifications with different classifications', async () => {
    const classifications = ['HEALTHY', 'PAUSED', 'DEGRADED', 'UNKNOWN', 'CRITICAL']
    for (const cls of classifications) {
      mockExec.mock.resetCalls()
      mockExec.mock.mockImplementation((cmd, args) => {
        if (args[0]?.includes('swarm-health-summary')) {
          return { stdout: JSON.stringify(createMockHealthReport({ classification: cls })), stderr: '', status: 0, error: null }
        }
        if (cmd === 'notify-send') {
          return { stdout: '', stderr: '', status: 0, error: null }
        }
        return { stdout: '', stderr: '', status: 0, error: null }
      })

      const result = await deliverHealthSummary({ desktop: true, exec: mockExec })
      assert.strictEqual(result.ok, true)
      assert.strictEqual(result.classification, cls)
      assert.strictEqual(result.payload.urgency, URGENCY_BY_CLASSIFICATION[cls])
    }
  })

  test('delivery result structure is consistent', async () => {
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    const result = await deliverHealthSummary({ desktop: true, dropbox: true, exec: mockExec })

    // Verify all expected fields present
    assert.ok('ok' in result)
    assert.ok('classification' in result)
    assert.ok('observed_at' in result)
    assert.ok('payload' in result)
    assert.ok('collectionError' in result)
    assert.ok('channels' in result)
    assert.ok('desktop' in result.channels)
    assert.ok('dropbox' in result.channels)

    // Verify channel structure
    for (const channel of ['desktop', 'dropbox']) {
      assert.ok('attempted' in result.channels[channel])
      assert.ok('skipped' in result.channels[channel])
      assert.ok('ok' in result.channels[channel])
      assert.ok('warning' in result.channels[channel])
    }
  })

  test('healthArgs defaults to [--json]', async () => {
    mockExec.mock.mockImplementation((cmd, args) => {
      if (args[0]?.includes('swarm-health-summary')) {
        assert.ok(args.includes('--json'))
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({ exec: mockExec })
  })

  test('custom env is passed to exec', async () => {
    const customEnv = { ...process.env, CUSTOM_VAR: 'test-value' }
    let capturedEnv

    mockExec.mock.mockImplementation((cmd, args, opts) => {
      capturedEnv = opts.env
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({ env: customEnv, exec: mockExec })
    assert.strictEqual(capturedEnv.CUSTOM_VAR, 'test-value')
  })

  test('stdio config is correct for health CLI', async () => {
    let capturedStdio

    mockExec.mock.mockImplementation((cmd, args, opts) => {
      capturedStdio = opts.stdio
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({ exec: mockExec })
    assert.deepStrictEqual(capturedStdio, ['ignore', 'pipe', 'pipe'])
  })

  test('encoding is utf8 for health CLI', async () => {
    let capturedEncoding

    mockExec.mock.mockImplementation((cmd, args, opts) => {
      capturedEncoding = opts.encoding
      if (args[0]?.includes('swarm-health-summary')) {
        return { stdout: JSON.stringify(createMockHealthReport()), stderr: '', status: 0, error: null }
      }
      return { stdout: '', stderr: '', status: 0, error: null }
    })

    await deliverHealthSummary({ exec: mockExec })
    assert.strictEqual(capturedEncoding, 'utf8')
  })
})

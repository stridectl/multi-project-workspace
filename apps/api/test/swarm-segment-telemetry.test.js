import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSegmentTelemetry } from '../../../scripts/swarm-segment-telemetry.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-segment-telemetry-'))
  const reports = join(root, 'reports')
  mkdirSync(reports)
  const registry = join(root, 'sessions.json')
  const ledger = join(root, 'pool-calls.jsonl')
  return { root, reports, registry, ledger }
}

test('normalizes relay reports into pool performance events', () => {
  const f = fixture()
  try {
    writeFileSync(join(f.reports, 'relay-pipeline-run-r1-w1-hermes.json'), JSON.stringify({
      pool: 'pool-a', status: 'ok_after_model_retry', finishedAt: '2026-12-01T01:00:00Z',
      elapsedMs: 42000, attemptedModels: [{ status: 'exit_1', failureClass: 'timeout' }, { status: 'ok' }]
    }))
    writeFileSync(f.registry, JSON.stringify({ updatedAt: '2026-12-01T00:00:00Z', sessions: [{ quotaPool: 'pool-a' }] }))
    const data = buildSegmentTelemetry({ reportsDir: f.reports, poolCallsPath: f.ledger, registryPath: f.registry, nowMs: Date.parse('2026-12-01T02:00:00Z') })
    assert.equal(data.events.length, 1)
    assert.equal(data.events[0].status, 'ok')
    assert.equal(data.events[0].retryCount, 1)
    assert.equal(data.events[0].elapsedMs, 42000)
    assert.equal(data.events[0].failureClass, null, 'a recovered attempt must not be counted as a final timeout')
    assert.equal(data.pools[0].shadowOnly, true)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('excludes unleased diagnostic calls and admits only post-report leased ledger rows', () => {
  const f = fixture()
  try {
    writeFileSync(join(f.reports, 'relay-pipeline-run-r1-w1-hermes.json'), JSON.stringify({
      pool: 'pool-a', status: 'ok', finishedAt: '2026-12-01T00:00:00Z', elapsedMs: 1000
    }))
    const rows = [
      { quotaPool: 'pool-a', status: 'ok', atMs: Date.parse('2026-12-01T01:00:00Z'), leaseRunId: 'run-1' },
      { quotaPool: 'pool-a', status: 'exit_1', atMs: Date.parse('2026-12-01T01:01:00Z'), unleasedOperator: true },
      { quotaPool: 'pool-a', status: 'ok', atMs: Date.parse('2026-11-30T23:00:00Z'), leaseRunId: 'run-1' }
    ]
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const data = buildSegmentTelemetry({ reportsDir: f.reports, poolCallsPath: f.ledger, registryPath: f.registry, nowMs: Date.parse('2026-12-01T02:00:00Z') })
    assert.equal(data.events.length, 2)
    assert.equal(data.events[1].source, 'leased-pool-call-ledger')
    assert.equal(data.quality.unleasedOrOperatorRowsExcluded, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('counts malformed and incomplete records without fabricating performance evidence', () => {
  const f = fixture()
  try {
    writeFileSync(join(f.reports, 'relay-pipeline-bad-r1-w1-hermes.json'), '{bad')
    writeFileSync(join(f.reports, 'relay-pipeline-incomplete-r1-w2-hermes.json'), JSON.stringify({ status: 'ok' }))
    writeFileSync(f.registry, JSON.stringify({ sessions: [] }))
    const data = buildSegmentTelemetry({ reportsDir: f.reports, poolCallsPath: f.ledger, registryPath: f.registry, nowMs: Date.parse('2026-12-01T02:00:00Z') })
    assert.equal(data.events.length, 0)
    assert.equal(data.quality.malformedReports, 1)
    assert.equal(data.quality.incompleteReports, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('ignores findings and summary artifacts rather than counting them as execution windows', () => {
  const f = fixture()
  try {
    const base = { pool: 'pool-a', status: 'ok', finishedAt: '2026-12-01T01:00:00Z', elapsedMs: 1000 }
    writeFileSync(join(f.reports, 'relay-pipeline-run-r1-w1-hermes-findings.json'), JSON.stringify(base))
    writeFileSync(join(f.reports, 'relay-pipeline-run-summary.json'), JSON.stringify(base))
    const data = buildSegmentTelemetry({ reportsDir: f.reports, poolCallsPath: f.ledger, registryPath: f.registry, nowMs: Date.parse('2026-12-01T02:00:00Z') })
    assert.equal(data.events.length, 0)
    assert.equal(data.quality.relayReportsAccepted, 0)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('does not read files outside configured evidence paths', () => {
  const f = fixture()
  try {
    writeFileSync(f.registry, JSON.stringify({ updatedAt: '2026-12-01T00:00:00Z', sessions: [{ quotaPool: 'pool-b' }] }))
    const data = buildSegmentTelemetry({ reportsDir: f.reports, poolCallsPath: f.ledger, registryPath: f.registry, nowMs: Date.parse('2026-12-01T02:00:00Z') })
    assert.deepEqual(data.pools.map((p) => p.pool), ['pool-b'])
    assert.equal(data.quality.totalEvents, 0)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

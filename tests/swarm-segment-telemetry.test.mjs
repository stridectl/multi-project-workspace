import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSegmentTelemetry } from '../scripts/swarm-segment-telemetry.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'swarm-segment-telemetry-'));
const write = (dir, name, content) => writeFileSync(join(dir, name), content, 'utf8');
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });
const mkReports = (dir) => { const d = join(dir, 'reports'); mkdirSync(d, { recursive: true }); return d; };

const report = (overrides = {}) => ({
  pool: 'groq-free',
  finishedAt: '2026-12-09T10:00:00Z',
  status: 'ok',
  elapsedMs: 1200,
  attemptedModels: ['model-a', 'model-b'],
  ...overrides
});

describe('swarm-segment-telemetry.mjs / buildSegmentTelemetry', () => {
  test('returns schema-shaped output with empty state', () => {
    const dir = tmp();
    try {
      const out = buildSegmentTelemetry({
        reportsDir: join(dir, 'reports'),
        poolCallsPath: join(dir, 'ledger.jsonl'),
        registryPath: join(dir, 'registry.json'),
        nowMs: 0
      });
      assert.equal(out.schema, 'swarm-segment-telemetry/v1');
      assert.deepEqual(out.pools, []);
      assert.deepEqual(out.events, []);
      assert.equal(out.quality.totalEvents, 0);
      assert.equal(out.quality.relayReportsAccepted, 0);
      assert.equal(out.quality.newestEventAt, null);
      assert.equal(out.quality.reportTimeRange, null);
      assert.equal(out.quality.coverage.fiveHour.events, 0);
    } finally { cleanup(dir); }
  });

  test('converts relay reports into normalized events', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      write(reportsDir, 'relay-pipeline-run-r1-w1-abc.json', JSON.stringify(report()));
      write(reportsDir, 'relay-fix-run-r2-w2-def.json', JSON.stringify(report({ pool: 'local-1.5b', status: 'error', finishedAt: '2026-12-09T11:00:00Z', failureClass: 'quota_exhausted' })));
      write(reportsDir, 'relay-pipeline-run-r3-w3-ghi-findings.json', JSON.stringify({ pool: 'ignored' }));
      write(reportsDir, 'not-a-report.json', JSON.stringify({ pool: 'ignored' }));
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: join(dir, 'ledger.jsonl'), registryPath: join(dir, 'registry.json'), nowMs: 0 });
      assert.equal(out.quality.relayReportsAccepted, 2);
      assert.equal(out.events.length, 2);
      const ok = out.events.find((e) => e.pool === 'groq-free');
      assert.equal(ok.status, 'ok');
      assert.equal(ok.atMs, Date.parse('2026-12-09T10:00:00Z'));
      assert.equal(ok.elapsedMs, 1200);
      assert.equal(ok.retryCount, 1);
      assert.equal(ok.failureClass, null);
      assert.equal(ok.source, 'relay-window-report');
      const err = out.events.find((e) => e.pool === 'local-1.5b');
      assert.equal(err.status, 'error');
      assert.equal(err.failureClass, 'quota_exhausted');
      assert.equal(err.retryCount, 1);
    } finally { cleanup(dir); }
  });

  test('counts malformed and incomplete reports', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      write(reportsDir, 'relay-pipeline-run-r1-w1-abc.json', '{not json');
      write(reportsDir, 'relay-pipeline-run-r2-w2-def.json', JSON.stringify({ pool: 'p', finishedAt: 'bad' }));
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: join(dir, 'ledger.jsonl'), registryPath: join(dir, 'registry.json'), nowMs: 0 });
      assert.equal(out.quality.malformedReports, 1);
      assert.equal(out.quality.incompleteReports, 1);
      assert.equal(out.quality.relayReportsAccepted, 0);
    } finally { cleanup(dir); }
  });

  test('accepts leased ledger rows only after newest report per pool', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      write(reportsDir, 'relay-pipeline-run-r1-w1-abc.json', JSON.stringify(report({ pool: 'groq-free', finishedAt: '2026-12-09T10:00:00Z' })));
      const ledger = join(dir, 'ledger.jsonl');
      write(dir, 'ledger.jsonl', [
        JSON.stringify({ leaseRunId: 'run-1', quotaPool: 'groq-free', atMs: Date.parse('2026-12-09T09:00:00Z'), status: 'ok', taskId: 't1' }),
        JSON.stringify({ leaseRunId: 'run-2', quotaPool: 'groq-free', atMs: Date.parse('2026-12-09T11:00:00Z'), status: 'ok', taskId: 't2' }),
        JSON.stringify({ quotaPool: 'groq-free', atMs: Date.parse('2026-12-09T12:00:00Z'), status: 'ok' }),
        JSON.stringify({ leaseRunId: 'run-3', quotaPool: 'groq-free', unleasedOperator: true, atMs: Date.parse('2026-12-09T13:00:00Z'), status: 'ok' })
      ].join('\n') + '\n');
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: ledger, registryPath: join(dir, 'registry.json'), nowMs: 0 });
      assert.equal(out.quality.leasedLedgerRowsAccepted, 1);
      assert.equal(out.quality.unleasedOrOperatorRowsExcluded, 2);
      assert.equal(out.events.filter((e) => e.source === 'leased-pool-call-ledger').length, 1);
    } finally { cleanup(dir); }
  });

  test('sorts events by atMs across sources', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      write(reportsDir, 'relay-pipeline-run-r1-w1-abc.json', JSON.stringify(report({ finishedAt: '2026-12-09T12:00:00Z' })));
      const ledger = join(dir, 'ledger.jsonl');
      write(dir, 'ledger.jsonl', JSON.stringify({ leaseRunId: 'run-1', quotaPool: 'groq-free', atMs: Date.parse('2026-12-09T10:00:00Z'), status: 'ok' }) + '\n');
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: ledger, registryPath: join(dir, 'registry.json'), nowMs: 0 });
      const times = out.events.map((e) => e.atMs);
      assert.deepEqual(times, [...times].sort((a, b) => a - b));
    } finally { cleanup(dir); }
  });

  test('computes coverage windows and newest event relative to nowMs', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      const now = Date.parse('2026-12-09T12:00:00Z');
      write(reportsDir, 'relay-pipeline-run-r1-w1-abc.json', JSON.stringify(report({ finishedAt: '2026-12-09T11:00:00Z' })));
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: join(dir, 'ledger.jsonl'), registryPath: join(dir, 'registry.json'), nowMs: now });
      assert.equal(out.quality.newestEventAt, new Date(now - 3600000).toISOString());
      assert.equal(out.quality.coverage.fiveHour.events, 1);
      assert.equal(out.quality.coverage.weekly.events, 1);
      assert.deepEqual(out.quality.reportTimeRange, [new Date(now - 3600000).toISOString(), new Date(now - 3600000).toISOString()]);
    } finally { cleanup(dir); }
  });

  test('builds shadow pool roster from registry sessions', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      const sessionsDir = join(dir, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });
      write(sessionsDir, 'swarm-sessions.json', JSON.stringify({ updatedAt: '2026-12-09T08:00:00Z', sessions: [{ quotaPool: 'groq-free' }, { quotaPool: 'local-1.5b' }, {}] }));
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: join(dir, 'ledger.jsonl'), registryPath: join(sessionsDir, 'swarm-sessions.json'), nowMs: 0 });
      assert.deepEqual(out.pools, [
        { pool: 'groq-free', admitted: true, available: true, shadowOnly: true },
        { pool: 'local-1.5b', admitted: true, available: true, shadowOnly: true }
      ]);
      assert.equal(out.quality.poolRosterCount, 2);
      assert.equal(out.quality.registryUpdatedAt, '2026-12-09T08:00:00Z');
    } finally { cleanup(dir); }
  });

  test('marks registry read error without throwing', () => {
    const dir = tmp();
    try {
      const reportsDir = mkReports(dir);
      write(dir, 'registry.json', '{not json');
      const out = buildSegmentTelemetry({ reportsDir, poolCallsPath: join(dir, 'ledger.jsonl'), registryPath: join(dir, 'registry.json'), nowMs: 0 });
      assert.equal(out.quality.registryReadError, true);
      assert.equal(out.pools.length, 0);
    } finally { cleanup(dir); }
  });
});

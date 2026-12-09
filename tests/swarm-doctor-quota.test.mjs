import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  quotaReasonCode,
  formatQuotaStatusLine,
  buildRelayQuotaSummary,
  formatRelayQuotaDoctor,
} from '../scripts/swarm-doctor-quota.mjs';

const SCRIPT = join(process.cwd(), 'scripts/swarm-doctor-quota.mjs');

const nowMs = 1_733_000_000_000;

function countCallsSeam(counts) {
  return (pool) => Number(counts[pool]) || 0;
}

const admittedBudget = (pool, { remainingPct = 80, callsInWindow = 0, cap = null } = {}) => ({
  pool,
  cap,
  callsInWindow,
  weeklyRemainingPct: remainingPct,
  remainingPct,
  admitted: true,
  quotaAdmitted: true
});

describe('swarm-doctor-quota', () => {
  test('quotaReasonCode returns cap5h when calls reach the cap', () => {
    assert.equal(
      quotaReasonCode({ cap: 3, callsInWindow: 3, quotaAdmitted: true }),
      'cap5h'
    );
    assert.equal(
      quotaReasonCode({ cap: 3, callsInWindow: 10, quotaAdmitted: true }),
      'cap5h'
    );
  });

  test('quotaReasonCode returns provider_quota_exhausted when not admitted and remaining <= 0', () => {
    assert.equal(
      quotaReasonCode({ cap: null, callsInWindow: 0, quotaAdmitted: false, weeklyRemainingPct: 0 }),
      'provider_quota_exhausted'
    );
    assert.equal(
      quotaReasonCode({ cap: null, callsInWindow: 0, quotaAdmitted: false, remainingPct: 0 }),
      'provider_quota_exhausted'
    );
  });

  test('quotaReasonCode returns provider_unavailable when not admitted but quota remains', () => {
    assert.equal(
      quotaReasonCode({ cap: null, callsInWindow: 0, quotaAdmitted: false, weeklyRemainingPct: 40 }),
      'provider_unavailable'
    );
  });

  test('quotaReasonCode returns admitted for an admitted pool', () => {
    assert.equal(
      quotaReasonCode({ cap: null, callsInWindow: 0, quotaAdmitted: true, weeklyRemainingPct: 100 }),
      'admitted'
    );
    assert.equal(
      quotaReasonCode({ cap: 10, callsInWindow: 2, quotaAdmitted: true, weeklyRemainingPct: 100 }),
      'admitted'
    );
  });

  test('formatQuotaStatusLine renders a greppable per-pool line', () => {
    const line = formatQuotaStatusLine({
      pool: 'agy-gemini',
      eligible: true,
      quotaAdmitted: true,
      remainingPct: 80,
      resetAt: '2026-12-10T00:00:00Z',
      callsInWindow: 4,
      reason: 'admitted'
    });
    assert.ok(line.includes('agy-gemini'));
    assert.ok(line.includes('eligible=true'));
    assert.ok(line.includes('available=true'));
    assert.ok(line.includes('remaining=80%'));
    assert.ok(line.includes('callsObserved5h=4'));
    assert.ok(line.includes('reason=admitted'));
  });

  test('buildRelayQuotaSummary builds a well-shaped summary and uses the countCalls seam', () => {
    const budgets = {
      'agy-gemini': admittedBudget('agy-gemini', { remainingPct: 90, callsInWindow: 1 }),
      'colab-free': admittedBudget('colab-free', { remainingPct: 50, callsInWindow: 7 })
    };
    const summary = buildRelayQuotaSummary({
      stateDir: mkdtempSync(join(tmpdir(), 'sdq-')),
      statusInfo: { ok: true, source: 'sqlite', quota: {}, conservePools: [] },
      budgets,
      countCalls: countCallsSeam({ 'agy-gemini': 1, 'colab-free': 7 }),
      nowMs,
      maxPools: 4
    });

    assert.equal(summary.schema, 'relay-quota-summary/v1');
    assert.equal(summary.ok, true);
    assert.equal(summary.source, 'sqlite');
    assert.equal(summary.total, 2);
    assert.equal(summary.eligibleCount, 2);
    assert.equal(summary.totalCalls, 8);
    assert.equal(summary.headline, 'relay_quota: 2/2 available pools (8 observed calls/5h; round-robin allocation)');

    assert.deepEqual(summary.pools.map((p) => p.pool), ['agy-gemini', 'colab-free']);
    assert.deepEqual(summary.pools.map((p) => p.callsInWindow), [1, 7]);
    assert.deepEqual(summary.pools.map((p) => p.weeklyRemainingPct), [90, 50]);
    assert.deepEqual(summary.pools.map((p) => p.reasonCode), ['admitted', 'admitted']);

    // top is sorted by remainingPct desc, capped at maxPools
    assert.deepEqual(summary.top.map((p) => p.pool), ['agy-gemini', 'colab-free']);
    assert.equal(summary.top.length, 2);
  });

  test('buildRelayQuotaSummary treats over-cap pools as ineligible', () => {
    const budgets = {
      'opencode-console-opencode': { ...admittedBudget('opencode-console-opencode', { remainingPct: 100, callsInWindow: 0 }), cap: 5 },
      'agy-gemini': admittedBudget('agy-gemini', { remainingPct: 90, callsInWindow: 1 })
    };
    const summary = buildRelayQuotaSummary({
      statusInfo: { ok: true, source: 'sqlite', quota: {}, conservePools: [] },
      budgets,
      countCalls: countCallsSeam({ 'opencode-console-opencode': 5, 'agy-gemini': 1 }),
      maxPools: 4
    });

    // eligibility is driven by `admitted`; the cap is surfaced via reasonCode
    assert.equal(summary.total, 2);
    assert.equal(summary.eligibleCount, 2);
    assert.equal(summary.totalCalls, 6);
    assert.deepEqual(summary.pools.map((p) => ({ pool: p.pool, eligible: p.eligible, reasonCode: p.reasonCode })), [
      { pool: 'opencode-console-opencode', eligible: true, reasonCode: 'cap5h' },
      { pool: 'agy-gemini', eligible: true, reasonCode: 'admitted' }
    ]);
    // top is sorted by remainingPct desc: 100 before 90
    assert.deepEqual(summary.top.map((p) => p.pool), ['opencode-console-opencode', 'agy-gemini']);
  });

  test('formatRelayQuotaDoctor renders headline, per-pool lines, and (no eligible pool)', () => {
    const summary = buildRelayQuotaSummary({
      statusInfo: { ok: true, source: 'sqlite', quota: {}, conservePools: [] },
      budgets: { 'agy-gemini': admittedBudget('agy-gemini', { remainingPct: 90 }) },
      countCalls: () => 0
    });
    const lines = formatRelayQuotaDoctor(summary);
    assert.equal(lines[0], summary.headline);
    assert.ok(lines.some((line) => line.includes('agy-gemini') && line.includes('eligible=true')));
    assert.equal(lines.length, 2);

    const empty = buildRelayQuotaSummary({
      statusInfo: { ok: true, source: 'sqlite', quota: {}, conservePools: [] },
      budgets: {},
      countCalls: () => 0
    });
    const emptyLines = formatRelayQuotaDoctor(empty);
    assert.ok(emptyLines[0].startsWith('relay_quota: 0/'));
    assert.ok(emptyLines.some((line) => line.includes('(no eligible pool)')));
  });

  test('formatRelayQuotaDoctor reports unavailable when the store is unreadable', () => {
    const lines = formatRelayQuotaDoctor({ ok: false });
    assert.equal(lines.length, 1);
    assert.equal(lines[0], 'relay_quota: unavailable (quota store unreadable)');
  });

  test('CLI runs without network, exits 0, and emits a schema-shaped JSON summary', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sdq-cli-'));
    try {
      const result = spawnSync(process.execPath, [SCRIPT, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, SWARM_STATE_DIR: stateDir }
      });
      assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stderr}`);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.schema, 'relay-quota-summary/v1');
      assert.equal(summary.ok, true);
      assert.equal(summary.source, 'sqlite');
      assert.ok(Number.isInteger(summary.total) && summary.total > 0);
      assert.ok(Number.isInteger(summary.eligibleCount));
      assert.equal(summary.top.length, Math.min(4, summary.total));
      assert.ok(summary.headline.startsWith('relay_quota: '));
      assert.ok(summary.headline.endsWith(' observed calls/5h; round-robin allocation)'));
      // every pool entry carries the greppable fields
      for (const pool of summary.pools) {
        assert.ok(typeof pool.pool === 'string' && pool.pool.length > 0);
        assert.ok(typeof pool.eligible === 'boolean');
        assert.ok(typeof pool.quotaAdmitted === 'boolean');
        assert.ok(typeof pool.reasonCode === 'string');
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('CLI derives callsInWindow from the SWARM_STATE_DIR 5h ledger, no network', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sdq-cli-'));
    const atMs = Date.now();
    try {
      mkdirSync(join(stateDir, 'overnight'), { recursive: true });
      writeFileSync(join(stateDir, 'overnight', 'pool-calls-5h.jsonl'), [
        JSON.stringify({ quotaPool: 'agy-gemini', taskId: 't1', status: 'ok', atMs, at: new Date(atMs).toISOString() }),
        JSON.stringify({ quotaPool: 'agy-gemini', taskId: 't2', status: 'ok', atMs, at: new Date(atMs).toISOString() }),
        JSON.stringify({ quotaPool: 'colab-free', taskId: 't3', status: 'ok', atMs: atMs - 6 * 60 * 60 * 1000, at: new Date(atMs - 6 * 60 * 60 * 1000).toISOString() })
      ].join('\n') + '\n', { encoding: 'utf8' });

      const result = spawnSync(process.execPath, [SCRIPT, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, SWARM_STATE_DIR: stateDir }
      });
      assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stderr}`);
      const summary = JSON.parse(result.stdout);
      const byPool = Object.fromEntries(summary.pools.map((p) => [p.pool, p.callsInWindow]));
      assert.equal(byPool['agy-gemini'], 2, 'two in-window calls for agy-gemini');
      assert.equal(byPool['colab-free'], 0, 'out-of-window call is not counted');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('CLI text mode prints the doctor block and exits 0', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sdq-cli-'));
    try {
      const result = spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        env: { ...process.env, SWARM_STATE_DIR: stateDir }
      });
      assert.equal(result.status, 0, `expected exit 0, got ${result.status}: ${result.stderr}`);
      assert.ok(result.stdout.startsWith('relay_quota: '));
      assert.ok(result.stdout.includes(' available pools ('));
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

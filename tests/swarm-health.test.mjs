import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  statePaths,
  resolveStateRoot,
  resolveStateLayout,
  statePath,
  legacyCounterpartForCanonical,
  bootstrapDirsForLayout,
  DEFAULT_STATE_ROOT
} from '../scripts/swarm-state-paths.mjs';

import { computeHealthRollup, readJsonl } from '../apps/api/src/toolchain/dispatch/health-rollup.js';

const SCRIPT = join(process.cwd(), 'scripts/swarm-health.mjs');
const NOW_MS = 1_733_000_000_000;
const WINDOW_START = NOW_MS - 5 * 60 * 60 * 1000;

function tempDir(prefix = 'swarm-health-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

describe('swarm-state-paths (state roots used by swarm-health)', () => {
  test('statePaths defaults to DEFAULT_STATE_ROOT with no env', () => {
    const paths = statePaths({});
    assert.equal(paths.root, DEFAULT_STATE_ROOT);
    assert.equal(paths.layout, 'legacy');
    assert.equal(paths.activeRoot, join(DEFAULT_STATE_ROOT, 'active'));
    assert.equal(paths.ledgerRoot, join(DEFAULT_STATE_ROOT, 'ledger'));
  });

  test('SWARM_STATE_DIR overrides the default root', () => {
    const root = tempDir();
    try {
      const paths = statePaths({ SWARM_STATE_DIR: root });
      assert.equal(paths.root, root);
      assert.equal(paths.layout, 'legacy');
      assert.equal(paths.activeRoot, join(root, 'active'));
      assert.equal(paths.ledgerRoot, join(root, 'ledger'));
      assert.equal(paths.queueDir, join(root, 'queue'));
      assert.equal(paths.casesDir, join(root, 'queue/cases'));
      assert.equal(paths.queueActiveDir, join(root, 'queue/active'));
      assert.equal(paths.overnightDir, join(root, 'overnight'));
      assert.equal(paths.sessionsDir, join(root, 'sessions'));
      assert.equal(paths.lessonsDir, join(root, 'lessons'));
      assert.equal(paths.reportsDir, join(root, 'reports'));
      assert.equal(paths.ringStatePath, join(root, 'relay/ring-state.json'));
      assert.equal(paths.checkpointLedgerPath, join(root, 'repo-checkpoints/checkpoint-ledger.jsonl'));
      assert.equal(paths.lifecycleTransitionsPath, join(root, 'lifecycle-transitions.jsonl'));
      assert.equal(paths.poolCallsPath, join(root, 'overnight/pool-calls-5h.jsonl'));
      assert.equal(paths.quarantineDir, join(root, 'quarantine'));
      // orchestrator lock lives at root level in legacy layout
      assert.equal(paths.orchestratorLockDir, root);
      assert.equal(paths.orchestratorLockPath, join(root, 'orchestrator.lock.json'));
    } finally {
      cleanup(root);
    }
  });

  test('SWARM_STATE_ROOT is honoured when SWARM_STATE_DIR is absent', () => {
    const root = tempDir();
    try {
      const paths = statePaths({ SWARM_STATE_ROOT: root });
      assert.equal(paths.root, root);
      assert.equal(paths.stateRoot === undefined, true); // stateRoot is computed by the rollup, not paths
    } finally {
      cleanup(root);
    }
  });

  test('SWARM_STATE_DIR takes precedence over SWARM_STATE_ROOT', () => {
    const dir = tempDir('dir-');
    const root = tempDir('root-');
    try {
      const paths = statePaths({ SWARM_STATE_DIR: dir, SWARM_STATE_ROOT: root });
      assert.equal(paths.root, dir);
    } finally {
      cleanup(dir);
      cleanup(root);
    }
  });

  test('falsy SWARM_STATE_DIR falls back to SWARM_STATE_ROOT then the default root', () => {
    assert.equal(resolveStateRoot({ SWARM_STATE_DIR: '' }), DEFAULT_STATE_ROOT);
    assert.equal(
      resolveStateRoot({ SWARM_STATE_DIR: undefined, SWARM_STATE_ROOT: '' }),
      DEFAULT_STATE_ROOT
    );
    const root = tempDir();
    try {
      assert.equal(
        resolveStateRoot({ SWARM_STATE_DIR: undefined, SWARM_STATE_ROOT: root }),
        root
      );
    } finally {
      cleanup(root);
    }
  });

  test('whitespace-only SWARM_STATE_DIR throws state_root_invalid', () => {
    assert.throws(() => resolveStateRoot({ SWARM_STATE_DIR: '   ' }), /state_root_invalid/);
  });

  test('resolveStateLayout defaults to legacy, accepts canonical (case-insensitive)', () => {
    assert.equal(resolveStateLayout({}), 'legacy');
    assert.equal(resolveStateLayout({ SWARM_STATE_LAYOUT: 'canonical' }), 'canonical');
    assert.equal(resolveStateLayout({ SWARM_STATE_LAYOUT: 'Canonical ' }), 'canonical');
  });

  test('resolveStateLayout rejects unknown layouts', () => {
    assert.throws(() => resolveStateLayout({ SWARM_STATE_LAYOUT: 'bogus' }), /state_layout_invalid:bogus/);
  });

  test('statePaths canonical layout derives active/ prefixed paths', () => {
    const root = tempDir();
    try {
      const paths = statePaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') });
      assert.equal(paths.root, root);
      assert.equal(paths.layout, 'canonical');
      assert.equal(paths.queueDir, join(root, 'active/queue'));
      assert.equal(paths.casesDir, join(root, 'active/queue/cases'));
      assert.equal(paths.queueActiveDir, join(root, 'active/queue/active'));
      assert.equal(paths.overnightDir, join(root, 'active/overnight'));
      assert.equal(paths.sessionsDir, join(root, 'active/sessions'));
      assert.equal(paths.lessonsDir, join(root, 'active/lessons'));
      assert.equal(paths.ringStatePath, join(root, 'active/relay/ring-state.json'));
      assert.equal(paths.checkpointLedgerPath, join(root, 'active/repo-checkpoints/checkpoint-ledger.jsonl'));
      assert.equal(paths.lifecycleTransitionsPath, join(root, 'ledger/lifecycle-transitions.jsonl'));
      assert.equal(paths.poolCallsPath, join(root, 'ledger/overnight/pool-calls-5h.jsonl'));
      assert.equal(paths.quarantineDir, join(root, 'quarantine'));
      // orchestrator lock moves under ledger in canonical layout
      assert.equal(paths.orchestratorLockDir, join(root, 'ledger'));
      assert.equal(paths.orchestratorLockPath, join(root, 'ledger/orchestrator.lock.json'));
      assert.equal(paths.quotaLedgerDir, join(root, 'ledger/overnight'));
    } finally {
      cleanup(root);
    }
  });

  test('statePath joins segments onto the resolved root', () => {
    const root = tempDir();
    try {
      assert.equal(statePath({ SWARM_STATE_DIR: root }, 'relay', 'ring-state.json'), join(root, 'relay', 'ring-state.json'));
      assert.equal(statePath({ SWARM_STATE_DIR: root }, 'a', 'b', 'c.json'), join(root, 'a', 'b', 'c.json'));
    } finally {
      cleanup(root);
    }
  });

  test('legacyCounterpartForCanonical maps known canonical prefixes', () => {
    assert.equal(legacyCounterpartForCanonical('active/sessions/swarm-sessions.json'), 'sessions/swarm-sessions.json');
    assert.equal(legacyCounterpartForCanonical('active/queue/active/x'), 'queue/active/x');
    assert.equal(legacyCounterpartForCanonical('ledger/STOP_SWARM'), 'overnight/STOP_SWARM');
    assert.equal(legacyCounterpartForCanonical('ledger/lifecycle-transitions.jsonl'), 'lifecycle-transitions.jsonl');
    assert.equal(legacyCounterpartForCanonical('ledger/orchestrator.lock.json'), 'orchestrator.lock.json');
  });

  test('legacyCounterpartForCanonical rejects empty and invalid paths', () => {
    assert.throws(() => legacyCounterpartForCanonical(''), /canonical_path_required/);
    assert.throws(() => legacyCounterpartForCanonical('   '), /canonical_path_required/);
    assert.throws(() => legacyCounterpartForCanonical('active/sessions/'), /canonical_path_invalid/);
    assert.throws(() => legacyCounterpartForCanonical('active/queue/active/../x'), /canonical_path_invalid/);
    assert.throws(() => legacyCounterpartForCanonical('ledger/evil/../x'), /canonical_path_invalid/);
    assert.throws(() => legacyCounterpartForCanonical('ledger/other.json'), /canonical_namespace_not_allowlisted/);
    assert.throws(() => legacyCounterpartForCanonical('registries/jobs/x'), /canonical_namespace_not_allowlisted/);
  });

  test('bootstrapDirsForLayout returns legacy dirs by default', () => {
    const dirs = bootstrapDirsForLayout({});
    assert.ok(Array.isArray(dirs));
    assert.ok(dirs.includes('registries/jobs'));
    assert.ok(dirs.includes('queue/cases'));
    assert.ok(dirs.includes('queue/active'));
    assert.ok(dirs.includes('discoveries'));
  });

  test('bootstrapDirsForLayout canonical returns active/ prefixed dirs', () => {
    const dirs = bootstrapDirsForLayout({ SWARM_STATE_LAYOUT: 'canonical' });
    assert.ok(dirs.includes('active/queue/cases'));
    assert.ok(dirs.includes('active/queue/active'));
    assert.ok(dirs.includes('intake/plans'));
    assert.ok(dirs.includes('intake/seeds'));
    assert.ok(!dirs.includes('queue/cases'));
    assert.ok(!dirs.includes('overnight'));
  });
});

describe('readJsonl', () => {
  test('missing file returns not-present, no rows', () => {
    const root = tempDir();
    try {
      const out = readJsonl(join(root, 'missing.jsonl'));
      assert.deepEqual(out, { rows: [], present: false, malformedLinesSkipped: 0 });
    } finally {
      cleanup(root);
    }
  });

  test('empty file is present with zero rows', () => {
    const root = tempDir();
    const f = join(root, 'empty.jsonl');
    try {
      writeFileSync(f, '');
      const out = readJsonl(f);
      assert.deepEqual(out, { rows: [], present: true, malformedLinesSkipped: 0 });
    } finally {
      cleanup(root);
    }
  });

  test('blank lines are skipped and malformed lines are counted, never fatal', () => {
    const root = tempDir();
    const f = join(root, 'mixed.jsonl');
    try {
      writeFileSync(f, ['{ "event": "a" }', '', '   ', 'not json at all', '{ "event": "b" }', '{broken'].join('\n'));
      const out = readJsonl(f);
      assert.equal(out.present, true);
      assert.equal(out.rows.length, 2);
      assert.equal(out.malformedLinesSkipped, 2);
    } finally {
      cleanup(root);
    }
  });

  test('unreadable file returns present with unreadable flag', () => {
    const root = tempDir();
    const f = join(root, 'unreadable.jsonl');
    try {
      writeFileSync(f, '{ "event": "a" }');
      const out = readJsonl(f, () => true, () => { throw new Error('permission denied'); });
      assert.equal(out.present, true);
      assert.equal(out.unreadable, true);
      assert.deepEqual(out.rows, []);
      assert.equal(out.malformedLinesSkipped, 0);
    } finally {
      cleanup(root);
    }
  });

  test('custom existsFn and readFn are honoured', () => {
    const out = readJsonl('/does-not-matter.jsonl', () => true, () => '{"event":"x"}\nbad\n{"event":"y"}');
    assert.equal(out.present, true);
    assert.equal(out.rows.length, 2);
    assert.equal(out.malformedLinesSkipped, 1);
    assert.deepEqual(out.rows.map((r) => r.event), ['x', 'y']);
  });
});

describe('computeHealthRollup', () => {
  test('throws state_paths_required when paths is missing', () => {
    assert.throws(() => computeHealthRollup({}), /state_paths_required/);
    assert.throws(() => computeHealthRollup(), /state_paths_required/);
    assert.throws(() => computeHealthRollup({ paths: null }), /state_paths_required/);
    assert.throws(() => computeHealthRollup({ paths: undefined }), /state_paths_required/);
  });

  test('empty state dir yields an all-missing, read-only rollup', () => {
    const root = tempDir();
    try {
      const paths = statePaths({ SWARM_STATE_DIR: root });
      const report = computeHealthRollup({ paths, nowMs: NOW_MS });
      assert.equal(report.schema, 'swarm-health-rollup/v1');
      assert.equal(report.readOnly, true);
      assert.equal(report.stateRoot, root);
      assert.equal(report.generatedAt, new Date(NOW_MS).toISOString());
      assert.deepEqual(report.sources.checkpointLedger, {
        present: false,
        rows: 0,
        malformedLinesSkipped: 0
      });
      assert.deepEqual(report.sources.lifecycleTransitions, {
        present: false,
        rows: 0,
        malformedLinesSkipped: 0
      });
      assert.deepEqual(report.sources.poolCalls, {
        present: false,
        rows: 0,
        malformedLinesSkipped: 0
      });
      assert.deepEqual(report.sources.ringState, { present: false, malformed: false });
      assert.equal(report.ring, null);
      assert.deepEqual(report.delivery, {
        commitsPushed: 0,
        filesProtected: 0,
        quotaTurnsSaved: 0,
        hallucinationsCaught: 0,
        singleFileUndos: 0,
        withGateProvenance: 0,
        gateProvenanceRate: null
      });
      assert.deepEqual(report.splitBrain, {
        deadLeasesReclaimed: 0,
        circuitBreakerDemotions: 0,
        dirtyTreesQuarantined: 0,
        replanLoops: 0,
        rebuildLoops: 0,
        leaseContentionsBlocked: null,
        casConflictsPrevented: null,
        stalePlansBlocked: null,
        discoverDuplicatesDeduped: null,
        notInstrumented: ['leaseContentionsBlocked', 'stalePlansBlocked', 'discoverDuplicatesDeduped']
      });
      assert.deepEqual(report.pools, {
        windowMs: 5 * 60 * 60 * 1000,
        byPool: {},
        geminiModelDistribution: {}
      });
    } finally {
      cleanup(root);
    }
  });

  test('delivery counters aggregate checkpoint ledger rows and tolerate malformed lines', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'repo-checkpoints'), { recursive: true });
      writeFileSync(join(root, 'repo-checkpoints', 'checkpoint-ledger.jsonl'), [
        JSON.stringify({ pushed: true, commitSha: 'abc1', filesCount: 3, quotaTurnsSaved: 5, hallucinationsCaught: 2, verdictArtifactPath: '/a/artifact' }),
        JSON.stringify({ pushed: false, commitSha: 'sha2', backupsCount: 4, gateSource: 'preflight' }),
        JSON.stringify({ pushed: true, commitSha: null, filesCount: 1 }),
        'not json at all',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'lifecycle-transitions.jsonl'), [
        JSON.stringify({ action: 'undone_single_file' }),
        JSON.stringify({ action: 'undone_single_file' }),
        JSON.stringify({ event: 'lease_reclaimed' }),
        JSON.stringify({ event: 'demoted_to_case' }),
        JSON.stringify({ event: 'plan_replan' }),
        JSON.stringify({ event: 'build_rebuild' }),
        JSON.stringify({ event: 'orchestrator_lock_held' }),
        JSON.stringify({ event: 'pool_call_rejected' }),
        JSON.stringify({ event: 'stale_plan_revision' }),
        JSON.stringify({ event: 'duplicate_fingerprint' }),
        '{bad',
      ].join('\n'));

      const paths = statePaths({ SWARM_STATE_DIR: root });
      const report = computeHealthRollup({ paths, nowMs: NOW_MS });

      assert.deepEqual(report.sources.checkpointLedger, { present: true, rows: 3, malformedLinesSkipped: 1 });
      assert.deepEqual(report.sources.lifecycleTransitions, { present: true, rows: 10, malformedLinesSkipped: 1 });
      assert.deepEqual(report.delivery, {
        commitsPushed: 3,
        filesProtected: 8,
        quotaTurnsSaved: 5,
        hallucinationsCaught: 2,
        singleFileUndos: 2,
        withGateProvenance: 2,
        gateProvenanceRate: 66.7
      });
      assert.deepEqual(report.splitBrain, {
        deadLeasesReclaimed: 1,
        circuitBreakerDemotions: 1,
        dirtyTreesQuarantined: 0,
        replanLoops: 1,
        rebuildLoops: 1,
        leaseContentionsBlocked: 1,
        casConflictsPrevented: 1,
        stalePlansBlocked: 1,
        discoverDuplicatesDeduped: 1,
        notInstrumented: []
      });
    } finally {
      cleanup(root);
    }
  });

  test('gateProvenanceRate is null when nothing was pushed', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'repo-checkpoints'), { recursive: true });
      writeFileSync(join(root, 'repo-checkpoints', 'checkpoint-ledger.jsonl'), [
        JSON.stringify({ pushed: false, filesCount: 1 }),
        JSON.stringify({ pushed: false, commitSha: '', filesCount: 1 }),
      ].join('\n'));
      const report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.equal(report.delivery.commitsPushed, 0);
      assert.equal(report.delivery.gateProvenanceRate, null);
    } finally {
      cleanup(root);
    }
  });

  test('ring state is reported when present, null when absent, malformed when invalid JSON', () => {
    const root = tempDir();
    try {
      // absent
      let report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.equal(report.ring, null);
      assert.deepEqual(report.sources.ringState, { present: false, malformed: false });

      // present
      mkdirSync(join(root, 'relay'), { recursive: true });
      writeFileSync(join(root, 'relay', 'ring-state.json'), JSON.stringify({
        runId: 'run-42', generation: 7, round: 1, window: 2,
        activeSlot: 'a', mode: 'drift', updatedAt: '2024-01-01T00:00:00Z'
      }));
      report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.deepEqual(report.ring, {
        runId: 'run-42', generation: 7, round: 1, window: 2,
        activeSlot: 'a', mode: 'drift', updatedAt: '2024-01-01T00:00:00Z'
      });
      assert.deepEqual(report.sources.ringState, { present: true, malformed: false });

      // malformed JSON
      writeFileSync(join(root, 'relay', 'ring-state.json'), '{ not json');
      report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.equal(report.ring, null);
      assert.deepEqual(report.sources.ringState, { present: true, malformed: true });
    } finally {
      cleanup(root);
    }
  });

  test('pool calls are bucketed per-pool over the rolling 5h window', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'overnight'), { recursive: true });
      writeFileSync(join(root, 'overnight', 'pool-calls-5h.jsonl'), [
        JSON.stringify({ atMs: WINDOW_START + 1000, quotaPool: 'colab', status: 'ok', model: 'gemini-2.5-pro' }),
        JSON.stringify({ atMs: WINDOW_START + 2000, quotaPool: 'colab', status: 'failover_rotation' }),
        JSON.stringify({ atMs: WINDOW_START + 3000, quotaPool: 'kaggle', status: 'error', primaryModel: 'codey' }),
        JSON.stringify({ atMs: WINDOW_START - 5000, quotaPool: 'colab', status: 'ok' }),        // outside window
        JSON.stringify({ atMs: NaN, quotaPool: 'colab', status: 'ok' }),                        // not finite
        JSON.stringify({ atMs: WINDOW_START + 4000, quotaPool: 'colab', status: 'ok_retry', model: 'gemini-2.5-flash' }),
        JSON.stringify({ quotaPool: 'colab', status: 'ok', model: 'should-be-excluded' }),      // no atMs
        JSON.stringify({ atMs: WINDOW_START + 100, quotaPool: 'unknown', status: 'weird' }),    // missing pool -> 'unknown', other
      ].join('\n'));

      const report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.deepEqual(report.pools.byPool, {
        colab: { calls: 3, ok: 2, failover: 1, other: 0 },
        kaggle: { calls: 1, ok: 0, failover: 0, other: 1 },
        unknown: { calls: 1, ok: 0, failover: 0, other: 1 }
      });
      assert.deepEqual(report.pools.geminiModelDistribution, {
        'gemini-2.5-pro': 1,
        'gemini-2.5-flash': 1
      });
      assert.equal(report.sources.poolCalls.rows, 8);
    } finally {
      cleanup(root);
    }
  });

  test('nowMs controls the rolling 5h window boundary (lower bound only)', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'overnight'), { recursive: true });
      const olderThanWindow = WINDOW_START - 5 * 60 * 60 * 1000 - 1000; // outside every tested window
      const atWindowStart = WINDOW_START;                                // inside when nowMs === WINDOW_START
      writeFileSync(join(root, 'overnight', 'pool-calls-5h.jsonl'), [
        JSON.stringify({ atMs: olderThanWindow, quotaPool: 'colab', status: 'ok' }),
        JSON.stringify({ atMs: atWindowStart, quotaPool: 'colab', status: 'ok' }),
      ].join('\n'));

      const reportA = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: WINDOW_START });
      // windowStart === WINDOW_START - 5h: atWindowStart is inside, olderThanWindow is outside
      assert.equal(reportA.pools.byPool.colab.calls, 1);

      const reportB = computeHealthRollup({
        paths: statePaths({ SWARM_STATE_DIR: root }),
        nowMs: WINDOW_START - 5 * 60 * 60 * 1000 - 100
      });
      // windowStart shifts earlier: both rows fall inside the window
      assert.equal(reportB.pools.byPool.colab.calls, 2);
    } finally {
      cleanup(root);
    }
  });

  test('quarantine snapshots are counted from both quarantine locations', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, 'repo-checkpoints', 'quarantine', 'stamp1'), { recursive: true });
      mkdirSync(join(root, 'quarantine', 'stamp2'), { recursive: true });
      writeFileSync(join(root, 'repo-checkpoints', 'quarantine', 'stamp1', 'a.json'), '{}');
      writeFileSync(join(root, 'repo-checkpoints', 'quarantine', 'stamp1', 'b.json'), '{}');
      // every entry inside a stamp dir is counted, including nested files
      writeFileSync(join(root, 'repo-checkpoints', 'quarantine', 'stamp1', 'nested.jsonl'), '{}');
      writeFileSync(join(root, 'quarantine', 'stamp2', 'c.json'), '{}');

      const report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.equal(report.splitBrain.dirtyTreesQuarantined, 4);
    } finally {
      cleanup(root);
    }
  });

  test('notInstrumented list appears when lifecycle transitions source is missing', () => {
    const root = tempDir();
    try {
      const report = computeHealthRollup({ paths: statePaths({ SWARM_STATE_DIR: root }), nowMs: NOW_MS });
      assert.deepEqual(report.splitBrain.notInstrumented, [
        'leaseContentionsBlocked',
        'stalePlansBlocked',
        'discoverDuplicatesDeduped'
      ]);
      assert.equal(report.splitBrain.leaseContentionsBlocked, null);
      assert.equal(report.splitBrain.casConflictsPrevented, null);
      assert.equal(report.splitBrain.stalePlansBlocked, null);
      assert.equal(report.splitBrain.discoverDuplicatesDeduped, null);
    } finally {
      cleanup(root);
    }
  });

  test('custom fs injectors are honoured (unreadable ledger tolerated)', () => {
    const paths = statePaths({ SWARM_STATE_DIR: tempDir() });
    try {
      const report = computeHealthRollup({
        paths,
        nowMs: NOW_MS,
        existsFn: () => true,
        readFn: () => { throw new Error('eio'); },
        readdirFn: () => { throw new Error('eio'); }
      });
      assert.equal(report.sources.checkpointLedger.present, true);
      assert.equal(report.sources.checkpointLedger.rows, 0);
      assert.equal(report.sources.checkpointLedger.malformedLinesSkipped, 0);
      assert.equal(report.splitBrain.dirtyTreesQuarantined, 0);
      assert.equal(report.readOnly, true);
    } finally {
      cleanup(paths.root);
    }
  });
});

describe('swarm-health.mjs CLI (end-to-end, read-only)', () => {
  test('--json emits a v1 rollup for an empty temp state dir', () => {
    const root = tempDir();
    try {
      const res = spawnSync(process.execPath, [SCRIPT, '--json'], {
        env: { ...process.env, SWARM_STATE_DIR: root },
        encoding: 'utf8'
      });
      assert.equal(res.status, 0);
      const report = JSON.parse(res.stdout);
      assert.equal(report.schema, 'swarm-health-rollup/v1');
      assert.equal(report.readOnly, true);
      assert.equal(report.stateRoot, root);
    } finally {
      cleanup(root);
    }
  });

  test('human mode prints the read-only health header', () => {
    const root = tempDir();
    try {
      const res = spawnSync(process.execPath, [SCRIPT], {
        env: { ...process.env, SWARM_STATE_DIR: root },
        encoding: 'utf8'
      });
      assert.equal(res.status, 0);
      assert.match(res.stdout, /swarm health \(read-only\)/);
      assert.match(res.stdout, /stateRoot=/);
    } finally {
      cleanup(root);
    }
  });
});

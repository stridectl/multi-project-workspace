import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  segmentForTimestamp,
  evaluateShadowEvent,
  summarizeShadowEvents
} from '../scripts/swarm-segment-shadow-observer.mjs';
import { ROUND_DURATION_MS, SEGMENT_COUNT, SEGMENT_DURATION_MS } from '../scripts/swarm-segment-scheduler.mjs';

describe('swarm-segment-shadow-observer.mjs', () => {
  let tempDir;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'shadow-observer-test-'));
  });

  after(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('segmentForTimestamp', () => {
    const roundStartMs = 1000000000000; // Fixed timestamp for testing

    test('returns null for timestamp before round start', () => {
      const result = segmentForTimestamp(roundStartMs - 1000, roundStartMs);
      assert.equal(result, null);
    });

    test('returns null for timestamp after round duration', () => {
      const result = segmentForTimestamp(roundStartMs + ROUND_DURATION_MS + 1000, roundStartMs);
      assert.equal(result, null);
    });

    test('returns null for non-finite timestamp', () => {
      assert.equal(segmentForTimestamp(NaN, roundStartMs), null);
      assert.equal(segmentForTimestamp(Infinity, roundStartMs), null);
      assert.equal(segmentForTimestamp('invalid', roundStartMs), null);
    });

    test('returns segment 1 for first segment window', () => {
      const result = segmentForTimestamp(roundStartMs + 1000, roundStartMs);
      assert.deepEqual(result, { kind: 'segment', segment: 1 });
    });

    test('returns segment 2 for second segment window', () => {
      const result = segmentForTimestamp(roundStartMs + SEGMENT_DURATION_MS + 1000, roundStartMs);
      assert.deepEqual(result, { kind: 'segment', segment: 2 });
    });

    test('returns segment 3 for third segment window', () => {
      const result = segmentForTimestamp(roundStartMs + 2 * SEGMENT_DURATION_MS + 1000, roundStartMs);
      assert.deepEqual(result, { kind: 'segment', segment: 3 });
    });

    test('returns segment 4 for fourth segment window', () => {
      const result = segmentForTimestamp(roundStartMs + 3 * SEGMENT_DURATION_MS + 1000, roundStartMs);
      assert.deepEqual(result, { kind: 'segment', segment: 4 });
    });

    test('returns reserve for reserve window', () => {
      const activeMs = SEGMENT_COUNT * SEGMENT_DURATION_MS;
      const result = segmentForTimestamp(roundStartMs + activeMs + 1000, roundStartMs);
      assert.deepEqual(result, { kind: 'reserve', segment: null });
    });

    test('returns reserve at exact reserve boundary', () => {
      const activeMs = SEGMENT_COUNT * SEGMENT_DURATION_MS;
      const result = segmentForTimestamp(roundStartMs + activeMs, roundStartMs);
      assert.deepEqual(result, { kind: 'reserve', segment: null });
    });

    test('handles boundary between segments correctly', () => {
      // Exact boundary between segment 1 and 2
      const result = segmentForTimestamp(roundStartMs + SEGMENT_DURATION_MS, roundStartMs);
      assert.deepEqual(result, { kind: 'segment', segment: 2 });
    });
  });

  describe('evaluateShadowEvent', () => {
    const roundStartMs = 1000000000000;

    test('matches event within assigned segment', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const event = { pool: 'pool-a', atMs: roundStartMs + 1000, source: 'relay-window-report', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.pool, 'pool-a');
      assert.equal(result.actualSegment, 1);
      assert.equal(result.expectedSegment, 1);
      assert.equal(result.withinAssignedSegment, true);
      assert.equal(result.inReserve, false);
      assert.equal(result.unassignedPool, false);
      assert.equal(result.actualWindow, 'segment');
    });

    test('detects event outside assigned segment', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const event = { pool: 'pool-a', atMs: roundStartMs + SEGMENT_DURATION_MS + 1000, source: 'relay-window-report', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.actualSegment, 2);
      assert.equal(result.expectedSegment, 1);
      assert.equal(result.withinAssignedSegment, false);
    });

    test('handles unassigned pool', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const event = { pool: 'pool-b', atMs: roundStartMs + 1000, source: 'relay-window-report', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.expectedSegment, null);
      assert.equal(result.unassignedPool, true);
      assert.equal(result.withinAssignedSegment, false);
    });

    test('handles reserve window events', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const activeMs = SEGMENT_COUNT * SEGMENT_DURATION_MS;
      const event = { pool: 'pool-a', atMs: roundStartMs + activeMs + 1000, source: 'relay-window-report', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.actualWindow, 'reserve');
      assert.equal(result.inReserve, true);
      assert.equal(result.withinAssignedSegment, false);
    });

    test('handles events outside round', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const event = { pool: 'pool-a', atMs: roundStartMs + ROUND_DURATION_MS + 1000, source: 'relay-window-report', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.actualWindow, 'outside_round');
      assert.equal(result.actualSegment, null);
      assert.equal(result.withinAssignedSegment, false);
    });

    test('preserves event source and status', () => {
      const assignmentByPool = new Map([['pool-a', 1]]);
      const event = { pool: 'pool-a', atMs: roundStartMs + 1000, source: 'leased-pool-call-ledger', status: 'timeout' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.source, 'leased-pool-call-ledger');
      assert.equal(result.status, 'timeout');
    });
  });

  describe('summarizeShadowEvents', () => {
    test('summarizes mixed events correctly', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map([['pool-a', 1], ['pool-b', 2]]);

      const rows = [
        { type: 'observed_event', pool: 'pool-a', atMs: roundStartMs + 1000, withinAssignedSegment: true, actualWindow: 'segment', inReserve: false, unassignedPool: false },
        { type: 'observed_event', pool: 'pool-a', atMs: roundStartMs + SEGMENT_DURATION_MS + 1000, withinAssignedSegment: false, actualWindow: 'segment', inReserve: false, unassignedPool: false },
        { type: 'observed_event', pool: 'pool-b', atMs: roundStartMs + 2 * SEGMENT_DURATION_MS + 1000, withinAssignedSegment: true, actualWindow: 'segment', inReserve: false, unassignedPool: false },
        { type: 'observed_event', pool: 'pool-c', atMs: roundStartMs + 1000, withinAssignedSegment: false, actualWindow: 'segment', inReserve: false, unassignedPool: true },
        { type: 'observed_event', pool: 'pool-a', atMs: roundStartMs + SEGMENT_COUNT * SEGMENT_DURATION_MS + 1000, withinAssignedSegment: false, actualWindow: 'reserve', inReserve: true, unassignedPool: false },
        { type: 'observed_event', pool: 'pool-a', atMs: roundStartMs + ROUND_DURATION_MS + 1000, withinAssignedSegment: false, actualWindow: 'outside_round', inReserve: false, unassignedPool: false },
        { type: 'shadow_round_started', roundNumber: 1 } // Non-event row should be ignored
      ];

      const summary = summarizeShadowEvents(rows);

      assert.equal(summary.observedEvents, 6);
      assert.equal(summary.matchedAssignedSegment, 2);
      assert.equal(summary.outsideAssignedSegment, 2);
      assert.equal(summary.reserveEvents, 1);
      assert.equal(summary.unassignedPoolEvents, 1);
      assert.equal(summary.outsideRoundEvents, 1);
    });

    test('handles empty array', () => {
      const summary = summarizeShadowEvents([]);
      assert.equal(summary.observedEvents, 0);
      assert.equal(summary.matchedAssignedSegment, 0);
      assert.equal(summary.outsideAssignedSegment, 0);
      assert.equal(summary.reserveEvents, 0);
      assert.equal(summary.unassignedPoolEvents, 0);
      assert.equal(summary.outsideRoundEvents, 0);
    });

    test('ignores non-observed_event rows', () => {
      const rows = [
        { type: 'shadow_round_started', roundNumber: 1 },
        { type: 'shadow_round_completed', summary: {} }
      ];
      const summary = summarizeShadowEvents(rows);
      assert.equal(summary.observedEvents, 0);
    });
  });

  describe('integration with mocked dependencies', () => {
    let mockTelemetry;
    let mockScheduler;
    let mockStatePaths;

    before(() => {
      // Create mock telemetry data
      const roundStartMs = 1000000000000;
      mockTelemetry = {
        schema: 'swarm-segment-telemetry/v1',
        generatedAt: new Date(roundStartMs).toISOString(),
        pools: [
          { pool: 'pool-a', admitted: true, available: true, shadowOnly: true },
          { pool: 'pool-b', admitted: true, available: true, shadowOnly: true },
          { pool: 'pool-c', admitted: false, available: true, shadowOnly: true }
        ],
        events: [
          { pool: 'pool-a', status: 'ok', atMs: roundStartMs + 1000, source: 'relay-window-report', eventId: 'evt-1' },
          { pool: 'pool-b', status: 'ok', atMs: roundStartMs + SEGMENT_DURATION_MS + 1000, source: 'relay-window-report', eventId: 'evt-2' }
        ],
        quality: {
          relayReportsAccepted: 2,
          totalEvents: 2,
          poolRosterCount: 3
        }
      };

      // Create mock schedule
      mockScheduler = {
        schema: 'swarm-segment-schedule/v1',
        generatedAt: new Date(roundStartMs).toISOString(),
        roundNumber: 1,
        roundStartAt: new Date(roundStartMs).toISOString(),
        roundEndAt: new Date(roundStartMs + ROUND_DURATION_MS).toISOString(),
        segmentDurationMs: SEGMENT_DURATION_MS,
        segmentCount: SEGMENT_COUNT,
        eligiblePoolCount: 2,
        unavailable: [{ pool: 'pool-c', reason: 'quota_not_admitted' }],
        segments: [
          {
            segment: 1,
            durationMs: SEGMENT_DURATION_MS,
            startAt: new Date(roundStartMs).toISOString(),
            endAt: new Date(roundStartMs + SEGMENT_DURATION_MS).toISOString(),
            performanceBand: 1,
            pools: [{ pool: 'pool-a', rank: 1, performanceBand: 1, score: 80, confidence: 0.8 }]
          },
          {
            segment: 2,
            durationMs: SEGMENT_DURATION_MS,
            startAt: new Date(roundStartMs + SEGMENT_DURATION_MS).toISOString(),
            endAt: new Date(roundStartMs + 2 * SEGMENT_DURATION_MS).toISOString(),
            performanceBand: 2,
            pools: [{ pool: 'pool-b', rank: 2, performanceBand: 2, score: 70, confidence: 0.7 }]
          },
          { segment: 3, durationMs: SEGMENT_DURATION_MS, pools: [] },
          { segment: 4, durationMs: SEGMENT_DURATION_MS, pools: [] }
        ],
        reserve: {
          durationMs: 4 * 60 * 60 * 1000,
          purpose: ['recovery', 'deferred_work', 'overflow', 'checkpoint_and_reconciliation']
        }
      };

      mockStatePaths = {
        reportsDir: join(tempDir, 'reports'),
        poolCallsPath: join(tempDir, 'pool-calls.jsonl'),
        sessionsRegistryPath: join(tempDir, 'sessions.json')
      };

      mkdirSync(mockStatePaths.reportsDir, { recursive: true });
      writeFileSync(mockStatePaths.poolCallsPath, '');
      writeFileSync(mockStatePaths.sessionsRegistryPath, JSON.stringify({ sessions: [] }));
    });

    test('assignmentByPool maps pools to correct segments', () => {
      const assignmentByPool = new Map(
        mockScheduler.segments.flatMap((segment) =>
          segment.pools.map((item) => [item.pool, segment.segment])
        )
      );

      assert.equal(assignmentByPool.get('pool-a'), 1);
      assert.equal(assignmentByPool.get('pool-b'), 2);
      assert.equal(assignmentByPool.has('pool-c'), false);
    });

    test('evaluateShadowEvent correctly evaluates mocked telemetry events', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map([
        ['pool-a', 1],
        ['pool-b', 2]
      ]);

      // Event in pool-a's assigned segment (segment 1)
      const event1 = mockTelemetry.events[0];
      const result1 = evaluateShadowEvent(event1, assignmentByPool, roundStartMs);
      assert.equal(result1.withinAssignedSegment, true);
      assert.equal(result1.actualSegment, 1);
      assert.equal(result1.expectedSegment, 1);

      // Event in pool-b's assigned segment (segment 2)
      const event2 = mockTelemetry.events[1];
      const result2 = evaluateShadowEvent(event2, assignmentByPool, roundStartMs);
      assert.equal(result2.withinAssignedSegment, true);
      assert.equal(result2.actualSegment, 2);
      assert.equal(result2.expectedSegment, 2);
    });

    test('summarizeShadowEvents works with mocked data', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map([
        ['pool-a', 1],
        ['pool-b', 2]
      ]);

      const rows = mockTelemetry.events.map(event =>
        evaluateShadowEvent(event, assignmentByPool, roundStartMs)
      );

      const summary = summarizeShadowEvents(rows);
      assert.equal(summary.observedEvents, 2);
      assert.equal(summary.matchedAssignedSegment, 2);
      assert.equal(summary.outsideAssignedSegment, 0);
      assert.equal(summary.reserveEvents, 0);
      assert.equal(summary.unassignedPoolEvents, 0);
      assert.equal(summary.outsideRoundEvents, 0);
    });
  });

  describe('edge cases', () => {
    test('handles events at exact segment boundaries', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map([['pool-a', 1]]);

      // Event exactly at segment 1 end / segment 2 start
      const event = { pool: 'pool-a', atMs: roundStartMs + SEGMENT_DURATION_MS, source: 'test', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      // Should be in segment 2 (boundary goes to next segment)
      assert.equal(result.actualSegment, 2);
      assert.equal(result.withinAssignedSegment, false);
    });

    test('handles multiple events for same pool in different segments', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map([['pool-a', 1]]);

      const events = [
        { pool: 'pool-a', atMs: roundStartMs + 1000, source: 'test', status: 'ok', eventId: '1' },
        { pool: 'pool-a', atMs: roundStartMs + SEGMENT_DURATION_MS + 1000, source: 'test', status: 'ok', eventId: '2' },
        { pool: 'pool-a', atMs: roundStartMs + 2 * SEGMENT_DURATION_MS + 1000, source: 'test', status: 'ok', eventId: '3' }
      ];

      const results = events.map(e => evaluateShadowEvent(e, assignmentByPool, roundStartMs));
      const summary = summarizeShadowEvents(results);

      assert.equal(summary.matchedAssignedSegment, 1);
      assert.equal(summary.outsideAssignedSegment, 2);
    });

    test('handles NaN and invalid timestamps gracefully in segmentForTimestamp', () => {
      const roundStartMs = 1000000000000;
      assert.equal(segmentForTimestamp(NaN, roundStartMs), null);
      assert.equal(segmentForTimestamp('not-a-date', roundStartMs), null);
      assert.equal(segmentForTimestamp(null, roundStartMs), null);
      assert.equal(segmentForTimestamp(undefined, roundStartMs), null);
    });

    test('handles empty assignmentByPool map', () => {
      const roundStartMs = 1000000000000;
      const assignmentByPool = new Map();
      const event = { pool: 'pool-a', atMs: roundStartMs + 1000, source: 'test', status: 'ok' };
      const result = evaluateShadowEvent(event, assignmentByPool, roundStartMs);

      assert.equal(result.expectedSegment, null);
      assert.equal(result.unassignedPool, true);
      assert.equal(result.withinAssignedSegment, false);
    });
  });
});
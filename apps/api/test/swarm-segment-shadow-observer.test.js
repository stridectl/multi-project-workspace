import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateShadowEvent, segmentForTimestamp, summarizeShadowEvents } from '../../../scripts/swarm-segment-shadow-observer.mjs'
import { SEGMENT_DURATION_MS, ROUND_DURATION_MS } from '../../../scripts/swarm-segment-scheduler.mjs'

const start = Date.parse('2026-12-01T13:00:00Z')

test('maps each 5-hour active interval and the 4-hour reserve', () => {
  assert.deepEqual(segmentForTimestamp(start, start), { kind: 'segment', segment: 1 })
  assert.deepEqual(segmentForTimestamp(start + SEGMENT_DURATION_MS, start), { kind: 'segment', segment: 2 })
  assert.deepEqual(segmentForTimestamp(start + 3 * SEGMENT_DURATION_MS, start), { kind: 'segment', segment: 4 })
  assert.deepEqual(segmentForTimestamp(start + 4 * SEGMENT_DURATION_MS, start), { kind: 'reserve', segment: null })
  assert.equal(segmentForTimestamp(start + ROUND_DURATION_MS, start), null)
})

test('compares observed pool activity with its frozen assignment', () => {
  const assignments = new Map([['pool-a', 2]])
  const matched = evaluateShadowEvent({ pool: 'pool-a', atMs: start + SEGMENT_DURATION_MS + 1, status: 'ok' }, assignments, start)
  const mismatch = evaluateShadowEvent({ pool: 'pool-a', atMs: start + 1, status: 'ok' }, assignments, start)
  assert.equal(matched.withinAssignedSegment, true)
  assert.equal(mismatch.withinAssignedSegment, false)
  assert.equal(mismatch.expectedSegment, 2)
})

test('summarizes segment matches, reserve use, and unassigned pools', () => {
  const rows = [
    { type: 'observed_event', withinAssignedSegment: true, actualWindow: 'segment', inReserve: false, unassignedPool: false },
    { type: 'observed_event', withinAssignedSegment: false, actualWindow: 'segment', inReserve: false, unassignedPool: false },
    { type: 'observed_event', withinAssignedSegment: false, actualWindow: 'reserve', inReserve: true, unassignedPool: false },
    { type: 'observed_event', withinAssignedSegment: false, actualWindow: 'segment', inReserve: false, unassignedPool: true }
  ]
  assert.deepEqual(summarizeShadowEvents(rows), {
    observedEvents: 4, matchedAssignedSegment: 1, outsideAssignedSegment: 2,
    reserveEvents: 1, unassignedPoolEvents: 1, outsideRoundEvents: 0
  })
})

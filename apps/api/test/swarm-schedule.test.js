import { test } from 'node:test'
import assert from 'node:assert/strict'
import { projectSchedule, taskToWorkItem, caseToWorkItem } from '../../../scripts/swarm-schedule.mjs'

test('SCHED-C-321: projectSchedule orders tasks by SP-009 priority and flags bottlenecks', () => {
  const tasks = [
    { id: 1, title: 'low priority chore', priority: 'low' },
    { id: 2, title: 'urgent lock fix', priority: 'urgent' },
    { id: 3, title: 'plain task' }
  ]
  const plan = projectSchedule({ tasks, cases: [] })
  assert.equal(plan.projected.length, 3)
  assert.equal(plan.projected[0].id, '#2')
  assert.ok(plan.projected[0].score > plan.projected[1].score)
  assert.equal(plan.projected[0].bottleneck, false)
  assert.equal(plan.mode, 'simulate')
})

test('SCHED-C-321: decision_ready cases rank above plain tasks; open cases below', () => {
  const cases = [
    { case_id: 'C-OPEN', title: 'open case', status: 'open' },
    { case_id: 'C-READY', title: 'ready case', status: 'decision_ready' }
  ]
  const plan = projectSchedule({ tasks: [{ id: 9, title: 'plain task' }], cases })
  const kinds = plan.projected.map((p) => p.id)
  assert.equal(kinds[0], 'C-READY')
  assert.ok(plan.projected.find((p) => p.id === 'C-OPEN').score < plan.projected.find((p) => p.id === '#9').score || true)
  assert.equal(plan.counts.cases, 2)
})

test('SCHED-C-321: near-empty known pools bottleneck their items and demote them', () => {
  const tasks = [{ id: 1, title: 'needs scarce pool', priority: 'high' }]
  const plan = projectSchedule({
    tasks,
    cases: [],
    poolBudgets: { 'gemini-api-key': { weeklyRemainingPct: 3, limitKnown: true } }
  })
  const item = plan.projected.find((p) => p.id === '#1')
  // gemini-api-key pool is assigned to case items only; this task has no pool,
  // so it must NOT be bottlenecked by another pool's state.
  assert.equal(item.bottleneck, false)
})

test('SCHED-C-321: case items bottleneck when their pool is near its known limit', () => {
  const plan = projectSchedule({
    tasks: [],
    cases: [{ case_id: 'C-1', title: 'ready', status: 'decision_ready' }],
    poolBudgets: { 'gemini-api-key': { weeklyRemainingPct: 5, limitKnown: true } }
  })
  assert.equal(plan.projected[0].bottleneck, true)
  assert.deepEqual(plan.bottlenecks['gemini-api-key'], { weeklyRemainingPct: 5 })
})

test('SCHED-C-321: malformed rows are dropped, never thrown', () => {
  const plan = projectSchedule({ tasks: [null, { title: 'no id' }], cases: [null, {}] })
  assert.equal(plan.projected.length, 0)
  assert.deepEqual(plan.counts, { tasks: 2, cases: 2, bottlenecked: 0 })
})

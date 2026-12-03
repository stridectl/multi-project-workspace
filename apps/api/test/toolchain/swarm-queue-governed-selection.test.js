import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkPlanReviewGate, selectGovernedTask } from '../../../../scripts/swarm-queue-run.mjs'

test('selectGovernedTask enforces exact --task-id selection and fails closed when missing or ineligible', () => {
  const tasks = [
    { taskId: 'TASK-A', state: 'queued', priority: 'P0', jobs: [{ id: 'j1', type: 'plan', status: 'pending' }] },
    { taskId: 'TASK-B', state: 'queued', priority: 'P2', jobs: [{ id: 'j1', type: 'plan', status: 'pending' }] },
    { taskId: 'TASK-PARKED', state: 'parked', priority: 'P1', jobs: [{ id: 'j1', type: 'plan', status: 'pending' }] }
  ]

  const exact = selectGovernedTask(tasks, { taskId: 'TASK-B' })
  assert.equal(exact.ok, true)
  assert.equal(exact.task?.taskId, 'TASK-B')

  const missing = selectGovernedTask(tasks, { taskId: 'TASK-UNKNOWN' })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'task_not_found')

  const parked = selectGovernedTask(tasks, { taskId: 'TASK-PARKED' })
  assert.equal(parked.ok, false)
  assert.equal(parked.reason, 'task_not_eligible')
})

test('checkPlanReviewGate blocks build unless plan has a valid, non-stale ACCEPT verdict', () => {
  const buildJob = { id: 'j2', type: 'build', status: 'pending' }

  // Missing verdict -> blocked
  const noVerdict = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null }, buildJob] },
    buildJob
  )
  assert.equal(noVerdict.ok, false)
  assert.equal(noVerdict.reason, 'plan_review_accept_required')

  // Non-ACCEPT verdict -> blocked
  const rejected = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: 'REJECT', reviewedAt: '2026-12-03T12:00:00Z' }, buildJob] },
    buildJob
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'plan_review_not_accepted')

  // Stale verdict (missing reviewedAt or mismatched verdict file taskId) -> blocked
  const staleNoTimestamp = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: 'ACCEPT', reviewedAt: null }, buildJob] },
    buildJob
  )
  assert.equal(staleNoTimestamp.ok, false)
  assert.equal(staleNoTimestamp.reason, 'plan_review_verdict_stale')

  const staleFile = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 2, verdict: null, reviewedAt: null }, buildJob] },
    buildJob,
    { verdict: { taskId: 'T-1', attempt: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-03T12:00:00Z' } }
  )
  assert.equal(staleFile.ok, false)
  assert.equal(staleFile.reason, 'plan_review_verdict_stale')

  // Bare {"verdict":"ACCEPT"} missing taskId/attempt/reviewedAt MUST fail closed
  const bareAccept = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null }, buildJob] },
    buildJob,
    { verdict: { verdict: 'ACCEPT' } }
  )
  assert.equal(bareAccept.ok, false)
  assert.equal(bareAccept.reason, 'plan_review_verdict_stale')

  // Invalid reviewedAt timestamp -> blocked
  const badTimestamp = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null }, buildJob] },
    buildJob,
    { verdict: { taskId: 'T-1', attempt: 1, verdict: 'ACCEPT', reviewedAt: 'not-a-date' } }
  )
  assert.equal(badTimestamp.ok, false)
  assert.equal(badTimestamp.reason, 'plan_review_verdict_stale')

  // Valid verdict file records ACCEPT + reviewedAt onto the plan job before build
  const taskToRecord = { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null }, buildJob] }
  const validFile = checkPlanReviewGate(
    taskToRecord,
    buildJob,
    { verdict: { taskId: 'T-1', attempt: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-03T12:05:00Z' } }
  )
  assert.equal(validFile.ok, true)
  assert.equal(validFile.recorded, true)
  assert.equal(taskToRecord.jobs[0].verdict, 'ACCEPT')
  assert.equal(taskToRecord.jobs[0].reviewedAt, '2026-12-03T12:05:00Z')

  // Valid recorded ACCEPT verdict -> allowed
  const accepted = checkPlanReviewGate(
    { taskId: 'T-1', jobs: [{ id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: 'ACCEPT', reviewedAt: '2026-12-03T12:00:00Z' }, buildJob] },
    buildJob
  )
  assert.equal(accepted.ok, true)
})

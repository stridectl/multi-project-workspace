import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRegistryReconciliationReport, renderRegistryReconciliationMarkdown } from '../../src/toolchain/dispatch/registry-reconciliation.js'

test('crosswalk preserves separate case identities and exposes one-sided records', () => {
  const report = buildRegistryReconciliationReport({
    capturedAt: '2026-12-01T00:00:00.000Z',
    tasks: [{ id: 1, status: 'done', parent_task_id: null }],
    governedCases: [{ case_id: 'CORE-C-001', status: 'closed' }, { case_id: 'CORE-C-002', status: 'closed' }],
    findingsCases: [{ id: 'CORE-C-001', state: 'decided' }, { id: 'legacy-case-1', state: 'resolved' }]
  })
  assert.equal(report.counts.caseIdentityOverlap, 1)
  assert.equal(report.counts.governedOnly, 1)
  assert.equal(report.counts.findingsOnly, 1)
  assert.deepEqual(report.identityCrosswalk.governedOnly, ['CORE-C-002'])
  assert.deepEqual(report.identityCrosswalk.findingsOnly, ['legacy-case-1'])
  assert.equal(report.registryWritesPerformed, 0)
})

test('registry joins and duplicate identities fail visibly without repair', () => {
  const report = buildRegistryReconciliationReport({
    tasks: [{ id: 1, status: 'todo', parent_task_id: 99 }, { id: 1, status: 'done', parent_task_id: null }],
    jobs: [{ jobId: 'JOB-1', taskId: 99 }],
    workItems: [{ workItemId: 'WI-1', jobId: 'JOB-MISSING' }]
  })
  const codes = report.conflicts.map((item) => item.code)
  assert.ok(codes.includes('duplicate_task_id'))
  assert.ok(codes.includes('orphan_task_parent'))
  assert.ok(codes.includes('orphan_job_task'))
  assert.ok(codes.includes('orphan_work_item_job'))
  assert.equal(report.bridgePreview.writesPlanned, 0)
})

test('queue namespace is reported separately from numeric application task IDs', () => {
  const report = buildRegistryReconciliationReport({
    tasks: [{ id: 123, status: 'done' }],
    queueActive: [{ taskId: 'STRIDECTL-M03-ADAPTER-VERIFY', state: 'queued', jobs: [], queue: [] }]
  })
  assert.deepEqual(report.identityCrosswalk.queueIdMatches.activeToApplicationTask, [])
  assert.ok(report.conflicts.some((item) => item.code === 'active_queue_uses_separate_task_id_namespace'))
})

test('markdown report states read-only authority boundaries', () => {
  const report = buildRegistryReconciliationReport({ tasks: [], governedCases: [], findingsCases: [] })
  const markdown = renderRegistryReconciliationMarkdown(report)
  assert.match(markdown, /read-only mode/)
  assert.match(markdown, /No records were inserted/)
  assert.match(markdown, /Identity-only differences are review findings/)
})

test('agent roles remain separate and selected cases without governed promotion are flagged', () => {
  const report = buildRegistryReconciliationReport({
    tasks: [{ id: 9, status: 'done' }],
    governedCases: [{ case_id: 'CORE-C-009', status: 'closed', selected_option_key: 'opt-1' }],
    selectedCaseOptions: [{ case_id: 'CORE-C-009', governance_mode: 'standard_task_promotion', expected_task_count: 'one' }],
    agentRuns: [{ id: 'run-1', task_id: 9, state: 'completed', primary_agent_id: 'parent-1', reviewer_agent_id: 'reviewer-1' }],
    agentAgents: [
      { id: 'parent-1', run_id: 'run-1', role: 'parent' },
      { id: 'reviewer-1', run_id: 'run-1', role: 'reviewer' },
      { id: 'worker-1', run_id: 'run-1', role: 'worker' }
    ]
  })
  assert.equal(report.counts.agentRuns, 1)
  assert.deepEqual(report.counts.agentRoleCounts, { parent: 1, reviewer: 1, worker: 1 })
  assert.equal(report.counts.agentRoleInvariantViolations, 0)
  assert.equal(report.counts.selectedCasesWithoutPromotion, 1)
  assert.ok(report.conflicts.some((item) => item.code === 'selected_case_without_promotion_record'))
})

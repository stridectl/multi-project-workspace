import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCasePromotionEvidenceReport } from '../../src/toolchain/dispatch/case-promotion-evidence.js'

test('case promotion evidence report validates explicit task links and keeps promotion ledger separate', () => {
  const report = buildCasePromotionEvidenceReport({
    cases: [{
      case_id: 'TEST-C-001', project_id: 'project-a', title: 'Test case', status: 'closed',
      created_at: '2026-01-01T00:00:00Z', decided_at: '2026-01-01T01:00:00Z', closed_at: '2026-01-01T00:15:00Z',
      decided_by: 'operator', decision_authorization_ref: 'grant-1',
      selected_option_key: 'selected', option_title: 'Implement feature',
      option_summary: 'Implement one task', expected_task_count: 'one',
      governance_mode: 'standard_task_promotion', event_count: 2, evidence_count: 1,
      evidence_hash_states: { verified: 1 }
    }],
    tasks: [{
      id: 7, project: 'project-b', status: 'done', title: 'Implement feature',
      created_at: '2026-01-01T00:30:00Z', updated_at: '2026-01-01T02:00:00Z'
    }],
    casePromotions: [],
    assessments: {
      'TEST-C-001': {
        classification: 'matched_task', disposition: 'existing_task_complete',
        taskLinks: [{ taskId: 7, relation: 'implementation', evidenceBasis: 'Explicit test fixture' }],
        rationale: 'The existing task is independently matched.'
      }
    }
  })
  assert.equal(report.summary.selectedStandardPromotionCases, 1)
  assert.equal(report.summary.classificationCounts.matched_task, 1)
  assert.equal(report.cases[0].taskLinks[0].projectMatchesCase, false)
  assert.equal(report.cases[0].taskLinks[0].createdBeforeCase, false)
  assert.equal(report.cases[0].taskLinks[0].createdAfterClosure, true)
  assert.equal(report.summary.taskLinksCreatedAfterClosure, 1)
  assert.equal(report.cases[0].promotionRecordCount, 0)
  assert.equal(report.promotionLedgerInterpretation.existingTaskBackfillAllowed, false)
  assert.equal(report.writesPerformed, 0)
})

test('case promotion evidence report rejects missing linked task rows', () => {
  assert.throws(() => buildCasePromotionEvidenceReport({
    cases: [{ case_id: 'TEST-C-002', project_id: 'p', created_at: '', decided_at: '' }],
    assessments: { 'TEST-C-002': { classification: 'matched_task', taskLinks: [{ taskId: 999 }] } }
  }), /case_task_link_target_missing/)
})

test('no-task-required administrative decisions are surfaced as governance-mode mismatches', () => {
  const report = buildCasePromotionEvidenceReport({
    cases: [{
      case_id: 'TEST-C-003', project_id: 'p', title: 'Push commit', status: 'closed',
      created_at: '', decided_at: '', selected_option_key: 'push',
      option_title: 'Push commit', option_summary: 'Sync only',
      expected_task_count: 'one', governance_mode: 'standard_task_promotion'
    }],
    assessments: {
      'TEST-C-003': { classification: 'no_task_required', disposition: 'administrative_git_sync', rationale: 'Administrative action.' }
    }
  })
  assert.equal(report.summary.governanceModeMismatches, 1)
  assert.equal(report.cases[0].governanceModeMismatch, true)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCasePromotionEvidenceReport,
  renderCasePromotionEvidenceMarkdown
} from '../apps/api/src/toolchain/dispatch/case-promotion-evidence.js'

const caseRow = (case_id, overrides = {}) => ({
  case_id,
  project_id: 'project-a',
  title: `Case ${case_id}`,
  status: 'decided',
  selected_option_key: 'opt-a',
  decision_authorization_ref: 'auth-a',
  decided_by: 'operator',
  decided_at: '2026-01-03T00:00:00.000Z',
  created_at: '2026-01-01T00:00:00.000Z',
  closed_at: '2026-01-04T00:00:00.000Z',
  option_title: 'Option A',
  option_summary: 'Selected option',
  expected_task_count: 'one',
  governance_mode: 'standard_task_promotion',
  event_count: 1,
  evidence_count: 1,
  ...overrides
})

const assessment = (overrides = {}) => ({
  classification: 'matched_task',
  disposition: 'existing_task_complete',
  confidence: 'high',
  taskLinks: [],
  rationale: 'Evidence reviewed',
  reviewFlags: [],
  ...overrides
})

test('requires an assessment for each selected case', () => {
  assert.throws(() => buildCasePromotionEvidenceReport({ cases: [caseRow('CASE-1')] }), /case_assessment_missing:CASE-1/)
})

test('rejects unsupported classifications and links to absent tasks', () => {
  assert.throws(() => buildCasePromotionEvidenceReport({
    cases: [caseRow('CASE-1')],
    assessments: { 'CASE-1': assessment({ classification: 'unsupported' }) }
  }), /case_assessment_classification_invalid:CASE-1/)

  assert.throws(() => buildCasePromotionEvidenceReport({
    cases: [caseRow('CASE-1')],
    assessments: { 'CASE-1': assessment({ taskLinks: [{ taskId: 99, relation: 'implementation', evidenceBasis: 'commit' }] }) }
  }), /case_task_link_target_missing:CASE-1:99/)
})

test('rejects duplicate case identifiers and non-array collections', () => {
  assert.throws(() => buildCasePromotionEvidenceReport({
    cases: [caseRow('CASE-1'), caseRow('CASE-1')],
    assessments: { 'CASE-1': assessment() }
  }), /duplicate_case_id:CASE-1/)
  assert.throws(() => buildCasePromotionEvidenceReport({ cases: 'invalid' }), /case_promotion_cases_must_be_array/)
})

test('sorts report rows and computes task, promotion, and evidence summaries without writes', () => {
  const report = buildCasePromotionEvidenceReport({
    capturedAt: '2026-01-05T00:00:00.000Z',
    cases: [caseRow('CASE-2'), caseRow('CASE-1')],
    tasks: [{ id: 12, title: 'Fix', project: 'project-a', status: 'done', created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-03T00:00:00.000Z' }],
    casePromotions: [{ case_id: 'CASE-1', task_id: 12, selected_option_key: 'opt-a', promoted_at: '2026-01-02T00:00:00.000Z', authorization_ref: 'auth-a' }],
    assessments: {
      'CASE-1': assessment({ taskLinks: [{ taskId: 12, relation: 'implementation', evidenceBasis: 'commit abc' }] }),
      'CASE-2': assessment({ classification: 'evidence_insufficient', taskLinks: [] })
    },
    commitEvidence: { 'CASE-1': [{ repo: 'mpw', commit: 'abc', localPresent: true, localAncestor: true, remoteAncestor: true }] }
  })

  assert.deepEqual(report.cases.map((row) => row.caseId), ['CASE-1', 'CASE-2'])
  assert.equal(report.writesPerformed, 0)
  assert.equal(report.summary.casePromotionRecords, 1)
  assert.equal(report.summary.taskLinksCreatedAfterDecision, 0)
  assert.equal(report.summary.casesWithNoTaskLinks, 1)
  assert.equal(report.cases[0].taskLinks[0].projectMatchesCase, true)
})

test('renders project mismatch, governance mismatch, and custom review flags', () => {
  const report = buildCasePromotionEvidenceReport({
    cases: [caseRow('CASE-1', { governance_mode: 'standard_task_promotion', expected_task_count: 'none' })],
    tasks: [{ id: 12, title: 'Fix', project: 'project-b', status: 'done', created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-03T00:00:00.000Z' }],
    assessments: {
      'CASE-1': assessment({
        classification: 'no_task_required',
        disposition: 'administrative_git_sync',
        taskLinks: [{ taskId: 12, relation: 'context', evidenceBasis: 'commit abc' }],
        reviewFlags: ['Needs human review']
      })
    }
  })
  const markdown = renderCasePromotionEvidenceMarkdown(report)

  assert.match(markdown, /Task project labels differ from case project: #12/)
  assert.match(markdown, /Selected action is administrative\/no-task-required/)
  assert.match(markdown, /Needs human review/)
  assert.match(markdown, /Writes performed: 0/)
})

const CLASSIFICATIONS = new Set(['matched_task','task_likely_exists_but_link_missing','task_not_found','evidence_insufficient','no_task_required'])

export function buildCasePromotionEvidenceReport({ capturedAt, cases = [], tasks = [], casePromotions = [], assessments = {}, commitEvidence = {}, externalChecks = {} } = {}) {
  for (const [name, value] of Object.entries({ cases, tasks, casePromotions })) {
    if (!Array.isArray(value)) throw new TypeError('case_promotion_' + name + '_must_be_array')
  }
  const taskById = new Map(tasks.map((task) => [String(task.id), task]))
  const caseIds = new Set()
  const rows = cases.map((item) => {
    const caseId = String(item.case_id)
    if (caseIds.has(caseId)) throw new Error('duplicate_case_id:' + caseId)
    caseIds.add(caseId)
    const assessment = assessments[caseId]
    if (!assessment) throw new Error('case_assessment_missing:' + caseId)
    if (!CLASSIFICATIONS.has(assessment.classification)) throw new Error('case_assessment_classification_invalid:' + caseId)
    const links = (assessment.taskLinks ?? []).map((link) => {
      const task = taskById.get(String(link.taskId))
      if (!task) throw new Error('case_task_link_target_missing:' + caseId + ':' + link.taskId)
      const taskCreated = Date.parse(task.created_at)
      const caseCreated = Date.parse(item.created_at)
      const caseDecided = Date.parse(item.decided_at)
      const caseClosed = Date.parse(item.closed_at)
      return {
        taskId: Number(task.id), relation: link.relation, evidenceBasis: link.evidenceBasis,
        title: task.title, project: task.project, status: task.status,
        createdAt: task.created_at, updatedAt: task.updated_at,
        projectMatchesCase: String(task.project) === String(item.project_id),
        createdBeforeCase: Number.isFinite(taskCreated) && Number.isFinite(caseCreated) ? taskCreated < caseCreated : null,
        createdAfterDecision: Number.isFinite(taskCreated) && Number.isFinite(caseDecided) ? taskCreated > caseDecided : null,
        createdAfterClosure: Number.isFinite(taskCreated) && Number.isFinite(caseClosed) ? taskCreated > caseClosed : null
      }
    })
    const relatedTasks = (assessment.relatedTaskIds ?? []).map((id) => {
      const task = taskById.get(String(id))
      return task ? { taskId: Number(task.id), relation: 'context_only', title: task.title, project: task.project, status: task.status } : { taskId: Number(id), missing: true }
    })
    const promotions = casePromotions.filter((row) => String(row.case_id) === caseId)
    return {
      caseId, title: item.title, project: item.project_id, status: item.status,
      createdAt: item.created_at, decidedAt: item.decided_at, closedAt: item.closed_at ?? null, decidedBy: item.decided_by,
      authorizationRefPresent: Boolean(item.decision_authorization_ref),
      selectedOption: { key: item.selected_option_key, title: item.option_title, summary: item.option_summary, expectedTaskCount: item.expected_task_count, governanceMode: item.governance_mode },
      classification: assessment.classification, disposition: assessment.disposition,
      confidence: assessment.confidence ?? 'medium', rationale: assessment.rationale,
      taskLinks: links, relatedTasks,
      taskProjectMismatches: links.filter((link) => !link.projectMatchesCase).map((link) => link.taskId),
      taskLinksCreatedAfterDecision: links.filter((link) => link.createdAfterDecision === true).map((link) => link.taskId),
      taskLinksCreatedAfterClosure: links.filter((link) => link.createdAfterClosure === true).map((link) => link.taskId),
      taskLinksPredatingCase: links.filter((link) => link.createdBeforeCase === true).map((link) => link.taskId),
      commitEvidence: commitEvidence[caseId] ?? [], externalCheck: externalChecks[caseId] ?? null,
      caseEventCount: Number(item.event_count ?? 0), caseEvidenceCount: Number(item.evidence_count ?? 0),
      evidenceHashStates: item.evidence_hash_states ?? {},
      promotionRecords: promotions.map((row) => ({ taskId: Number(row.task_id), selectedOptionKey: row.selected_option_key, promotedAt: row.promoted_at, authorizationRef: row.authorization_ref })),
      promotionRecordCount: promotions.length,
      governanceModeMismatch: assessment.classification === 'no_task_required' && item.governance_mode !== 'no_task_required',
      reviewFlags: assessment.reviewFlags ?? []
    }
  }).sort((a, b) => a.caseId.localeCompare(b.caseId))
  const classificationCounts = rows.reduce((out, row) => { out[row.classification] = (out[row.classification] ?? 0) + 1; return out }, {})
  const promotionRows = rows.reduce((n, row) => n + row.promotionRecordCount, 0)
  const projectMismatches = rows.flatMap((row) => row.taskProjectMismatches.map((taskId) => ({ caseId: row.caseId, taskId })))
  return Object.freeze({
    schema: 'case-promotion-evidence-report/v1', mode: 'read-only-evidence-reconciliation', writesPerformed: 0,
    capturedAt: capturedAt ?? new Date().toISOString(),
    summary: {
      selectedStandardPromotionCases: rows.length, classificationCounts,
      casesWithMatchedTasks: rows.filter((row) => row.taskLinks.length > 0).length,
      casesWithNoTaskLinks: rows.filter((row) => row.taskLinks.length === 0).length,
      casePromotionRecords: promotionRows, casesWithPromotionRecords: rows.filter((row) => row.promotionRecordCount > 0).length,
      casesWithProjectMismatch: rows.filter((row) => row.taskProjectMismatches.length > 0).length,
      taskProjectMismatches: projectMismatches.length,
      taskLinksCreatedAfterDecision: rows.reduce((n, row) => n + row.taskLinksCreatedAfterDecision.length, 0),
      taskLinksCreatedAfterClosure: rows.reduce((n, row) => n + row.taskLinksCreatedAfterClosure.length, 0),
      taskLinksPredatingCase: rows.reduce((n, row) => n + row.taskLinksPredatingCase.length, 0),
      casesWithMissingDecisionAuthorizationRef: rows.filter((row) => !row.authorizationRefPresent).length,
      casesWithNoCaseEvents: rows.filter((row) => row.caseEventCount === 0).length,
      casesWithNoEvidenceRecords: rows.filter((row) => row.caseEvidenceCount === 0).length,
      governanceModeMismatches: rows.filter((row) => row.governanceModeMismatch).length
    },
    promotionLedgerInterpretation: {
      meaning: 'case_promotions records tasks created through the governed case-promotion transaction; it is not a generic case-to-existing-task association table.',
      existingTaskBackfillAllowed: false,
      sourceInvariant: 'case_promotion_existing_task_id_rejected',
      recommendation: 'Do not backfill pre-existing task matches into case_promotions. If durable association is required, design a separate provenance-bearing case_task_links relation.'
    },
    projectMismatches, cases: rows
  })
}

export function renderCasePromotionEvidenceMarkdown(report) {
  const s = report.summary
  const lines = [
    '# SWARM-CONSOLIDATION-004 — Case Promotion Evidence Reconciliation', '',
    'Captured: ' + report.capturedAt,
    'Mode: ' + report.mode + ' · Writes performed: ' + report.writesPerformed, '',
    '## Summary', '', '| Classification | Cases |', '|---|---:|',
    ...Object.entries(s.classificationCounts).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => '| ' + key + ' | ' + value + ' |'),
    '', '- Selected standard-promotion cases: ' + s.selectedStandardPromotionCases,
    '- Cases with task links: ' + s.casesWithMatchedTasks,
    '- Cases without task links: ' + s.casesWithNoTaskLinks,
    '- Promotion ledger rows: ' + s.casePromotionRecords,
    '- Task/case project-label mismatches: ' + s.taskProjectMismatches,
    '- Task links created after case decision: ' + s.taskLinksCreatedAfterDecision,
    '- Task links created after case closure: ' + s.taskLinksCreatedAfterClosure,
    '- Task links predating case creation: ' + s.taskLinksPredatingCase,
    '- Governance-mode mismatches (administrative action selected as task promotion): ' + s.governanceModeMismatches, '',
    '## Case matrix', '', '| Case | Selected option | Classification | Task links | Commit evidence | Notes |', '|---|---|---|---|---|---|',
    ...report.cases.map((row) => {
      const tasks = row.taskLinks.map((task) => '#' + task.taskId + ' ' + task.status).join('<br>') || '—'
      const commits = row.commitEvidence.map((item) => item.repo + ':' + item.commit + (item.remoteAncestor ? ' (remote)' : item.localPresent ? ' (local)' : ' (missing)')).join('<br>') || '—'
      const notes = [row.rationale, ...row.reviewFlags].filter(Boolean).join(' ')
      return '| ' + row.caseId + ' | ' + row.selectedOption.key + ' | ' + row.classification + ' | ' + tasks + ' | ' + commits + ' | ' + notes.replaceAll('|', '\\|').replaceAll('\n', ' ') + ' |'
    }),
    '', '## Promotion-ledger interpretation', '', report.promotionLedgerInterpretation.meaning, '',
    '- Existing-task backfill allowed: ' + report.promotionLedgerInterpretation.existingTaskBackfillAllowed,
    '- Source invariant: ' + report.promotionLedgerInterpretation.sourceInvariant + '.',
    '- Recommendation: ' + report.promotionLedgerInterpretation.recommendation, '',
    '## Review flags', ''
  ]
  for (const row of report.cases) {
    if (!row.reviewFlags.length && !row.taskProjectMismatches.length && !row.governanceModeMismatch) continue
    lines.push('### ' + row.caseId)
    for (const flag of row.reviewFlags) lines.push('- ' + flag)
    if (row.taskProjectMismatches.length) lines.push('- Task project labels differ from case project: ' + row.taskProjectMismatches.map((id) => '#' + id).join(', '))
    if (row.governanceModeMismatch) lines.push('- Selected action is administrative/no-task-required, but option governance_mode remains standard_task_promotion. Do not rewrite a finalized case automatically.')
    lines.push('')
  }
  lines.push('## Safety and next step', '',
    '- Application SQLite was opened read-only; repository history checks use local Git object/ref reads only.',
    '- No task, case, promotion, registry, queue, cron, or repository state was changed.',
    '- Task links in this report are evidence associations, not execution authority.',
    '- Resolve evidence-insufficient cases and review project-label mismatches before designing a separate case-to-task association contract.', '')
  return lines.join('\n')
}

import { createHash } from 'node:crypto'
import { previewRegistryBridge } from './work-contracts.js'

const countBy = (items, field) => items.reduce((out, item) => {
  const key = String(item?.[field] ?? 'unknown')
  out[key] = (out[key] ?? 0) + 1
  return out
}, {})
const duplicates = (items, field) => {
  const seen = new Set()
  const dup = new Set()
  for (const item of items) {
    const id = item?.[field]
    if (id === undefined || id === null || String(id).trim() === '') continue
    const key = String(id)
    if (seen.has(key)) dup.add(key)
    seen.add(key)
  }
  return [...dup].sort()
}
const canonical = (value) => value === null || typeof value !== 'object'
  ? JSON.stringify(value)
  : Array.isArray(value)
    ? '[' + value.map(canonical).join(',') + ']'
    : '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'

export function buildRegistryReconciliationReport({
  capturedAt, paths, tasks = [], governedCases = [], casePromotions = [],
  findingsCases = [], jobs = [], workItems = [], queueActive = [], queueArchive = [],
  selectedCaseOptions = [], agentRuns = [], agentAgents = [],
  appCaseProjectionRows = 0, findingsStoreExists = false,
  jobRegistryExists = false, workItemRegistryExists = false
} = {}) {
  for (const [name, value] of Object.entries({ tasks, governedCases, casePromotions, findingsCases, jobs, workItems, queueActive, queueArchive, selectedCaseOptions, agentRuns, agentAgents })) {
    if (!Array.isArray(value)) throw new TypeError('reconciliation_' + name + '_must_be_array')
  }
  const taskIds = new Set(tasks.map((x) => String(x.id)))
  const governedIds = new Set(governedCases.map((x) => String(x.case_id)))
  const findingIds = new Set(findingsCases.map((x) => String(x.id)))
  const sharedCaseIds = [...governedIds].filter((id) => findingIds.has(id)).sort()
  const governedOnly = [...governedIds].filter((id) => !findingIds.has(id)).sort()
  const findingsOnly = [...findingIds].filter((id) => !governedIds.has(id)).sort()
  const promotionsByCase = new Map()
  for (const promotion of casePromotions) {
    const key = String(promotion.case_id)
    const rows = promotionsByCase.get(key) ?? []
    rows.push(promotion)
    promotionsByCase.set(key, rows)
  }
  const bridge = previewRegistryBridge({
    tasks,
    cases: governedCases.map((item) => ({
      case_id: item.case_id,
      promotion: { records: promotionsByCase.get(String(item.case_id)) ?? [] }
    })),
    jobs,
    workItems
  })
  const taskStatus = countBy(tasks, 'status')
  const caseStatus = countBy(governedCases, 'status')
  const findingsState = countBy(findingsCases, 'state')
  const queueActiveState = countBy(queueActive, 'state')
  const queueArchiveState = countBy(queueArchive, 'state')
  const agentRoleCounts = countBy(agentAgents, 'role')
  const agentRunStates = countBy(agentRuns, 'state')
  const agentsByRun = new Map()
  for (const agent of agentAgents) {
    const key = String(agent.run_id)
    const rows = agentsByRun.get(key) ?? []
    rows.push(agent)
    agentsByRun.set(key, rows)
  }
  const agentRunAudit = agentRuns.map((run) => {
    const members = agentsByRun.get(String(run.id)) ?? []
    const parentCount = members.filter((x) => x.role === 'parent').length
    const reviewerCount = members.filter((x) => x.role === 'reviewer').length
    const workerCount = members.filter((x) => x.role === 'worker').length
    const primaryMatches = members.some((x) => x.id === run.primary_agent_id && x.role === 'parent')
    const reviewerMatches = run.reviewer_agent_id == null
      ? reviewerCount === 0
      : members.some((x) => x.id === run.reviewer_agent_id && x.role === 'reviewer') && reviewerCount === 1
    return { runId: String(run.id), taskId: run.task_id == null ? null : String(run.task_id), state: run.state, parentCount, reviewerCount, workerCount, primaryMatches, reviewerMatches }
  })
  const selectedStandardCases = selectedCaseOptions.filter((x) => x.governance_mode === 'standard_task_promotion')
  const selectedNoTaskCases = selectedCaseOptions.filter((x) => x.governance_mode === 'no_task_required')
  const selectedCasesWithoutPromotion = selectedStandardCases.filter((x) => !promotionsByCase.has(String(x.case_id)))
  const taskOriginRefs = tasks.filter((task) => task.origin_job_id)
    .map((task) => ({ taskId: String(task.id), originJobId: String(task.origin_job_id) }))
  const activeQueueIds = new Set(queueActive.map((item) => String(item.taskId)))
  const archiveQueueIds = new Set(queueArchive.map((item) => String(item.taskId)))
  const queueIdMatches = {
    activeToApplicationTask: [...activeQueueIds].filter((id) => taskIds.has(id)).sort(),
    archiveToApplicationTask: [...archiveQueueIds].filter((id) => taskIds.has(id)).sort()
  }
  const conflicts = [
    ...duplicates(tasks, 'id').map((id) => ({ code: 'duplicate_task_id', severity: 'error', id })),
    ...duplicates(governedCases, 'case_id').map((id) => ({ code: 'duplicate_governed_case_id', severity: 'error', id })),
    ...duplicates(findingsCases, 'id').map((id) => ({ code: 'duplicate_findings_case_id', severity: 'error', id })),
    ...duplicates(jobs, 'jobId').map((id) => ({ code: 'duplicate_job_id', severity: 'error', id })),
    ...duplicates(workItems, 'workItemId').map((id) => ({ code: 'duplicate_work_item_id', severity: 'error', id })),
    ...bridge.conflicts.map((item) => ({ ...item, severity: 'error' })),
    ...agentRunAudit.filter((x) => x.parentCount !== 1 || x.reviewerCount > 1 || x.workerCount > 6 || !x.primaryMatches || !x.reviewerMatches)
      .map((x) => ({ code: 'agent_run_role_invariant_violation', severity: 'error', runId: x.runId })),
    ...agentAgents.filter((x) => !agentRuns.some((run) => String(run.id) === String(x.run_id)))
      .map((x) => ({ code: 'orphan_agent_record', severity: 'error', agentId: String(x.id) })),
    ...agentRunAudit.filter((x) => x.taskId !== null && !taskIds.has(x.taskId))
      .map((x) => ({ code: 'agent_run_task_reference_orphan', severity: 'error', runId: x.runId, taskId: x.taskId })),
    ...selectedCasesWithoutPromotion.map((x) => ({ code: 'selected_case_without_promotion_record', severity: 'review', id: String(x.case_id), expectedTaskCount: x.expected_task_count })),
    ...governedOnly.map((id) => ({ code: 'governed_case_without_findings_projection', severity: 'review', id })),
    ...findingsOnly.map((id) => ({ code: 'findings_record_without_governed_case', severity: 'review', id })),
    ...(casePromotions.length === 0 ? [{ code: 'no_governed_case_promotions_recorded', severity: 'info' }] : []),
    ...(appCaseProjectionRows === 0 ? [{ code: 'application_db_case_projection_empty', severity: 'info' }] : []),
    ...(!jobRegistryExists ? [{ code: 'job_registry_directory_absent', severity: 'info' }] : []),
    ...(!workItemRegistryExists ? [{ code: 'work_item_registry_directory_absent', severity: 'info' }] : []),
    ...taskOriginRefs.map((ref) => ({ code: 'task_origin_job_reference_requires_semantic_resolution', severity: 'review', ...ref })),
    ...(queueIdMatches.activeToApplicationTask.length === 0 && queueActive.length
      ? [{ code: 'active_queue_uses_separate_task_id_namespace', severity: 'info' }] : []),
    ...(queueIdMatches.archiveToApplicationTask.length === 0 && queueArchive.length
      ? [{ code: 'archive_queue_uses_separate_task_id_namespace', severity: 'info' }] : [])
  ]
  conflicts.sort((a, b) => a.severity.localeCompare(b.severity) || a.code.localeCompare(b.code) || String(a.id ?? a.taskId ?? '').localeCompare(String(b.id ?? b.taskId ?? '')))
  const report = {
    schema: 'registry-reconciliation-report/v1',
    mode: 'read-only-snapshot',
    registryWritesPerformed: 0,
    capturedAt: capturedAt ?? new Date().toISOString(),
    paths,
    counts: {
      tasks: tasks.length,
      tasksWithParent: tasks.filter((x) => x.parent_task_id !== null && x.parent_task_id !== undefined).length,
      taskStatus,
      governedCases: governedCases.length,
      governedCaseStatus: caseStatus,
      casesWithRecommendation: governedCases.filter((x) => Boolean(x.recommendation_option_key)).length,
      casesWithSelection: governedCases.filter((x) => Boolean(x.selected_option_key)).length,
      casesWithoutSelection: governedCases.filter((x) => !x.selected_option_key).length,
      selectedStandardPromotionCases: selectedStandardCases.length,
      selectedNoTaskRequiredCases: selectedNoTaskCases.length,
      selectedCasesWithoutPromotion: selectedCasesWithoutPromotion.length,
      casePromotions: casePromotions.length,
      appCaseProjectionRows,
      findingsCases: findingsCases.length,
      findingsStoreExists,
      findingsState,
      caseIdentityOverlap: sharedCaseIds.length,
      governedOnly: governedOnly.length,
      findingsOnly: findingsOnly.length,
      jobs: jobs.length,
      workItems: workItems.length,
      queueActive: queueActive.length,
      queueActiveState,
      queueArchive: queueArchive.length,
      queueArchiveState,
      queueActiveEmbeddedJobs: queueActive.reduce((n, x) => n + (Array.isArray(x.jobs) ? x.jobs.length : 0), 0),
      queueActiveEmbeddedEntries: queueActive.reduce((n, x) => n + (Array.isArray(x.queue) ? x.queue.length : (x.queue && typeof x.queue === 'object' ? Object.keys(x.queue).length : 0)), 0),
      agentRuns: agentRuns.length,
      agentAgents: agentAgents.length,
      agentRoleCounts,
      agentRunStates,
      agentRunsWithoutTaskLink: agentRuns.filter((x) => x.task_id == null).length,
      agentRoleInvariantViolations: conflicts.filter((x) => x.code === 'agent_run_role_invariant_violation').length
    },
    identityCrosswalk: {
      governedAndFindingsShared: sharedCaseIds,
      governedOnly,
      findingsOnly,
      queueIdMatches
    },
    taskOriginReferences: taskOriginRefs,
    agentRunAudit,
    bridgePreview: bridge,
    conflicts,
    conflictCounts: countBy(conflicts, 'severity')
  }
  const fingerprint = createHash('sha256').update(canonical(report)).digest('hex')
  return Object.freeze({ ...report, fingerprint })
}

export function renderRegistryReconciliationMarkdown(report) {
  const c = report.counts
  const lines = [
    '# SWARM-CONSOLIDATION-003 — Live Registry Reconciliation',
    '',
    'Captured: ' + report.capturedAt,
    'Mode: ' + report.mode + ' · Registry writes performed: ' + report.registryWritesPerformed,
    'Fingerprint: ' + report.fingerprint,
    '',
    '## Snapshot counts',
    '',
    '| Store | Records |',
    '|---|---:|',
    '| Application tasks | ' + c.tasks + ' |',
    '| Governed cases | ' + c.governedCases + ' |',
    '| Governed case promotions | ' + c.casePromotions + ' |',
    '| Selected cases requiring task promotion | ' + c.selectedStandardPromotionCases + ' |',
    '| Selected cases with no task required | ' + c.selectedNoTaskRequiredCases + ' |',
    '| Selected cases without promotion record | ' + c.selectedCasesWithoutPromotion + ' |',
    '| Application DB findings projection | ' + c.appCaseProjectionRows + ' |',
    '| State-root findings cases | ' + c.findingsCases + ' |',
    '| Dispatch jobs | ' + c.jobs + ' |',
    '| Scheduled work-items | ' + c.workItems + ' |',
    '| Active swarm queue records | ' + c.queueActive + ' |',
    '| Archived swarm queue records | ' + c.queueArchive + ' |',
    '',
    '## Case identity crosswalk',
    '',
    '- Shared IDs: **' + c.caseIdentityOverlap + '**',
    '- Governed-only IDs: **' + c.governedOnly + '**',
    '- Findings-only IDs: **' + c.findingsOnly + '**',
    '- Governed-only: ' + (report.identityCrosswalk.governedOnly.join(', ') || 'none'),
    '- Findings-only: ' + (report.identityCrosswalk.findingsOnly.join(', ') || 'none'),
    '',
    '## Task and queue boundaries',
    '',
    '- Tasks with parent links: ' + c.tasksWithParent,
    '- Closed cases without selected option: ' + c.casesWithoutSelection,
    '- Task statuses: ' + JSON.stringify(c.taskStatus),
    '- Active queue states: ' + JSON.stringify(c.queueActiveState),
    '- Archived queue states: ' + JSON.stringify(c.queueArchiveState),
    '- Active queue embedded job attempts: ' + c.queueActiveEmbeddedJobs,
    '- Active queue embedded entries: ' + c.queueActiveEmbeddedEntries,
    '- Active queue IDs matching application task IDs: ' + report.identityCrosswalk.queueIdMatches.activeToApplicationTask.length,
    '- Archived queue IDs matching application task IDs: ' + report.identityCrosswalk.queueIdMatches.archiveToApplicationTask.length,
    '',
    '## Agent-run roles',
    '',
    '- Agent runs: ' + c.agentRuns + ' (' + JSON.stringify(c.agentRunStates) + ')',
    '- Agent records: ' + c.agentAgents + ' (' + JSON.stringify(c.agentRoleCounts) + ')',
    '- Runs without an application task link: ' + c.agentRunsWithoutTaskLink,
    '- Parent/reviewer/worker invariant violations: ' + c.agentRoleInvariantViolations,
    '- Planner, sibling and discoverer are not persisted agent-broker roles in this registry; they belong to planning, backend identity and evidence-producer layers respectively.',
    '',
    '## Reconciliation findings',
    '',
    ...report.conflicts.map((item) => '- ' + item.severity.toUpperCase() + ' · ' + item.code + (item.id ? ' — ' + item.id : '') + (item.taskId ? ' — task ' + item.taskId : '') + (item.originJobId ? ' — ' + item.originJobId : '')),
    '',
    '## Authority and safety',
    '',
    '- Application tasks and governed cases were read from the application SQLite database in read-only mode.',
    '- Sandbox findings were read from the state-root queue/cases/cases.sqlite in read-only mode.',
    '- Job and work-item registries were read from the canonical state-root registry directories.',
    '- Active/archive swarm queue JSON files were inventoried as a separate queue identity domain, not coerced into application tasks or dispatch jobs.',
    '- No records were inserted, updated, deleted, promoted, demoted, scheduled, or dispatched.',
    '- Identity-only differences are review findings, not automatic merge instructions.',
    ''
  ]
  return lines.join('\n')
}

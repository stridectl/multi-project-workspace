#!/usr/bin/env node
import Database from 'better-sqlite3'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCasePromotionEvidenceReport, renderCasePromotionEvidenceMarkdown } from '../apps/api/src/toolchain/dispatch/case-promotion-evidence.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appDbPath = resolve(root, process.env.DATABASE_PATH || 'apps/api/data/workspace.sqlite')
const repos = { mpw: root, stridectl: join(dirname(root), 'stridectl') }
const assessments = {
  'AETH-C-316': { classification: 'matched_task', disposition: 'existing_task_complete', confidence: 'high', taskLinks: [{ taskId: 316, relation: 'decision_work_item', evidenceBasis: 'Task title and objective identify the same Aether Phase 12-B checkpoint; status done.' }], rationale: 'Task #316 is the matching board work item and is done. The case decision limits scope to read-only/recovery verification; its evidence says no remaining in-scope work was identified.', reviewFlags: ['Task #316 is labelled project multi-project-workspace while the case project is aether-foundation; preserve the cross-project scope explicitly.'] },
  'AUTH-C-308': { classification: 'task_likely_exists_but_link_missing', disposition: 'implementation_commit_without_case_task', confidence: 'high', relatedTaskIds: [151], rationale: 'The case cites #151 as the task used to live-prove the unblock path, but #151 is the affected AUTH-001 task, not a dedicated implementation task for this case. Commit 19648fc is implementation evidence for AUTH-C-308.', reviewFlags: ['Do not treat target task #151 as the implementation task link. A dedicated case work-item association is absent.'] },
  'CACHE-C-314': { classification: 'matched_task', disposition: 'existing_tasks_complete', confidence: 'high', taskLinks: [{ taskId: 312, relation: 'implementation', evidenceBasis: 'Task title includes CACHE-C-314; case closure names task #312 done.' }, { taskId: 313, relation: 'follow_up_telemetry', evidenceBasis: 'Task title explicitly identifies CACHE-C-314 follow-up and cached-token probe.' }], rationale: 'The primary implementation and telemetry follow-up are both represented by completed tasks.', reviewFlags: ['Task #313 follow-up was created after case closure; it is follow-up work, not a promotion record for the selected implementation.'] },
  'MEAS-C-311': { classification: 'matched_task', disposition: 'existing_tasks_complete', confidence: 'high', taskLinks: [{ taskId: 309, relation: 'implementation', evidenceBasis: 'Task title explicitly identifies MEAS-311; implementation commit 4df4bf6.' }, { taskId: 318, relation: 'measurement_backfill', evidenceBasis: 'Task title explicitly names REG-C-310 and MEAS-C-311/312 measurement backfill.' }], rationale: 'The fix task and later measurement backfill task are complete. The task project label workspace differs from case project curl-ai-bridge.', reviewFlags: ['Tasks #309 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence.', 'Task #309 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.'] },
  'MEAS-C-312': { classification: 'matched_task', disposition: 'existing_tasks_complete', confidence: 'high', taskLinks: [{ taskId: 310, relation: 'implementation', evidenceBasis: 'Task title explicitly identifies MEAS-312.' }, { taskId: 318, relation: 'measurement_backfill', evidenceBasis: 'Task title explicitly names MEAS-C-311/312 measurement backfill.' }], rationale: 'The fix task and later measurement backfill task are complete. The task project label workspace differs from case project curl-ai-bridge.', reviewFlags: ['Tasks #310 and #318 were created after case closure; treat them as retrospective task associations, not case-promotion evidence.', 'Task #310 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.'] },
  'SCHED-C-321': { classification: 'matched_task', disposition: 'existing_tasks_complete', confidence: 'high', taskLinks: [{ taskId: 321, relation: 'implementation_increment_1', evidenceBasis: 'Task title explicitly identifies SCHED-C-321 dry-run scheduler.' }, { taskId: 322, relation: 'implementation_increment_2', evidenceBasis: 'Task title explicitly identifies SCHED-C-321 mutation scheduler.' }], relatedTaskIds: [319, 323], rationale: 'Tasks #321 and #322 implement the selected scheduler increments. #319 is the prerequisite orchestrator lease and #323 supplies live priority differentiation; all are done.' },
  'SESS-C-315': { classification: 'matched_task', disposition: 'existing_task_complete', confidence: 'high', taskLinks: [{ taskId: 314, relation: 'implementation', evidenceBasis: 'Task title explicitly identifies SESS-C-315; case closure names task #314 done.' }], rationale: 'Task #314 implements opt-in per-sibling session reuse and is done.' },
  'STRIDE-C-001': { classification: 'matched_task', disposition: 'existing_tasks_complete', confidence: 'high', taskLinks: [{ taskId: 326, relation: 'implementation_step_1', evidenceBasis: 'Case rationale explicitly references task #326; task completed and commit 4f9d026 is present.' }, { taskId: 327, relation: 'implementation_step_2', evidenceBasis: 'Case rationale explicitly references task #327; task completed and commit 6167333 is present.' }], rationale: 'Both sequential implementation tasks are complete.' },
  'STRIDE-C-002': { classification: 'task_likely_exists_but_link_missing', disposition: 'implementation_commit_without_task_row', confidence: 'high', rationale: 'The selected Stage 1 adapter-contract/doctor implementation exists as StrideCtl commit 8205740 and is present on origin/main, but no matching task row was found. Task #328 is a later M03 verification-plan task, not the Stage 1 implementation task.', reviewFlags: ['The case decision timestamp precedes commit 8205740 by approximately 2m46s; preserve this chronology discrepancy for provenance review.', 'No dedicated Stage 1 implementation task row was found.'] },
  'SWARM-C-001': { classification: 'matched_task', disposition: 'pre_existing_task_already_complete', confidence: 'high', taskLinks: [{ taskId: 217, relation: 'implementation', evidenceBasis: 'Task #217 title and commit 33366fe identify generalized task bootstrap across registered projects.' }], rationale: 'The selected generalize-bootstrap work was already represented by task #217, completed on 2026-11-25 before this case was decided on 2026-11-29. This is a retrospective/redundant decision record, not missing work.' },
  'SWARM-C-002': { classification: 'no_task_required', disposition: 'administrative_git_sync', confidence: 'high', rationale: 'The selected action is pushing an already-created commit e23783f to origin/master. The commit is an ancestor of origin/master; this is repository synchronization, not a new engineering task.', reviewFlags: ['Selected option remains standard_task_promotion even though the action is administrative.'] },
  'SWARM-C-003': { classification: 'matched_task', disposition: 'pre_existing_task_already_complete', confidence: 'high', taskLinks: [{ taskId: 216, relation: 'implementation', evidenceBasis: 'Task #216 title and commit 04a92e9 identify quota-ledger lease for queue runs and generation-checked pool-calls writes.' }], rationale: 'The selected lease/CAS slice was already implemented by task #216 and commit 04a92e9 on 2026-11-25, completed before the case was decided on 2026-11-29. The later b57e972 commit is separate lock-corruption/lease-loss hardening.', reviewFlags: ['This case selected work that was already complete; do not create a duplicate task or replay the change.'] },
  'SWARM-C-004': { classification: 'no_task_required', disposition: 'administrative_git_sync', confidence: 'high', rationale: 'The selected action is pushing commit b57e972 to origin/master. The commit is an ancestor of origin/master; no new engineering task is required.', reviewFlags: ['Selected option remains standard_task_promotion even though the action is administrative.'] },
  'SWARM-C-005': { classification: 'matched_task', disposition: 'pre_existing_tasks_already_complete', confidence: 'high', taskLinks: [{ taskId: 231, relation: 'promotion_authority_unification', evidenceBasis: 'Task #231 explicitly unifies case promotion authority on the governed SQLite store; commit 88aa390.' }, { taskId: 235, relation: 'case_home_unification', evidenceBasis: 'Task #235 explicitly implements full case-home unification onto SQLite; commit e3b89f6.' }], rationale: 'The two directly matching case-home tasks were already complete before this case was decided. Commit 38b5dfd adds subsequent finalized/orphan guards.', reviewFlags: ['The live architecture treats db/cases.js as promotion authority and the state-root case-registry database as a findings projection; do not merge these stores by table name.'] },
  'SWARM-C-006': { classification: 'no_task_required', disposition: 'administrative_git_sync', confidence: 'high', rationale: 'The selected action is pushing commit 38b5dfd to origin/master. The commit is an ancestor of origin/master; no new engineering task is required.', reviewFlags: ['Selected option remains standard_task_promotion even though the action is administrative.'] },
  'SWARM-C-007': { classification: 'task_likely_exists_but_link_missing', disposition: 'implementation_commit_without_case_task', confidence: 'high', relatedTaskIds: [208], rationale: 'Commit 957fde2 makes createCaseOrTask canonical, retains createWorkItem only as a compatibility alias, and adds a test explicitly named SWARM-C-007. Task #208 is the earlier registry-lattice foundation, not a dedicated task for this later naming-collision resolution.', reviewFlags: ['Task #208 is context/predecessor evidence only; no dedicated task row for the SWARM-C-007 refinement was found.'] },
  'SWARM-C-008': { classification: 'no_task_required', disposition: 'administrative_multi_repo_sync', confidence: 'medium', rationale: 'The selected action pushes root commit ed97a0e and StrideCtl commit 98ac672. Both are ancestors of their respective origin branches. The additional Dropbox sync claim was not independently verified.', reviewFlags: ['Git synchronization is verified; Dropbox synchronization remains unverified.', 'Selected option remains standard_task_promotion even though the action is administrative.'] },
  'SWARM-C-009': { classification: 'evidence_insufficient', disposition: 'partial_implementation_and_unverified_cron_guard', confidence: 'high', relatedTaskIds: [328], rationale: 'The M03 verifier implementation exists as commit 581718d on origin/main. Task #328 is only a planning task for STRIDECTL-M03-ADAPTER-VERIFY. The selected sequence also required a flock -n cron guard, but no such entry was found in the sunilkr user crontab and no tracked repository guard was found.', reviewFlags: ['M03 build is present, but no dedicated implementation task row was found.', 'The flock -n cron guard is not evidenced; the current user crontab contains only the Dropbox keepalive entry. System-wide scheduler state was not exhaustively inspected.'] },
  'SWARM-C-010': { classification: 'no_task_required', disposition: 'administrative_git_sync', confidence: 'high', rationale: 'The selected action is pushing StrideCtl commit 581718d to origin/main. The commit is an ancestor of origin/main; no new engineering task is required.', reviewFlags: ['Selected option remains standard_task_promotion even though the action is administrative.'] },
  'WFL-C-309': { classification: 'matched_task', disposition: 'existing_task_complete', confidence: 'high', taskLinks: [{ taskId: 308, relation: 'implementation', evidenceBasis: 'Task title explicitly identifies WFL-309; commit abd916e implements the zero-token scanner and commit e0ccf16 adds the preflight translation layer.' }], rationale: 'Task #308 is the matching workflow implementation task and is done. Its project label is workspace while the case project is curl-ai-bridge.', reviewFlags: ['Task #308 is labelled project workspace while the case project is curl-ai-bridge; validate the legacy project alias before any future association.'] }
}
const commitMap = {
  'AUTH-C-308': [{ repo: 'mpw', commit: '19648fde7bf1aa9830be60bd7067ccbffe5528ab' }],
  'CACHE-C-314': [{ repo: 'mpw', commit: '1177828' }],
  'MEAS-C-311': [{ repo: 'mpw', commit: '4df4bf6' }, { repo: 'mpw', commit: '250443e' }],
  'MEAS-C-312': [{ repo: 'mpw', commit: '2359b59a421d67c240b896592b1d2452a596ebbd' }],
  'SCHED-C-321': [{ repo: 'mpw', commit: 'b487864' }, { repo: 'mpw', commit: '8765850' }, { repo: 'mpw', commit: '79146ac' }],
  'SESS-C-315': [{ repo: 'mpw', commit: 'be99a2f' }],
  'STRIDE-C-001': [{ repo: 'stridectl', commit: '4f9d026' }, { repo: 'stridectl', commit: '6167333' }],
  'STRIDE-C-002': [{ repo: 'stridectl', commit: '8205740' }],
  'SWARM-C-001': [{ repo: 'mpw', commit: '33366fe' }],
  'SWARM-C-002': [{ repo: 'mpw', commit: 'e23783f' }],
  'SWARM-C-003': [{ repo: 'mpw', commit: '04a92e9' }],
  'SWARM-C-004': [{ repo: 'mpw', commit: 'b57e972' }],
  'SWARM-C-005': [{ repo: 'mpw', commit: '88aa390' }, { repo: 'mpw', commit: 'e3b89f6' }, { repo: 'mpw', commit: '38b5dfd' }],
  'SWARM-C-006': [{ repo: 'mpw', commit: '38b5dfd' }],
  'SWARM-C-007': [{ repo: 'mpw', commit: '957fde2' }],
  'SWARM-C-008': [{ repo: 'mpw', commit: 'ed97a0e' }, { repo: 'stridectl', commit: '98ac672' }],
  'SWARM-C-009': [{ repo: 'stridectl', commit: '581718d' }],
  'SWARM-C-010': [{ repo: 'stridectl', commit: '581718d' }],
  'WFL-C-309': [{ repo: 'mpw', commit: 'abd916e' }, { repo: 'mpw', commit: 'e0ccf16' }]
}
function gitOutput(repo, args) {
  try { return execFileSync('git', ['-c', 'safe.directory=' + repo, '-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
}
function gitSucceeds(repo, args) {
  try { execFileSync('git', ['-c', 'safe.directory=' + repo, '-C', repo, ...args], { stdio: 'ignore' }); return true } catch { return false }
}
function verifyCommit({ repo, commit }, repoPaths) {
  const repoPath = repoPaths[repo]
  if (!repoPath || !existsSync(join(repoPath, '.git'))) return { repo, commit, localPresent: false, localAncestor: false, remoteAncestor: false }
  const full = gitOutput(repoPath, ['rev-parse', '--verify', commit + '^{commit}'])
  if (!full) return { repo, commit, localPresent: false, localAncestor: false, remoteAncestor: false }
  const remoteRef = repo === 'stridectl' ? 'origin/main' : 'origin/master'
  return { repo, commit: full.slice(0, 12), localPresent: true, localAncestor: gitSucceeds(repoPath, ['merge-base', '--is-ancestor', full, 'HEAD']), remoteAncestor: gitSucceeds(repoPath, ['merge-base', '--is-ancestor', full, remoteRef]) }
}
export function runCasePromotionEvidenceReconcile({
  databasePath = appDbPath,
  repoPaths = repos,
  assessmentMap = assessments,
  outputDir = resolve(root, 'docs/checkpoints'),
  writeReport = false,
  capturedAt = new Date().toISOString()
} = {}) {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('query_only = ON')
    const cases = db.prepare('SELECT c.case_id,c.project_id,c.title,c.status,c.created_at,c.decided_at,c.decided_by,c.decision_authorization_ref,c.selected_option_key,o.title AS option_title,o.summary AS option_summary,o.expected_task_count,o.governance_mode,(SELECT COUNT(*) FROM case_events e WHERE e.case_id=c.case_id) AS event_count,(SELECT COUNT(*) FROM case_evidence e WHERE e.case_id=c.case_id) AS evidence_count FROM cases c JOIN case_options o ON o.case_id=c.case_id AND o.option_key=c.selected_option_key WHERE o.governance_mode=\'standard_task_promotion\' ORDER BY c.case_id').all()
    const closedAtQuery = db.prepare('SELECT MAX(occurred_at) AS closed_at FROM case_events WHERE case_id=? AND event_type=?')
    for (const row of cases) row.closed_at = closedAtQuery.get(row.case_id, 'closed').closed_at
    const tasks = db.prepare('SELECT id,project,status,title,created_at,updated_at,registered_by,governed,origin_job_id,agent_run_id FROM tasks ORDER BY id').all()
    const casePromotions = db.prepare('SELECT case_id,task_id,selected_option_key,promoted_at,authorization_ref FROM case_promotions ORDER BY case_id,task_index').all()
    const evidence = db.prepare('SELECT case_id,source_type,source_ref,hash_status FROM case_evidence ORDER BY case_id,evidence_id').all()
    const evidenceByCase = new Map()
    for (const row of evidence) { const list = evidenceByCase.get(row.case_id) ?? []; list.push(row); evidenceByCase.set(row.case_id, list) }
    for (const row of cases) {
      const records = evidenceByCase.get(row.case_id) ?? []
      row.evidence_hash_states = records.reduce((out, item) => { out[item.hash_status] = (out[item.hash_status] ?? 0) + 1; return out }, {})
    }
    const commitEvidence = Object.fromEntries(Object.entries(commitMap).map(([caseId, commits]) => [caseId, commits.map((item) => verifyCommit(item, repoPaths))]))
    const report = buildCasePromotionEvidenceReport({
      capturedAt, cases, tasks, casePromotions, assessments: assessmentMap, commitEvidence,
      externalChecks: {
        'SWARM-C-009': { userCrontabChecked: true, flockGuardFound: false, note: 'sunilkr user crontab contains only the Dropbox keepalive; no flock -n swarm guard was found. Tracked repository search also found no flock cron guard. System-wide scheduler state was not exhaustively inspected.' },
        'SWARM-C-008': { gitPushesVerified: true, dropboxSyncVerified: false, note: 'Both commits are ancestors of their origin branches; Dropbox synchronization was not inspected.' }
      }
    })
    const base = join(outputDir, 'SWARM-CONSOLIDATION-004-CASE-PROMOTION-EVIDENCE')
    if (writeReport) {
      mkdirSync(dirname(base), { recursive: true })
      writeFileSync(base + '.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o644 })
      writeFileSync(base + '.md', renderCasePromotionEvidenceMarkdown(report), { mode: 0o644 })
    }
    return { ok: true, report: writeReport ? base + '.json' : null, summary: report.summary, commitVerification: Object.values(commitEvidence).flat(), writesPerformed: report.writesPerformed }
  } finally { db.close() }
}

export function main(args = process.argv.slice(2), { stdout = process.stdout, ...dependencies } = {}) {
  const outputDirFlag = args.indexOf('--output-dir')
  if (outputDirFlag >= 0 && !args[outputDirFlag + 1]) throw new Error('case_promotion_output_dir_missing')
  const result = runCasePromotionEvidenceReconcile({
    ...dependencies,
    outputDir: outputDirFlag >= 0 ? resolve(args[outputDirFlag + 1]) : resolve(root, 'docs/checkpoints'),
    writeReport: args.includes('--write-report')
  })
  stdout.write(JSON.stringify(result, null, 2) + '\n')
  return result
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

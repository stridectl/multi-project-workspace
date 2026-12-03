#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statePaths } from './swarm-state-paths.mjs'
import { buildRegistryReconciliationReport, renderRegistryReconciliationMarkdown } from '../apps/api/src/toolchain/dispatch/registry-reconciliation.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readJsonRecords = (dir) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => JSON.parse(readFileSync(join(dir, entry.name), 'utf8')))
}
const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
const countTable = (db, name) => tableExists(db, name) ? Number(db.prepare('SELECT COUNT(*) AS n FROM "' + name + '"').get().n) : 0
const readSqlite = (path, fn) => {
  if (!existsSync(path)) return { exists: false, value: null }
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON')
    return { exists: true, value: fn(db) }
  } finally {
    db.close()
  }
}
const dbPath = resolve(repoRoot, process.env.DATABASE_PATH || 'apps/api/data/workspace.sqlite')
const state = statePaths()
const app = readSqlite(dbPath, (db) => ({
  tasks: db.prepare('SELECT id,title,project,status,parent_task_id,origin_job_id,agent_run_id,updated_at FROM tasks ORDER BY id').all(),
  governedCases: db.prepare('SELECT case_id,project_id,status,version,recommendation_option_key,selected_option_key,decision_authorization_ref FROM cases ORDER BY case_id').all(),
  casePromotions: tableExists(db, 'case_promotions')
    ? db.prepare('SELECT case_id,task_id,project_id,authorization_ref,promoted_at FROM case_promotions ORDER BY case_id,task_index').all()
    : [],
  selectedCaseOptions: db.prepare("SELECT c.case_id,c.status,c.selected_option_key,o.expected_task_count,o.governance_mode FROM cases c JOIN case_options o ON o.case_id=c.case_id AND o.option_key=c.selected_option_key WHERE c.selected_option_key IS NOT NULL ORDER BY c.case_id").all(),
  agentRuns: db.prepare('SELECT id,task_id,state,primary_agent_id,reviewer_agent_id FROM agent_runs ORDER BY id').all(),
  agentAgents: db.prepare('SELECT id,run_id,role FROM agent_agents ORDER BY run_id,id').all(),
  appCaseProjectionRows: countTable(db, 'case_registry_records')
}))
if (!app.exists) throw new Error('application_database_missing:' + dbPath)
const findingsPath = join(state.casesDir, 'cases.sqlite')
const findings = readSqlite(findingsPath, (db) => {
  if (!tableExists(db, 'case_registry_records')) return []
  return db.prepare('SELECT case_id,payload_json FROM case_registry_records ORDER BY case_id').all()
    .map((row) => JSON.parse(row.payload_json))
})
const report = buildRegistryReconciliationReport({
  capturedAt: new Date().toISOString(),
  paths: {
    applicationDatabase: dbPath,
    stateRoot: state.root,
    findingsDatabase: findingsPath,
    jobRegistry: state.jobsDir,
    workItemRegistry: state.workItemsDir
  },
  tasks: app.value.tasks,
  governedCases: app.value.governedCases,
  casePromotions: app.value.casePromotions,
  selectedCaseOptions: app.value.selectedCaseOptions,
  agentRuns: app.value.agentRuns,
  agentAgents: app.value.agentAgents,
  findingsCases: findings.value ?? [],
  jobs: readJsonRecords(state.jobsDir),
  workItems: readJsonRecords(state.workItemsDir),
  queueActive: readJsonRecords(state.queueActiveDir),
  queueArchive: readJsonRecords(join(state.queueDir, 'archive')),
  appCaseProjectionRows: app.value.appCaseProjectionRows,
  findingsStoreExists: findings.exists,
  jobRegistryExists: existsSync(state.jobsDir),
  workItemRegistryExists: existsSync(state.workItemsDir)
})
const output = JSON.stringify(report, null, 2) + '\n'
if (process.argv.includes('--write-report')) {
  const base = join(repoRoot, 'docs/checkpoints/SWARM-CONSOLIDATION-003-RECONCILIATION')
  mkdirSync(dirname(base), { recursive: true })
  writeFileSync(base + '.json', output, { mode: 0o644 })
  writeFileSync(base + '.md', renderRegistryReconciliationMarkdown(report), { mode: 0o644 })
  process.stdout.write(JSON.stringify({ ok: true, report: base + '.json', markdown: base + '.md', fingerprint: report.fingerprint, counts: report.counts }, null, 2) + '\n')
} else {
  process.stdout.write(output)
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

/**
 * scripts/registry-reconciliation-preview.mjs is a CLI-only module: it has
 * NO exports and runs its whole pipeline at module top level on execution.
 * It resolves DATABASE_PATH (default apps/api/data/workspace.sqlite under
 * the repo root), reads the application SQLite DB read-only, reads the
 * findings DB at <state>/queue/cases/cases.sqlite (legacy) or
 * <state>/active/queue/cases/cases.sqlite (canonical), inventories JSON
 * registries (jobs/work-items/queue active+archive), delegates to
 * buildRegistryReconciliationReport, then either prints the report JSON
 * to stdout or, with --write-report, writes
 * docs/checkpoints/SWARM-CONSOLIDATION-003-RECONCILIATION.{json,md}
 * under the repo root and prints a small summary.
 * These tests therefore drive it as a subprocess against throwaway
 * temp databases/state roots and assert on exit code, stdout JSON and
 * (for --write-report, with backup/restore) the files it writes.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = resolveRoot()
function resolveRoot() { return path.resolve(HERE, '..') }
const SCRIPT = path.join(ROOT, 'scripts', 'registry-reconciliation-preview.mjs')
const CHECKPOINT_BASE = path.join(ROOT, 'docs', 'checkpoints', 'SWARM-CONSOLIDATION-003-RECONCILIATION')
const STRIPPED = ['DATABASE_PATH', 'SWARM_STATE_DIR', 'SWARM_STATE_ROOT', 'SWARM_STATE_LAYOUT']

function tmpRoot(t, prefix = 'registry-recon-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function envFor(overrides = {}) {
  const env = { ...process.env }
  for (const k of STRIPPED) delete env[k]
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k]; else env[k] = String(v)
  }
  return env
}
function runScript({ cwd, env, args = [] } = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', cwd: cwd || ROOT, env: envFor(env), timeout: 30_000,
  })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error }
}
function runOk(opts) {
  const res = runScript(opts)
  assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`)
  return { ...res, report: JSON.parse(res.stdout) }
}
const sha256File = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')

function createAppDb(dbPath, seed = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(dbPath + suffix, { force: true })
  const db = new DatabaseSync(dbPath)
  try {
    const omit = new Set(seed.omitTables || [])
    const has = (n) => !omit.has(n)
    if (has('tasks')) db.exec(`CREATE TABLE tasks (id TEXT, title TEXT, project TEXT, status TEXT,
      parent_task_id TEXT, origin_job_id TEXT, agent_run_id TEXT, updated_at TEXT)`)
    if (has('cases')) db.exec(`CREATE TABLE cases (case_id TEXT, project_id TEXT, status TEXT,
      version INTEGER, recommendation_option_key TEXT, selected_option_key TEXT, decision_authorization_ref TEXT)`)
    if (has('case_options')) db.exec(`CREATE TABLE case_options (case_id TEXT, option_key TEXT,
      expected_task_count TEXT, governance_mode TEXT)`)
    if (seed.promotions != null && has('case_promotions')) {
      const idx = seed.promotionTaskIndex === false ? '' : ', task_index INTEGER'
      db.exec(`CREATE TABLE case_promotions (case_id TEXT, task_id TEXT, project_id TEXT,
        authorization_ref TEXT, promoted_at TEXT${idx})`)
    }
    if (has('agent_runs')) db.exec(`CREATE TABLE agent_runs (id TEXT, task_id TEXT, state TEXT,
      primary_agent_id TEXT, reviewer_agent_id TEXT)`)
    if (has('agent_agents')) db.exec(`CREATE TABLE agent_agents (id TEXT, run_id TEXT, role TEXT)`)
    if (seed.projectionRows != null && has('case_registry_records')) {
      db.exec(`CREATE TABLE case_registry_records (case_id TEXT, payload_json TEXT)`)
      const ins = db.prepare('INSERT INTO case_registry_records VALUES (?, ?)')
      for (let i = 0; i < seed.projectionRows; i++) ins.run(`proj-${i}`, '{}')
    }
    const insTask = has('tasks') && db.prepare(`INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)`)
    for (const r of seed.tasks || []) insTask.run(r.id ?? null, r.title ?? 't', r.project ?? 'p', r.status ?? 'open', r.parent_task_id ?? null, r.origin_job_id ?? null, r.agent_run_id ?? null, r.updated_at ?? '2026-01-01T00:00:00Z')
    if (has('cases')) {
      const ins = db.prepare('INSERT INTO cases VALUES (?,?,?,?,?,?,?)')
      for (const r of seed.cases || []) ins.run(r.case_id, r.project_id ?? 'p', r.status ?? 'open', r.version ?? 1, r.recommendation_option_key ?? null, r.selected_option_key ?? null, r.decision_authorization_ref ?? null)
    }
    if (has('case_options')) {
      const ins = db.prepare('INSERT INTO case_options VALUES (?,?,?,?)')
      for (const r of seed.caseOptions || []) ins.run(r.case_id, r.option_key, String(r.expected_task_count ?? '1'), r.governance_mode ?? 'standard_task_promotion')
    }
    if (seed.promotions != null && has('case_promotions')) {
      for (const r of seed.promotions) {
        if (seed.promotionTaskIndex === false) db.prepare('INSERT INTO case_promotions VALUES (?,?,?,?,?)').run(r.case_id, r.task_id, r.project_id ?? 'p', r.authorization_ref ?? 'auth', r.promoted_at ?? '2026-01-01T00:00:00Z')
        else db.prepare('INSERT INTO case_promotions VALUES (?,?,?,?,?,?)').run(r.case_id, r.task_id, r.project_id ?? 'p', r.authorization_ref ?? 'auth', r.promoted_at ?? '2026-01-01T00:00:00Z', r.task_index ?? 0)
      }
    }
    if (has('agent_runs')) {
      const ins = db.prepare('INSERT INTO agent_runs VALUES (?,?,?,?,?)')
      for (const r of seed.agentRuns || []) ins.run(r.id, r.task_id ?? null, r.state ?? 'completed', r.primary_agent_id ?? null, r.reviewer_agent_id ?? null)
    }
    if (has('agent_agents')) {
      const ins = db.prepare('INSERT INTO agent_agents VALUES (?,?,?)')
      for (const r of seed.agentAgents || []) ins.run(r.id, r.run_id, r.role)
    }
  } finally { db.close() }
  return dbPath
}
function createFindingsDb(casesDir, records, { omitTable = false } = {}) {
  fs.mkdirSync(casesDir, { recursive: true })
  const dbPath = path.join(casesDir, 'cases.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    if (!omitTable) {
      db.exec('CREATE TABLE case_registry_records (case_id TEXT, payload_json TEXT)')
      const ins = db.prepare('INSERT INTO case_registry_records VALUES (?, ?)')
      for (const r of records || []) ins.run(String(r.id), typeof r === 'string' ? r : JSON.stringify(r))
    }
  } finally { db.close() }
  return dbPath
}
function writeJsonDir(dir, entries = []) {
  fs.mkdirSync(dir, { recursive: true })
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.dir) { fs.mkdirSync(p, { recursive: true }); continue }
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, typeof e.value === 'string' ? e.value : JSON.stringify(e.value))
  }
  return dir
}
const legacyDirs = (root) => ({
  casesDir: path.join(root, 'queue', 'cases'),
  jobsDir: path.join(root, 'registries', 'jobs'),
  workItemsDir: path.join(root, 'registries', 'work-items'),
  queueActiveDir: path.join(root, 'queue', 'active'),
  queueArchiveDir: path.join(root, 'queue', 'archive'),
})
const canonicalDirs = (root) => ({
  casesDir: path.join(root, 'active', 'queue', 'cases'),
  jobsDir: path.join(root, 'registries', 'jobs'),
  workItemsDir: path.join(root, 'registries', 'work-items'),
  queueActiveDir: path.join(root, 'active', 'queue', 'active'),
  queueArchiveDir: path.join(root, 'active', 'queue', 'archive'),
})
function emptyFixture(t) {
  const dir = tmpRoot(t)
  const stateRoot = path.join(dir, 'state')
  const appDb = createAppDb(path.join(dir, 'app.sqlite'), {})
  return { dir, stateRoot, appDb, dirs: legacyDirs(stateRoot), env: { DATABASE_PATH: appDb, SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'legacy' } }
}
function seedHappy(fx) {
  createAppDb(fx.appDb, {
    tasks: [
      { id: 'task-1', title: 'Parent', status: 'done' },
      { id: 'task-2', title: 'Child', status: 'open', parent_task_id: 'task-1', origin_job_id: 'job-1' },
    ],
    cases: [
      { case_id: 'CASE-1', status: 'decided', version: 2, recommendation_option_key: 'opt-1', selected_option_key: 'opt-1', decision_authorization_ref: 'auth-1' },
      { case_id: 'CASE-2', status: 'open', version: 1 },
      { case_id: 'CASE-3', status: 'decided', version: 1, recommendation_option_key: 'opt-x', selected_option_key: 'opt-x', decision_authorization_ref: 'auth-3' },
    ],
    caseOptions: [
      { case_id: 'CASE-1', option_key: 'opt-1', expected_task_count: '1', governance_mode: 'standard_task_promotion' },
      { case_id: 'CASE-3', option_key: 'opt-x', expected_task_count: '0', governance_mode: 'no_task_required' },
    ],
    promotions: [{ case_id: 'CASE-1', task_id: 'task-2', authorization_ref: 'auth-1', task_index: 0 }],
    agentRuns: [{ id: 'run-1', task_id: 'task-1', state: 'completed', primary_agent_id: 'agent-1', reviewer_agent_id: 'agent-2' }],
    agentAgents: [
      { id: 'agent-1', run_id: 'run-1', role: 'parent' },
      { id: 'agent-2', run_id: 'run-1', role: 'reviewer' },
      { id: 'agent-3', run_id: 'run-1', role: 'worker' },
    ],
    projectionRows: 2,
  })
  createFindingsDb(fx.dirs.casesDir, [{ id: 'CASE-1', state: 'observed' }, { id: 'CASE-9', state: 'pending' }])
  writeJsonDir(fx.dirs.jobsDir, [{ name: 'job-1.json', value: { jobId: 'job-1', taskId: 'task-2' } }])
  writeJsonDir(fx.dirs.workItemsDir, [{ name: 'wi-1.json', value: { workItemId: 'wi-1', jobId: 'job-1' } }])
  writeJsonDir(fx.dirs.queueActiveDir, [{ name: 'q1.json', value: { taskId: 'task-1', state: 'queued', jobs: [{}, {}], queue: [1, 2, 3] } }])
  writeJsonDir(fx.dirs.queueArchiveDir, [{ name: 'q2.json', value: { taskId: 'task-99', state: 'archived' } }])
}
const codes = (report) => report.conflicts.map((c) => c.code)

// ---------------------------------------------------------------------------
// Missing / misresolved application database
// ---------------------------------------------------------------------------
test('missing application DB fails with application_database_missing:<resolved path>', (t) => {
  const fx = emptyFixture(t)
  const missing = path.join(fx.dir, 'nope.sqlite')
  const res = runScript({ env: { ...fx.env, DATABASE_PATH: missing } })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /application_database_missing:/)
  assert.ok(res.stderr.includes(missing), res.stderr)
})

test('relative DATABASE_PATH resolves against repo root, not cwd', (t) => {
  const fx = emptyFixture(t)
  const rel = 'definitely-missing-recon-fixture.sqlite'
  const res = runScript({ cwd: fx.dir, env: { ...fx.env, DATABASE_PATH: rel } })
  assert.notEqual(res.status, 0)
  assert.ok(res.stderr.includes(path.join(ROOT, rel)), res.stderr)
  assert.ok(!res.stderr.includes(path.join(fx.dir, rel)), res.stderr)
})

test('unset/empty DATABASE_PATH defaults to repo apps/api/data/workspace.sqlite', (t) => {
  const fx = emptyFixture(t)
  const def = path.join(ROOT, 'apps', 'api', 'data', 'workspace.sqlite')
  if (fs.existsSync(def)) { t.skip('default app DB exists in this checkout'); return }
  for (const value of [undefined, '']) {
    const res = runScript({ env: { ...fx.env, DATABASE_PATH: value } })
    assert.notEqual(res.status, 0)
    assert.ok(res.stderr.includes('application_database_missing:' + def), res.stderr)
  }
})

test('app DB missing a required table (agent_runs) fails with a sqlite error', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, { omitTables: ['agent_runs'] })
  const res = runScript({ env: fx.env })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /no such table: agent_runs/)
})

test('case_promotions present without task_index column fails (ORDER BY task_index)', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, { promotions: [], promotionTaskIndex: false })
  const res = runScript({ env: fx.env })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /no such column: task_index/)
})

// ---------------------------------------------------------------------------
// Empty snapshot: missing optional tables/dirs are tolerated
// ---------------------------------------------------------------------------
test('empty DB + no findings DB + no registry dirs yields a zeroed report', (t) => {
  const fx = emptyFixture(t)
  const { report, stdout } = runOk({ env: fx.env })
  assert.ok(stdout.endsWith('\n'))
  assert.ok(stdout.startsWith('{\n  "schema": "registry-reconciliation-report/v1"'))
  assert.equal(report.schema, 'registry-reconciliation-report/v1')
  assert.equal(report.mode, 'read-only-snapshot')
  assert.equal(report.registryWritesPerformed, 0)
  assert.match(report.capturedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.match(report.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(report.paths.applicationDatabase, fx.appDb)
  assert.equal(report.paths.stateRoot, fx.stateRoot)
  assert.equal(report.paths.findingsDatabase, path.join(fx.dirs.casesDir, 'cases.sqlite'))
  assert.equal(report.paths.jobRegistry, fx.dirs.jobsDir)
  assert.equal(report.paths.workItemRegistry, fx.dirs.workItemsDir)
  assert.equal(report.counts.tasks, 0)
  assert.equal(report.counts.governedCases, 0)
  assert.equal(report.counts.casePromotions, 0)
  assert.equal(report.counts.appCaseProjectionRows, 0)
  assert.equal(report.counts.findingsCases, 0)
  assert.equal(report.counts.findingsStoreExists, false)
  assert.equal(report.counts.jobs, 0)
  assert.equal(report.counts.workItems, 0)
  assert.equal(report.counts.queueActive, 0)
  assert.equal(report.counts.queueArchive, 0)
  assert.equal(report.counts.agentRuns, 0)
  assert.deepEqual(report.identityCrosswalk.governedAndFindingsShared, [])
  for (const code of ['no_governed_case_promotions_recorded', 'application_db_case_projection_empty',
    'job_registry_directory_absent', 'work_item_registry_directory_absent']) {
    assert.ok(codes(report).includes(code), `missing conflict ${code}`)
    assert.equal(report.conflicts.find((c) => c.code === code).severity, 'info')
  }
})

test('findings DB present but without case_registry_records table reads as []', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, { cases: [{ case_id: 'CASE-1', status: 'open' }] })
  createFindingsDb(fx.dirs.casesDir, null, { omitTable: true })
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.findingsStoreExists, true)
  assert.equal(report.counts.findingsCases, 0)
  assert.deepEqual(report.identityCrosswalk.governedOnly, ['CASE-1'])
  assert.ok(codes(report).includes('governed_case_without_findings_projection'))
})

// ---------------------------------------------------------------------------
// Fully seeded snapshot
// ---------------------------------------------------------------------------
test('seeded legacy snapshot: counts, crosswalk, links, audits, read-only DBs', (t) => {
  const fx = emptyFixture(t)
  seedHappy(fx)
  const appHash = sha256File(fx.appDb)
  const findingsDb = path.join(fx.dirs.casesDir, 'cases.sqlite')
  const findingsHash = sha256File(findingsDb)
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.tasks, 2)
  assert.equal(report.counts.tasksWithParent, 1)
  assert.deepEqual(report.counts.taskStatus, { done: 1, open: 1 })
  assert.equal(report.counts.governedCases, 3)
  assert.equal(report.counts.casesWithRecommendation, 2)
  assert.equal(report.counts.casesWithSelection, 2)
  assert.equal(report.counts.casesWithoutSelection, 1)
  assert.equal(report.counts.selectedStandardPromotionCases, 1)
  assert.equal(report.counts.selectedNoTaskRequiredCases, 1)
  assert.equal(report.counts.selectedCasesWithoutPromotion, 0)
  assert.equal(report.counts.casePromotions, 1)
  assert.equal(report.counts.appCaseProjectionRows, 2)
  assert.equal(report.counts.findingsCases, 2)
  assert.equal(report.counts.findingsStoreExists, true)
  assert.equal(report.counts.caseIdentityOverlap, 1)
  assert.deepEqual(report.identityCrosswalk.governedAndFindingsShared, ['CASE-1'])
  assert.deepEqual(report.identityCrosswalk.governedOnly, ['CASE-2', 'CASE-3'])
  assert.deepEqual(report.identityCrosswalk.findingsOnly, ['CASE-9'])
  assert.deepEqual(report.identityCrosswalk.queueIdMatches.activeToApplicationTask, ['task-1'])
  assert.deepEqual(report.identityCrosswalk.queueIdMatches.archiveToApplicationTask, [])
  assert.equal(report.counts.jobs, 1)
  assert.equal(report.counts.workItems, 1)
  assert.equal(report.counts.queueActive, 1)
  assert.equal(report.counts.queueActiveEmbeddedJobs, 2)
  assert.equal(report.counts.queueActiveEmbeddedEntries, 3)
  assert.equal(report.counts.queueArchive, 1)
  assert.equal(report.counts.agentRuns, 1)
  assert.equal(report.counts.agentAgents, 3)
  assert.deepEqual(report.agentRunAudit, [{
    runId: 'run-1', taskId: 'task-1', state: 'completed',
    parentCount: 1, reviewerCount: 1, workerCount: 1, primaryMatches: true, reviewerMatches: true,
  }])
  assert.deepEqual(report.taskOriginReferences, [{ taskId: 'task-2', originJobId: 'job-1' }])
  const rels = report.bridgePreview.links.map((l) => l.relation)
  for (const r of ['parent-task', 'job-task', 'work-item-job', 'case-promotion-task']) assert.ok(rels.includes(r), r)
  assert.ok(codes(report).includes('task_origin_job_reference_requires_semantic_resolution'))
  assert.ok(codes(report).includes('archive_queue_uses_separate_task_id_namespace'))
  assert.ok(!codes(report).includes('active_queue_uses_separate_task_id_namespace'))
  assert.ok(!codes(report).includes('selected_case_without_promotion_record'))
  assert.ok(!codes(report).includes('no_governed_case_promotions_recorded'))
  assert.ok(!codes(report).includes('job_registry_directory_absent'))
  // read-only: neither DB's bytes changed across the run
  assert.equal(sha256File(fx.appDb), appHash)
  assert.equal(sha256File(findingsDb), findingsHash)
})

test('conflicts are sorted deterministically by severity, code, then id/taskId', (t) => {
  const fx = emptyFixture(t)
  seedHappy(fx)
  const { report } = runOk({ env: fx.env })
  const sorted = [...report.conflicts].sort((a, b) =>
    a.severity.localeCompare(b.severity) || a.code.localeCompare(b.code) ||
    String(a.id ?? a.taskId ?? '').localeCompare(String(b.id ?? b.taskId ?? '')))
  assert.deepEqual(report.conflicts, sorted)
  assert.ok(report.conflicts.length > 0)
})

test('numeric findings id matches governed case_id after String() coercion', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, { cases: [{ case_id: '42', status: 'open' }] })
  createFindingsDb(fx.dirs.casesDir, [{ id: 42, state: 'observed' }])
  const { report } = runOk({ env: fx.env })
  assert.deepEqual(report.identityCrosswalk.governedAndFindingsShared, ['42'])
  assert.deepEqual(report.identityCrosswalk.findingsOnly, [])
})

test('unknown CLI args are ignored (report still goes to stdout, exit 0)', (t) => {
  const fx = emptyFixture(t)
  const { report, stdout } = runOk({ env: fx.env, args: ['--nonsense', 'whatever'] })
  assert.equal(report.schema, 'registry-reconciliation-report/v1')
  assert.ok(stdout.endsWith('\n'))
})

// ---------------------------------------------------------------------------
// State-root resolution and layouts
// ---------------------------------------------------------------------------
test('canonical layout reads active/* cases and queue dirs, legacy decoys ignored', (t) => {
  const fx = emptyFixture(t)
  const c = canonicalDirs(fx.stateRoot)
  createFindingsDb(c.casesDir, [{ id: 'CASE-C', state: 'observed' }])
  writeJsonDir(c.queueActiveDir, [{ name: 'q.json', value: { taskId: 'canon-task', state: 'queued' } }])
  writeJsonDir(c.queueArchiveDir, [{ name: 'a.json', value: { taskId: 'canon-arch', state: 'archived' } }])
  const legacy = legacyDirs(fx.stateRoot)
  writeJsonDir(legacy.queueActiveDir, [{ name: 'q.json', value: { taskId: 'legacy-task', state: 'queued' } }])
  createFindingsDb(legacy.casesDir, [{ id: 'CASE-L', state: 'observed' }])
  const { report } = runOk({ env: { ...fx.env, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: path.join(fx.stateRoot, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: path.join(fx.stateRoot, '..', 'witness') } })
  assert.equal(report.paths.findingsDatabase, path.join(c.casesDir, 'cases.sqlite'))
  assert.equal(report.counts.findingsCases, 1)
  assert.deepEqual(report.identityCrosswalk.findingsOnly, ['CASE-C'])
  assert.equal(report.counts.queueActive, 1)
  assert.deepEqual(report.counts.queueActiveState, { queued: 1 })
  assert.deepEqual(report.counts.queueArchiveState, { archived: 1 })
})

test('legacy layout ignores canonical queue/cases decoys', (t) => {
  const fx = emptyFixture(t)
  const c = canonicalDirs(fx.stateRoot)
  createFindingsDb(c.casesDir, [{ id: 'CASE-C', state: 'observed' }])
  writeJsonDir(c.queueActiveDir, [{ name: 'q.json', value: { taskId: 'canon-task', state: 'queued' } }])
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.findingsStoreExists, false)
  assert.equal(report.counts.queueActive, 0)
})

test('SWARM_STATE_ROOT is honoured when SWARM_STATE_DIR is unset', (t) => {
  const fx = emptyFixture(t)
  const { report } = runOk({ env: { DATABASE_PATH: fx.appDb, SWARM_STATE_DIR: undefined, SWARM_STATE_ROOT: fx.stateRoot } })
  assert.equal(report.paths.stateRoot, fx.stateRoot)
})

test('SWARM_STATE_DIR takes precedence over SWARM_STATE_ROOT', (t) => {
  const fx = emptyFixture(t)
  const other = path.join(fx.dir, 'other-state')
  const { report } = runOk({ env: { ...fx.env, SWARM_STATE_ROOT: other } })
  assert.equal(report.paths.stateRoot, fx.stateRoot)
  assert.equal(report.paths.findingsDatabase, path.join(fx.dirs.casesDir, 'cases.sqlite'))
})

test('invalid SWARM_STATE_LAYOUT fails closed', (t) => {
  const fx = emptyFixture(t)
  const res = runScript({ env: { ...fx.env, SWARM_STATE_LAYOUT: 'bogus' } })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /state_layout_invalid:bogus/)
})

test('whitespace-only SWARM_STATE_DIR fails closed', (t) => {
  const fx = emptyFixture(t)
  const res = runScript({ env: { ...fx.env, SWARM_STATE_DIR: '   ' } })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /state_root_invalid/)
})

// ---------------------------------------------------------------------------
// JSON registry inventory (readJsonRecords)
// ---------------------------------------------------------------------------
test('non-.json files, uppercase .JSON and *.json directories are ignored', (t) => {
  const fx = emptyFixture(t)
  writeJsonDir(fx.dirs.jobsDir, [
    { name: 'keep.json', value: { jobId: 'job-1', taskId: null } },
    { name: 'skip.txt', value: '{not json' },
    { name: 'skip.JSON', value: '{not json' },
    { name: 'nested.json', dir: true },
  ])
  fs.writeFileSync(path.join(fx.dirs.jobsDir, 'nested.json', 'inner.json'), '{not json')
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.jobs, 1)
  assert.equal(report.counts.jobRegistryExists ?? report.counts.jobs, 1)
  assert.ok(!codes(report).includes('job_registry_directory_absent'))
})

test('invalid JSON in a jobs registry file fails the run', (t) => {
  const fx = emptyFixture(t)
  writeJsonDir(fx.dirs.jobsDir, [{ name: 'bad.json', value: '{oops' }])
  const res = runScript({ env: fx.env })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /SyntaxError|Unexpected/)
})

test('invalid JSON in queue-active fails the run', (t) => {
  const fx = emptyFixture(t)
  writeJsonDir(fx.dirs.queueActiveDir, [{ name: 'bad.json', value: '[broken' }])
  const res = runScript({ env: fx.env })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /SyntaxError|Unexpected/)
})

test('invalid payload_json in findings DB fails the run', (t) => {
  const fx = emptyFixture(t)
  fs.mkdirSync(fx.dirs.casesDir, { recursive: true })
  const db = new DatabaseSync(path.join(fx.dirs.casesDir, 'cases.sqlite'))
  db.exec('CREATE TABLE case_registry_records (case_id TEXT, payload_json TEXT)')
  db.prepare('INSERT INTO case_registry_records VALUES (?, ?)').run('CASE-1', '{bad json')
  db.close()
  const res = runScript({ env: fx.env })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /SyntaxError|Unexpected/)
})

// ---------------------------------------------------------------------------
// Duplicates and orphan links surfaced as conflicts
// ---------------------------------------------------------------------------
test('duplicate job/work-item identities produce duplicate_* conflicts', (t) => {
  const fx = emptyFixture(t)
  writeJsonDir(fx.dirs.jobsDir, [
    { name: 'a.json', value: { jobId: 'job-1', taskId: 'x' } },
    { name: 'b.json', value: { jobId: 'job-1', taskId: 'x' } },
  ])
  writeJsonDir(fx.dirs.workItemsDir, [
    { name: 'a.json', value: { workItemId: 'wi-1', jobId: 'job-1' } },
    { name: 'b.json', value: { workItemId: 'wi-1', jobId: 'job-1' } },
  ])
  const { report } = runOk({ env: fx.env })
  assert.ok(codes(report).includes('duplicate_job_id'))
  assert.ok(codes(report).includes('duplicate_work_item_id'))
  assert.ok(codes(report).includes('duplicate_identity'))
  assert.equal(report.conflicts.find((c) => c.code === 'duplicate_job_id').severity, 'error')
})

test('duplicate task ids in app DB produce duplicate_task_id', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, { tasks: [{ id: 't-1' }, { id: 't-1' }, { id: 't-2' }] })
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.tasks, 3)
  assert.ok(codes(report).includes('duplicate_task_id'))
})

test('orphan parent/job/work-item/promotion links produce bridge conflicts', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, {
    tasks: [{ id: 'task-1', parent_task_id: 'ghost-parent' }],
    cases: [{ case_id: 'CASE-1', status: 'decided', selected_option_key: 'o1' }],
    caseOptions: [{ case_id: 'CASE-1', option_key: 'o1', governance_mode: 'standard_task_promotion' }],
    promotions: [{ case_id: 'CASE-1', task_id: 'ghost-task' }],
  })
  writeJsonDir(fx.dirs.jobsDir, [{ name: 'j.json', value: { jobId: 'job-1', taskId: 'ghost-task' } }])
  writeJsonDir(fx.dirs.workItemsDir, [{ name: 'w.json', value: { workItemId: 'wi-1', jobId: 'ghost-job' } }])
  const { report } = runOk({ env: fx.env })
  for (const code of ['orphan_task_parent', 'orphan_job_task', 'orphan_work_item_job', 'orphan_case_promotion_task']) {
    assert.ok(codes(report).includes(code), code)
  }
  assert.equal(report.bridgePreview.links.length, 0)
  assert.ok(!codes(report).includes('selected_case_without_promotion_record'))
})

// ---------------------------------------------------------------------------
// Agent-run invariants and selected-case promotion gaps
// ---------------------------------------------------------------------------
test('agent violations: bad roles, orphan agent, run pointing at missing task', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, {
    tasks: [{ id: 'task-1' }],
    agentRuns: [
      { id: 'run-bad', task_id: 'ghost-task', state: 'failed', primary_agent_id: 'ghost', reviewer_agent_id: 'agent-2' },
      { id: 'run-no-task', task_id: null, state: 'queued', primary_agent_id: 'agent-9', reviewer_agent_id: null },
    ],
    agentAgents: [
      { id: 'agent-1', run_id: 'run-bad', role: 'parent' },
      { id: 'agent-1b', run_id: 'run-bad', role: 'parent' },
      { id: 'agent-2', run_id: 'run-bad', role: 'worker' },
      { id: 'agent-9', run_id: 'run-no-task', role: 'parent' },
      { id: 'agent-orphan', run_id: 'run-missing', role: 'worker' },
    ],
  })
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.agentRunsWithoutTaskLink, 1)
  assert.equal(report.counts.agentRoleInvariantViolations, 1)
  assert.ok(codes(report).includes('agent_run_role_invariant_violation'))
  assert.ok(codes(report).includes('orphan_agent_record'))
  assert.ok(codes(report).includes('agent_run_task_reference_orphan'))
  const bad = report.agentRunAudit.find((r) => r.runId === 'run-bad')
  assert.deepEqual(
    { parent: bad.parentCount, reviewer: bad.reviewerCount, worker: bad.workerCount, primary: bad.primaryMatches, reviewerOk: bad.reviewerMatches },
    { parent: 2, reviewer: 0, worker: 1, primary: false, reviewerOk: false },
  )
  const noTask = report.agentRunAudit.find((r) => r.runId === 'run-no-task')
  assert.equal(noTask.taskId, null)
  assert.equal(noTask.primaryMatches, true)
  assert.equal(noTask.reviewerMatches, true)
})

test('selected standard case without promotion is a review conflict; no-task case is not', (t) => {
  const fx = emptyFixture(t)
  createAppDb(fx.appDb, {
    cases: [
      { case_id: 'CASE-1', status: 'decided', selected_option_key: 'o1' },
      { case_id: 'CASE-2', status: 'decided', selected_option_key: 'o2' },
    ],
    caseOptions: [
      { case_id: 'CASE-1', option_key: 'o1', expected_task_count: '2', governance_mode: 'standard_task_promotion' },
      { case_id: 'CASE-2', option_key: 'o2', expected_task_count: '0', governance_mode: 'no_task_required' },
    ],
    promotions: [],
  })
  const { report } = runOk({ env: fx.env })
  assert.equal(report.counts.selectedStandardPromotionCases, 1)
  assert.equal(report.counts.selectedNoTaskRequiredCases, 1)
  assert.equal(report.counts.selectedCasesWithoutPromotion, 1)
  const hit = report.conflicts.find((c) => c.code === 'selected_case_without_promotion_record')
  assert.ok(hit)
  assert.equal(hit.severity, 'review')
  assert.equal(hit.id, 'CASE-1')
  assert.equal(String(hit.expectedTaskCount), '2')
})

// ---------------------------------------------------------------------------
// --write-report (hardcoded repo checkpoint path: backup + restore)
// ---------------------------------------------------------------------------
test('--write-report writes JSON+Markdown checkpoint and prints a summary', (t) => {
  const fx = emptyFixture(t)
  seedHappy(fx)
  const jsonPath = CHECKPOINT_BASE + '.json'
  const mdPath = CHECKPOINT_BASE + '.md'
  const backup = new Map()
  for (const p of [jsonPath, mdPath]) backup.set(p, fs.existsSync(p) ? fs.readFileSync(p) : null)
  t.after(() => {
    for (const [p, content] of backup) {
      if (content === null) fs.rmSync(p, { force: true })
      else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content) }
    }
  })
  const res = runScript({ env: fx.env, args: ['--write-report'] })
  assert.equal(res.status, 0, res.stderr)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.ok, true)
  assert.equal(summary.report, jsonPath)
  assert.equal(summary.markdown, mdPath)
  assert.match(summary.fingerprint, /^[a-f0-9]{64}$/)
  const written = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
  assert.equal(written.schema, 'registry-reconciliation-report/v1')
  assert.equal(written.fingerprint, summary.fingerprint)
  assert.deepEqual(summary.counts, written.counts)
  const md = fs.readFileSync(mdPath, 'utf8')
  assert.match(md, /# SWARM-CONSOLIDATION-003/)
  assert.ok(md.includes('Fingerprint: ' + summary.fingerprint))
  assert.ok(md.endsWith('\n'))
})







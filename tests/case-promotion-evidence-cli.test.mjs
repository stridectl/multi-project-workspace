import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { main } from '../scripts/case-promotion-evidence-reconcile.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'scripts/case-promotion-evidence-reconcile.mjs')

function fixture(caseId = 'TEST-C-001') {
  const dir = mkdtempSync(join(tmpdir(), 'case-promotion-cli-'))
  const dbPath = join(dir, 'fixture.sqlite')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE cases (
      case_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT,
      decided_by TEXT, decision_authorization_ref TEXT, selected_option_key TEXT
    );
    CREATE TABLE case_options (
      case_id TEXT NOT NULL, option_key TEXT NOT NULL, title TEXT, summary TEXT,
      expected_task_count TEXT, governance_mode TEXT
    );
    CREATE TABLE case_events (
      case_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL
    );
    CREATE TABLE case_evidence (
      case_id TEXT NOT NULL, evidence_id TEXT NOT NULL, source_type TEXT,
      source_ref TEXT, hash_status TEXT, recorded_at TEXT
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, title TEXT,
      created_at TEXT, updated_at TEXT, registered_by TEXT, governed INTEGER,
      origin_job_id TEXT, agent_run_id TEXT
    );
    CREATE TABLE case_promotions (
      case_id TEXT NOT NULL, task_id INTEGER, task_index INTEGER,
      selected_option_key TEXT, promoted_at TEXT, authorization_ref TEXT
    );
  `)
  const now = '2026-12-01T00:00:00.000Z'
  db.prepare(`INSERT INTO cases
    (case_id, project_id, title, status, created_at, decided_at, decided_by, decision_authorization_ref, selected_option_key)
    VALUES (?, 'multi-project-workspace', 'Fixture case', 'decided', ?, ?, 'operator', 'auth-fixture', 'opt-1')
  `).run(caseId, now, now)
  db.prepare(`INSERT INTO case_options
    (case_id, option_key, title, summary, expected_task_count, governance_mode)
    VALUES (?, 'opt-1', 'Sync existing commit', 'Administrative repository sync', 'one', 'standard_task_promotion')
  `).run(caseId)
  db.prepare('INSERT INTO case_events VALUES (?, ?, ?)').run(caseId, 'closed', now)
  db.prepare('INSERT INTO case_evidence VALUES (?, ?, ?, ?, ?, ?)').run(caseId, 'e-1', 'git_commit', 'abc', 'verified', now)
  db.close()
  return { dir, dbPath }
}

function runProcess(dbPath, args = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_PATH: dbPath }
  })
}

function runMain(dbPath, args = []) {
  let stdout = ''
  const result = main(args, {
    databasePath: dbPath,
    assessmentMap: {
      'TEST-C-001': {
        classification: 'no_task_required',
        disposition: 'test_fixture_only',
        rationale: 'Synthetic assessment supplied by the isolated test.',
        taskLinks: [],
        reviewFlags: []
      }
    },
    repoPaths: {},
    stdout: { write: (text) => { stdout += text } }
  })
  return { result, stdout }
}

test('CLI main reads a synthetic case and assessment from isolated fixtures', (t) => {
  const data = fixture()
  t.after(() => rmSync(data.dir, { recursive: true, force: true }))

  const { result, stdout } = runMain(data.dbPath)
  const payload = JSON.parse(stdout)
  assert.equal(payload.ok, true)
  assert.equal(result.summary.selectedStandardPromotionCases, 1)
  assert.equal(payload.writesPerformed, 0)
  assert.equal(payload.report, null)
})

test('CLI writes both reports only to the requested output directory', (t) => {
  const data = fixture()
  t.after(() => rmSync(data.dir, { recursive: true, force: true }))
  const outputDir = join(data.dir, 'reports')

  const { stdout } = runMain(data.dbPath, ['--write-report', '--output-dir', outputDir])
  const payload = JSON.parse(stdout)
  assert.equal(payload.writesPerformed, 0)
  assert.equal(payload.report, join(outputDir, 'SWARM-CONSOLIDATION-004-CASE-PROMOTION-EVIDENCE.json'))
  assert.ok(existsSync(payload.report))
  assert.ok(existsSync(payload.report.replace(/\.json$/, '.md')))
  const report = JSON.parse(readFileSync(payload.report, 'utf8'))
  assert.equal(report.cases[0].caseId, 'TEST-C-001')
})

test('CLI continues to reject cases without a static assessment', (t) => {
  const data = fixture('TEST-C-999')
  t.after(() => rmSync(data.dir, { recursive: true, force: true }))

  const result = runProcess(data.dbPath)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /case_assessment_missing:TEST-C-999/)
})

import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import Database from 'better-sqlite3'
import { createDatabase } from '../apps/api/src/database.js'
import { createCasesStore, assertValidCaseId, normalizePromotionPayload, fingerprintPromotionPayload, canonicalSerializeJson } from '../apps/api/src/db/cases.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const CLI_PATH = join(ROOT, 'scripts', 'case-registry.mjs')

let tempDir
let dbPath
let db

function runCli(args, stdin = null) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('node', [CLI_PATH, ...args], { cwd: ROOT })
    let stdout = ''
    let stderr = ''
    if (stdin) child.stdin.write(stdin)
    child.stdin.end()
    child.stdout.on('data', d => stdout += d)
    child.stderr.on('data', d => stderr += d)
    child.on('close', code => {
      if (code === 0) resolvePromise(stdout.trim())
      else reject(new Error(stderr.trim() || `exit code ${code}`))
    })
    child.on('error', reject)
  })
}

function runCliJson(args, stdin = null) {
  return runCli(args, stdin).then(out => JSON.parse(out))
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'case-registry-test-'))
  dbPath = join(tempDir, 'test.sqlite')
  db = createDatabase(dbPath)
})

afterEach(async () => {
  db.close()
  await rm(tempDir, { recursive: true, force: true })
})

describe('CLI argument parsing via subprocess', () => {
  test('create command requires case-id, project, title', async () => {
    await assert.rejects(runCli(['create']), /missing_argument/)
  })

  test('list command works without args', async () => {
    const out = await runCliJson(['list', '--database', dbPath])
    assert.deepStrictEqual(out, [])
  })

  test('get command requires case-id', async () => {
    await assert.rejects(runCli(['get']), /missing_argument:case_id/)
  })

  test('export command requires case-id', async () => {
    await assert.rejects(runCli(['export']), /missing_argument:case_id/)
  })

  test('add-option command requires key, title, governance-mode, expected-task-count, expected-version', async () => {
    await assert.rejects(runCli(['add-option', 'ABC-C-001']), /missing_argument/)
  })

  test('decide command requires operator role and auth ref', async () => {
    await runCliJson([
      'create', '--case-id', 'ABC-C-001', '--project', 'test', '--title', 'T', '--database', dbPath
    ], '{"problem_statement": "P"}')
    await assert.rejects(runCli(['decide', 'ABC-C-001', '--option', 'opt1', '--actor', 'a', '--role', 'assistant', '--authorization-ref', 'x', '--idempotency-key', 'k', '--expected-version', '1', '--database', dbPath]), { message: /case_decision_operator_required/ })
  })
})

describe('Database resolution', () => {
  test('resolveDatabase via CLI rejects missing file', async () => {
    await assert.rejects(runCli(['list', '--database', '/nonexistent.sqlite']), { message: /database_missing_or_symlink/ })
  })

  test('CLI works with temp database', async () => {
    const out = await runCliJson(['list', '--database', dbPath])
    assert.deepStrictEqual(out, [])
  })
})

describe('Case ID validation', () => {
  test('assertValidCaseId accepts valid IDs', () => {
    assert.strictEqual(assertValidCaseId('ABC-C-001'), 'ABC-C-001')
    assert.strictEqual(assertValidCaseId('MYPRJ-C-123'), 'MYPRJ-C-123')
    assert.strictEqual(assertValidCaseId('XY-C-001'), 'XY-C-001')
  })

  test('assertValidCaseId rejects invalid format', () => {
    assert.throws(() => assertValidCaseId('abc-c-001'), { message: /case_id_invalid/ })
    assert.throws(() => assertValidCaseId('ABC-C-01'), { message: /case_id_invalid/ })
    assert.throws(() => assertValidCaseId('ABC-X-001'), { message: /case_id_invalid/ })
    assert.throws(() => assertValidCaseId('ABC-C-001 '), { message: /case_id_invalid/ })
  })
})

describe('Canonical JSON serialization', () => {
  test('canonicalSerializeJson sorts object keys', () => {
    const input = { b: 1, a: 2, c: { z: 3, y: 4 } }
    const result = canonicalSerializeJson(input)
    assert.ok(result.indexOf('"a"') < result.indexOf('"b"'))
    assert.ok(result.indexOf('"y"') < result.indexOf('"z"'))
  })

  test('canonicalSerializeJson preserves array order', () => {
    const input = [3, 1, 2]
    const result = canonicalSerializeJson(input)
    assert.strictEqual(result, '[3,1,2]')
  })

  test('canonicalSerializeJson handles null and boolean', () => {
    assert.strictEqual(canonicalSerializeJson(null), 'null')
    assert.strictEqual(canonicalSerializeJson(true), 'true')
    assert.strictEqual(canonicalSerializeJson(false), 'false')
  })
})

describe('Promotion payload normalization', () => {
  test('normalizePromotionPayload normalizes valid payload', () => {
    const input = {
      case_id: 'ABC-C-001',
      project_id: 'test',
      selected_option_key: 'opt1',
      authorization_ref: 'auth-123',
      expected_generation: 5,
      tasks: [{ project: 'test', title: 'Task 1', priority: 'high', task_type: 'feature' }]
    }
    const result = normalizePromotionPayload(input)
    assert.strictEqual(result.case_id, 'ABC-C-001')
    assert.strictEqual(result.project_id, 'test')
    assert.strictEqual(result.tasks.length, 1)
    assert.strictEqual(result.tasks[0].priority, 'high')
    assert.strictEqual(result.tasks[0].task_type, 'feature')
  })

  test('normalizePromotionPayload applies defaults', () => {
    const input = {
      case_id: 'ABC-C-001',
      project_id: 'test',
      selected_option_key: 'opt1',
      authorization_ref: 'auth-123',
      tasks: [{ project: 'test', title: 'Task 1' }]
    }
    const result = normalizePromotionPayload(input)
    assert.strictEqual(result.tasks[0].priority, 'medium')
    assert.strictEqual(result.tasks[0].task_type, 'feature')
    assert.strictEqual(result.expected_generation, null)
  })

  test('normalizePromotionPayload rejects invalid payload', () => {
    assert.throws(() => normalizePromotionPayload(null), { message: /case_promotion_payload_invalid/ })
    assert.throws(() => normalizePromotionPayload({ case_id: 'ABC-C-001' }), { message: /case_project_id_invalid/ })
    assert.throws(() => normalizePromotionPayload({ case_id: 'ABC-C-001', project_id: 'test', selected_option_key: 'opt1', authorization_ref: 'a', tasks: [] }), { message: /case_promotion_tasks_empty/ })
    assert.throws(() => normalizePromotionPayload({ case_id: 'ABC-C-001', project_id: 'test', selected_option_key: 'opt1', authorization_ref: 'a', tasks: [{ project: 'test', title: 'T', id: 1 }] }), { message: /case_promotion_existing_task_id_rejected/ })
  })
})

describe('Fingerprint promotion payload', () => {
  test('fingerprintPromotionPayload produces deterministic hash', () => {
    const normalized = {
      case_id: 'ABC-C-001',
      project_id: 'test',
      selected_option_key: 'opt1',
      authorization_ref: 'auth-123',
      expected_generation: 5,
      tasks: [{ project: 'test', title: 'Task 1', priority: 'high', task_type: 'feature', description: '', acceptance_criteria: '', objectives: '', requirements: '', decisions: '', relevant_files: '', important_context: '', work_completed: '', work_active: '', work_blocked: '', next_move: '' }]
    }
    const fp1 = fingerprintPromotionPayload(normalized)
    const fp2 = fingerprintPromotionPayload(normalized)
    assert.strictEqual(fp1.sha256, fp2.sha256)
    assert.strictEqual(fp1.sha256.length, 64)
  })
})

describe('Case store operations', () => {
  let store

  beforeEach(() => {
    store = createCasesStore(db.db)
  })

  test('createCase creates a new case', () => {
    const result = store.createCase({
      caseId: 'ABC-C-001',
      projectId: 'test',
      title: 'Test Case',
      problemStatement: 'Problem description',
      actorId: 'operator',
      actorRole: 'operator'
    })
    assert.strictEqual(result.case_id, 'ABC-C-001')
    assert.strictEqual(result.project_id, 'test')
    assert.strictEqual(result.title, 'Test Case')
    assert.strictEqual(result.status, 'open')
    assert.strictEqual(result.version, 1)
  })

  test('createCase rejects duplicate case ID', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    assert.throws(() => store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' }), { message: /case_already_exists/ })
  })

  test('listCases returns empty array initially', () => {
    const cases = store.listCases()
    assert.deepStrictEqual(cases, [])
  })

  test('listCases filters by project and status', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'proj1', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.createCase({ caseId: 'ABC-C-002', projectId: 'proj2', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const proj1Cases = store.listCases({ projectId: 'proj1' })
    assert.strictEqual(proj1Cases.length, 1)
    assert.strictEqual(proj1Cases[0].case_id, 'ABC-C-001')
  })

  test('getCase returns case or null', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const c1 = store.getCase('ABC-C-001')
    assert.ok(c1)
    const c2 = store.getCase('ABC-C-999')
    assert.strictEqual(c2, null)
  })

  test('addCaseOption adds option to case', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const result = store.addCaseOption({
      caseId: 'ABC-C-001',
      optionKey: 'opt1',
      title: 'Option 1',
      summary: 'Summary',
      consequences: ['c1'],
      risks: ['r1'],
      prerequisites: ['p1'],
      expectedTaskCount: 'one',
      governanceMode: 'standard_task_promotion',
      actorId: 'operator',
      actorRole: 'operator',
      expectedVersion: 1
    })
    assert.strictEqual(result.options.length, 1)
    assert.strictEqual(result.options[0].option_key, 'opt1')
    assert.strictEqual(result.version, 2)
  })

  test('deprecateCaseOption marks option deprecated', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt2', title: 'O2', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    const result = store.deprecateCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', actorId: 'a', actorRole: 'operator', expectedVersion: 3 })
    assert.ok(result.options.find(o => o.option_key === 'opt1').deprecated_at)
    assert.strictEqual(result.version, 4)
  })

  test('addCaseEvidence adds evidence to case', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const result = store.addCaseEvidence({
      caseId: 'ABC-C-001',
      sourceType: 'test_run',
      sourceRepo: '',
      sourceRef: 'ref-1',
      summary: 'Test passed',
      artifactSha256: null,
      hashStatus: 'unhashed',
      trustNote: 'note',
      observedAt: '2026-01-01T00:00:00Z',
      recordedBy: 'operator',
      actorRole: 'auditor',
      metadata: {},
      verifyFilePath: null
    })
    assert.ok(result.evidence_id)
    assert.strictEqual(result.case.evidence.length, 1)
  })

  test('addCaseDiscussion adds discussion entry', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const result = store.addCaseDiscussion({ caseId: 'ABC-C-001', authorId: 'a', authorRole: 'operator', entryType: 'comment', body: 'Discussion body', evidenceRefs: [] })
    assert.ok(result.entry_id)
    assert.strictEqual(result.case.discussion.length, 1)
  })

  test('setCaseRecommendation sets recommendation', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    const result = store.setCaseRecommendation({ caseId: 'ABC-C-001', optionKey: 'opt1', rationale: 'Rationale', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    assert.strictEqual(result.recommendation.option_key, 'opt1')
    assert.strictEqual(result.version, 3)
  })

  test('transitionCase changes status', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt2', title: 'O2', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    store.addCaseEvidence({ caseId: 'ABC-C-001', sourceType: 'test_run', sourceRepo: '', sourceRef: 'ref', summary: 'S', artifactSha256: null, hashStatus: 'unhashed', trustNote: 'n', observedAt: '2026-01-01T00:00:00Z', recordedBy: 'a', actorRole: 'auditor', metadata: {} })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'investigating', actorId: 'a', actorRole: 'operator', expectedVersion: 3 })
    const result = store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'decision_ready', actorId: 'a', actorRole: 'operator', expectedVersion: 4 })
    assert.strictEqual(result.status, 'decision_ready')
    assert.strictEqual(result.version, 5)
  })

  test('decideCase decides the case', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt2', title: 'O2', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    store.addCaseEvidence({ caseId: 'ABC-C-001', sourceType: 'test_run', sourceRepo: '', sourceRef: 'ref', summary: 'S', artifactSha256: null, hashStatus: 'unhashed', trustNote: 'n', observedAt: '2026-01-01T00:00:00Z', recordedBy: 'a', actorRole: 'auditor', metadata: {} })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'investigating', actorId: 'a', actorRole: 'operator', expectedVersion: 3 })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'decision_ready', actorId: 'a', actorRole: 'operator', expectedVersion: 4 })
    const result = store.decideCase({ caseId: 'ABC-C-001', selectedOption: 'opt1', decisionRationale: 'Chose opt1', decisionAuthorizationRef: 'auth-1', idempotencyKey: 'idem-1', actorId: 'a', actorRole: 'operator', expectedVersion: 5 })
    assert.strictEqual(result.case.status, 'decided')
    assert.strictEqual(result.case.decision.selected_option, 'opt1')
    assert.strictEqual(result.replayed, false)
  })

  test('decideCase idempotent replay', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt2', title: 'O2', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    store.addCaseEvidence({ caseId: 'ABC-C-001', sourceType: 'test_run', sourceRepo: '', sourceRef: 'ref', summary: 'S', artifactSha256: null, hashStatus: 'unhashed', trustNote: 'n', observedAt: '2026-01-01T00:00:00Z', recordedBy: 'a', actorRole: 'auditor', metadata: {} })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'investigating', actorId: 'a', actorRole: 'operator', expectedVersion: 3 })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'decision_ready', actorId: 'a', actorRole: 'operator', expectedVersion: 4 })
    store.decideCase({ caseId: 'ABC-C-001', selectedOption: 'opt1', decisionRationale: 'Chose opt1', decisionAuthorizationRef: 'auth-1', idempotencyKey: 'idem-1', actorId: 'a', actorRole: 'operator', expectedVersion: 5 })
    const result = store.decideCase({ caseId: 'ABC-C-001', selectedOption: 'opt1', decisionRationale: 'Chose opt1', decisionAuthorizationRef: 'auth-1', idempotencyKey: 'idem-1', actorId: 'a', actorRole: 'operator', expectedVersion: 5 })
    assert.strictEqual(result.replayed, true)
  })

  test('reopenCase reopens decided case', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt1', title: 'O1', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 1 })
    store.addCaseOption({ caseId: 'ABC-C-001', optionKey: 'opt2', title: 'O2', summary: 'S', consequences: [], risks: [], prerequisites: [], expectedTaskCount: 'one', governanceMode: 'standard_task_promotion', actorId: 'a', actorRole: 'operator', expectedVersion: 2 })
    store.addCaseEvidence({ caseId: 'ABC-C-001', sourceType: 'test_run', sourceRepo: '', sourceRef: 'ref', summary: 'S', artifactSha256: null, hashStatus: 'unhashed', trustNote: 'n', observedAt: '2026-01-01T00:00:00Z', recordedBy: 'a', actorRole: 'auditor', metadata: {} })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'investigating', actorId: 'a', actorRole: 'operator', expectedVersion: 3 })
    store.transitionCase({ caseId: 'ABC-C-001', toStatus: 'decision_ready', actorId: 'a', actorRole: 'operator', expectedVersion: 4 })
    store.decideCase({ caseId: 'ABC-C-001', selectedOption: 'opt1', decisionRationale: 'R', decisionAuthorizationRef: 'auth', idempotencyKey: 'idem', actorId: 'a', actorRole: 'operator', expectedVersion: 5 })
    const result = store.reopenCase({ caseId: 'ABC-C-001', rationale: 'Reopen', actorId: 'a', actorRole: 'operator', expectedVersion: 6 })
    assert.strictEqual(result.status, 'discussing')
    assert.strictEqual(result.decision, null)
  })

  test('listCaseEvents returns events', () => {
    store.createCase({ caseId: 'ABC-C-001', projectId: 'test', title: 'T', problemStatement: 'P', actorId: 'a', actorRole: 'operator' })
    const events = store.listCaseEvents('ABC-C-001')
    assert.strictEqual(events.length, 1)
    assert.strictEqual(events[0].event_type, 'created')
  })
})

describe('CLI create case', () => {
  test('create case via CLI', async () => {
    const result = await runCliJson([
      'create',
      '--case-id', 'ABC-C-001',
      '--project', 'test',
      '--title', 'Test Case',
      '--database', dbPath
    ], '{"problem_statement": "Problem description"}')
    assert.strictEqual(result.case_id, 'ABC-C-001')
    assert.strictEqual(result.status, 'open')
  })

  test('create case via CLI with stdin problem', async () => {
    const result = await runCliJson([
      'create',
      '--case-id', 'ABC-C-002',
      '--project', 'test',
      '--title', 'Test Case 2',
      '--database', dbPath
    ], 'Problem from stdin')
    assert.strictEqual(result.case_id, 'ABC-C-002')
    assert.strictEqual(result.problem_statement, 'Problem from stdin')
  })

  test('list cases via CLI', async () => {
    await runCliJson([
      'create', '--case-id', 'ABC-C-001', '--project', 'test', '--title', 'T', '--database', dbPath
    ], '{"problem_statement": "P"}')
    await runCliJson([
      'create', '--case-id', 'ABC-C-002', '--project', 'test', '--title', 'T', '--database', dbPath
    ], '{"problem_statement": "P"}')
    const cases = await runCliJson(['list', '--database', dbPath])
    assert.strictEqual(cases.length, 2)
  })

  test('get case via CLI', async () => {
    await runCliJson([
      'create', '--case-id', 'ABC-C-001', '--project', 'test', '--title', 'T', '--database', dbPath
    ], '{"problem_statement": "P"}')
    const c = await runCliJson(['get', 'ABC-C-001', '--database', dbPath])
    assert.strictEqual(c.case_id, 'ABC-C-001')
  })

  test('export case via CLI', async () => {
    await runCliJson([
      'create', '--case-id', 'ABC-C-001', '--project', 'test', '--title', 'T', '--database', dbPath
    ], '{"problem_statement": "P"}')
    const c = await runCliJson(['export', 'ABC-C-001', '--database', dbPath])
    assert.strictEqual(c.case_id, 'ABC-C-001')
  })
})
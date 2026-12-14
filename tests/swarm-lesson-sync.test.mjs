import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  defaultLessonPaths,
  extractLessonsFromState,
  syncLessonRegister
} from '../scripts/swarm-lesson-sync.mjs'

function makeCaseRecord(id, findings = {}) {
  return { id, findings }
}

function makeFinding({ optionId = 'opt-a', ok = true, latencyMs = 10, notes = 'sandbox ok' } = {}) {
  return { optionId, ok, latencyMs, notes }
}

function makeCase({ id = 'case-1', findings = null } = {}) {
  const record = { id }
  if (findings !== null) record.findings = findings
  return record
}

function makeTask({ taskId = 'task-1', state = 'queued', parkReason = null, replanCount = 0 } = {}) {
  return { taskId, state, parkReason, replanCount }
}

function tmpDir(t, prefix = 'swarm-lesson-sync-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Build a sqlite cases store read by `readCases`. */
function writeCasesDb(casesDir, records = []) {
  fs.mkdirSync(casesDir, { recursive: true })
  const db = new DatabaseSync(path.join(casesDir, 'cases.sqlite'))
  db.exec(`CREATE TABLE IF NOT EXISTS case_registry_records (
    case_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  const now = new Date().toISOString()
  for (const record of records) {
    db.prepare(
      'INSERT INTO case_registry_records (case_id, payload_json, updated_at) VALUES (?, ?, ?)'
    ).run(record.id, JSON.stringify(record), now)
  }
  db.close()
}

/** Build plain task JSON files read by `readQueue`. */
function writeQueueTasks(queueDir, tasks = []) {
  fs.mkdirSync(queueDir, { recursive: true })
  for (const task of tasks) {
    fs.writeFileSync(path.join(queueDir, `${task.taskId}.json`), JSON.stringify(task))
  }
}

/** Write a pre-existing lesson register and return its path. */
function writeRegister(lessonsPath, lessons) {
  fs.mkdirSync(path.dirname(lessonsPath), { recursive: true })
  const reg = {
    schemaVersion: 'g10.6-v1',
    advisoryOnly: true,
    lessons,
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
  fs.writeFileSync(lessonsPath, JSON.stringify(reg, null, 2))
}

function readRegister(lessonsPath) {
  return JSON.parse(fs.readFileSync(lessonsPath, 'utf8'))
}

// ---------------------------------------------------------------------------
// defaultLessonPaths
// ---------------------------------------------------------------------------

test('defaultLessonPaths derives legacy-layout paths from SWARM_STATE_DIR', (t) => {
  const root = tmpDir(t)
  const p = defaultLessonPaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'legacy' })
  assert.equal(p.lessonsPath, path.join(root, 'lessons', 'lesson-register.json'))
  assert.equal(p.casesDir, path.join(root, 'queue', 'cases'))
  assert.equal(p.queueDir, path.join(root, 'queue', 'active'))
})

test('defaultLessonPaths derives canonical-layout paths from SWARM_STATE_DIR', (t) => {
  const root = tmpDir(t)
  const p = defaultLessonPaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: path.join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: path.join(root, '..', 'witness') })
  assert.equal(p.lessonsPath, path.join(root, 'active', 'lessons', 'lesson-register.json'))
  assert.equal(p.casesDir, path.join(root, 'active', 'queue', 'cases'))
  assert.equal(p.queueDir, path.join(root, 'active', 'queue', 'active'))
})

test('defaultLessonPaths returns the three expected keys', () => {
  const p = defaultLessonPaths({ SWARM_STATE_DIR: '/tmp/x', SWARM_STATE_LAYOUT: 'legacy' })
  assert.deepStrictEqual(Object.keys(p).sort(), ['casesDir', 'lessonsPath', 'queueDir'])
})

// ---------------------------------------------------------------------------
// extractLessonsFromState
// ---------------------------------------------------------------------------

test('extractLessonsFromState returns [] for undefined/null/empty input', () => {
  assert.deepStrictEqual(extractLessonsFromState(), [])
  assert.deepStrictEqual(extractLessonsFromState({}), [])
  assert.deepStrictEqual(extractLessonsFromState({ cases: [], tasks: [] }), [])
})

test('extractLessonsFromState extracts one lesson from a case with findings', () => {
  const cases = [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })]
  const [lesson] = extractLessonsFromState({ cases })
  assert.equal(lesson.id, 'LES-CASE-CASE-1')
  assert.equal(lesson.category, 'case-sandbox-finding')
  assert.equal(lesson.advisoryOnly, true)
  assert.equal(lesson.title, 'Case findings for case-1')
  assert.equal(lesson.lesson, 'opt-a: ok=true (10ms) - sandbox ok')
  assert.equal(lesson.source, 'case:case-1')
  assert.match(lesson.recordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
})

test('extractLessonsFromState joins multiple findings with "; "', () => {
  const cases = [
    makeCase({
      id: 'case-2',
      findings: {
        a: makeFinding({ optionId: 'opt-a', ok: true, latencyMs: 5, notes: 'first' }),
        b: makeFinding({ optionId: 'opt-b', ok: false, latencyMs: null, notes: '' }),
      },
    }),
  ]
  const [lesson] = extractLessonsFromState({ cases })
  assert.equal(
    lesson.lesson,
    'opt-a: ok=true (5ms) - first; opt-b: ok=false'
  )
})

test('extractLessonsFromState skips a case with no findings', () => {
  const cases = [makeCase({ id: 'case-empty', findings: {} })]
  assert.deepStrictEqual(extractLessonsFromState({ cases }), [])
})

test('extractLessonsFromState skips a case with undefined findings', () => {
  const cases = [makeCase({ id: 'case-undef', findings: null })]
  assert.deepStrictEqual(extractLessonsFromState({ cases }), [])
})

test('extractLessonsFromState uppercases and sanitizes case ids in lesson ids', () => {
  const cases = [makeCase({ id: 'My Case! 9', findings: { f1: makeFinding() } })]
  const [lesson] = extractLessonsFromState({ cases })
  assert.equal(lesson.id, 'LES-CASE-MY-CASE--9')
  assert.equal(lesson.source, 'case:My Case! 9')
})

test('extractLessonsFromState extracts one lesson from a parked task', () => {
  const tasks = [makeTask({ taskId: 'task-7', state: 'parked', parkReason: 'blocked on review', replanCount: 3 })]
  const [lesson] = extractLessonsFromState({ tasks })
  assert.equal(lesson.id, 'LES-PARKED-TASK-7')
  assert.equal(lesson.category, 'replan-parked')
  assert.equal(lesson.advisoryOnly, true)
  assert.equal(lesson.title, 'Parked task task-7')
  assert.equal(lesson.lesson, 'Task parked after 3 replan(s): blocked on review')
  assert.equal(lesson.source, 'task:task-7')
  assert.match(lesson.recordedAt, /^\d{4}-\d{2}-\d{2}T/)
})

test('extractLessonsFromState skips non-parked tasks', () => {
  const tasks = [
    makeTask({ taskId: 't1', state: 'queued' }),
    makeTask({ taskId: 't2', state: 'done' }),
    makeTask({ taskId: 't3', state: 'parked', parkReason: null }),
    makeTask({ taskId: 't4', state: 'parked' }),
  ]
  assert.deepStrictEqual(extractLessonsFromState({ tasks }), [])
})

test('extractLessonsFromState uppercases and sanitizes task ids in lesson ids', () => {
  const tasks = [makeTask({ taskId: 'Task_A/B', state: 'parked', parkReason: 'reason' })]
  const [lesson] = extractLessonsFromState({ tasks })
  assert.equal(lesson.id, 'LES-PARKED-TASK-A-B')
})

test('extractLessonsFromState mixes cases and parked tasks deterministically', () => {
  const cases = [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })]
  const tasks = [makeTask({ taskId: 'task-1', state: 'parked', parkReason: 'parked', replanCount: 1 })]
  const lessons = extractLessonsFromState({ cases, tasks })
  assert.equal(lessons.length, 2)
  assert.equal(lessons[0].id, 'LES-CASE-CASE-1')
  assert.equal(lessons[1].id, 'LES-PARKED-TASK-1')
})

// ---------------------------------------------------------------------------
// syncLessonRegister — dry-run (default)
// ---------------------------------------------------------------------------

test('syncLessonRegister dry-run does not write the register file', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [makeTask({ taskId: 't1', state: 'parked', parkReason: 'r', replanCount: 1 })])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir })

  assert.equal(res.ok, true)
  assert.equal(res.apply, false)
  assert.equal(res.lessonsPath, lessonsPath)
  assert.equal(res.existingCount, 0)
  assert.equal(res.addedCount, 2)
  assert.deepStrictEqual(res.addedIds, ['LES-CASE-CASE-1', 'LES-PARKED-T1'])
  assert.equal(res.totalCount, 2)
  assert.equal(res.backupPath, null)
  assert.equal(fs.existsSync(lessonsPath), false)
})

test('syncLessonRegister dry-run with no state dirs adds nothing', (t) => {
  const root = tmpDir(t)
  const res = syncLessonRegister({
    lessonsPath: path.join(root, 'lessons', 'lesson-register.json'),
    casesDir: path.join(root, 'does-not-exist', 'cases'),
    queueDir: path.join(root, 'does-not-exist', 'queue'),
  })
  assert.equal(res.addedCount, 0)
  assert.equal(res.totalCount, 0)
  assert.equal(res.backupPath, null)
})

// ---------------------------------------------------------------------------
// syncLessonRegister — apply with fresh register
// ---------------------------------------------------------------------------

test('syncLessonRegister apply writes a fresh g10.6-v1 register', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [makeTask({ taskId: 't1', state: 'parked', parkReason: 'r', replanCount: 1 })])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })

  assert.equal(res.ok, true)
  assert.equal(res.apply, true)
  assert.equal(res.addedCount, 2)
  assert.equal(res.totalCount, 2)
  assert.equal(res.backupPath, null) // no pre-existing file, so no backup

  const reg = readRegister(lessonsPath)
  assert.equal(reg.schemaVersion, 'g10.6-v1')
  assert.equal(reg.advisoryOnly, true)
  assert.deepStrictEqual(Object.keys(reg.lessons), ['LES-CASE-CASE-1', 'LES-PARKED-T1'])
  assert.match(reg.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepStrictEqual(reg.lessons['LES-CASE-CASE-1'].source, 'case:case-1')
  assert.deepStrictEqual(reg.lessons['LES-PARKED-T1'].source, 'task:t1')
})

test('syncLessonRegister apply creates backup when overwriting existing register', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeRegister(lessonsPath, { 'LES-EXISTING': { id: 'LES-EXISTING', lesson: 'old' } })
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })

  assert.equal(res.addedCount, 1)
  assert.equal(res.existingCount, 1)
  assert.equal(res.totalCount, 2)
  assert.ok(res.backupPath, 'expected a backup path')
  assert.ok(fs.existsSync(res.backupPath), 'backup file must exist')

  const reg = readRegister(lessonsPath)
  assert.deepStrictEqual(Object.keys(reg.lessons).sort(), ['LES-CASE-CASE-1', 'LES-EXISTING'])
  assert.equal(reg.lessons['LES-EXISTING'].lesson, 'old') // pre-existing preserved
  assert.match(reg.lessons['LES-CASE-CASE-1'].lesson, /opt-a: ok=true/)
})

// ---------------------------------------------------------------------------
// syncLessonRegister — idempotency / existing register forms
// ---------------------------------------------------------------------------

test('syncLessonRegister is idempotent: second apply adds nothing', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [])

  const first = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(first.addedCount, 1)

  const second = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(second.addedCount, 0)
  assert.equal(second.existingCount, 1)
  assert.equal(second.totalCount, 1)
  assert.equal(second.backupPath, null)
  assert.deepStrictEqual(second.addedIds, [])
})

test('syncLessonRegister merges new lessons into an object-form register', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeRegister(lessonsPath, { 'LES-OLD': { id: 'LES-OLD', lesson: 'old lesson' } })
  writeCasesDb(casesDir, [
    makeCase({ id: 'case-1', findings: { f1: makeFinding() } }),
    makeCase({ id: 'case-2', findings: { g1: makeFinding({ optionId: 'g1', ok: false }) } }),
  ])
  writeQueueTasks(queueDir, [])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(res.existingCount, 1)
  assert.equal(res.addedCount, 2)
  assert.deepStrictEqual(res.addedIds.sort(), ['LES-CASE-CASE-1', 'LES-CASE-CASE-2'])

  const reg = readRegister(lessonsPath)
  assert.deepStrictEqual(Object.keys(reg.lessons).sort(), ['LES-CASE-CASE-1', 'LES-CASE-CASE-2', 'LES-OLD'])
  assert.equal(reg.lessons['LES-OLD'].lesson, 'old lesson')
})

test('syncLessonRegister appends to an array-form register', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  fs.mkdirSync(path.dirname(lessonsPath), { recursive: true })
  fs.writeFileSync(
    lessonsPath,
    JSON.stringify({ schemaVersion: 'g10.6-v1', advisoryOnly: true, lessons: [{ id: 'LES-ARR', lesson: 'arr' }] })
  )
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(res.existingCount, 1)
  assert.equal(res.addedCount, 1)

  const reg = readRegister(lessonsPath)
  assert.ok(Array.isArray(reg.lessons))
  assert.deepStrictEqual(reg.lessons.map((l) => l.id).sort(), ['LES-ARR', 'LES-CASE-CASE-1'])
})

test('syncLessonRegister does not duplicate lessons already present', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeRegister(lessonsPath, {
    'LES-CASE-CASE-1': { id: 'LES-CASE-CASE-1', lesson: 'already there' },
  })
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(res.existingCount, 1)
  assert.equal(res.addedCount, 0)
  assert.equal(res.totalCount, 1)
  assert.equal(res.backupPath, null)

  const reg = readRegister(lessonsPath)
  assert.equal(reg.lessons['LES-CASE-CASE-1'].lesson, 'already there')
})

// ---------------------------------------------------------------------------
// syncLessonRegister — return shape
// ---------------------------------------------------------------------------

test('syncLessonRegister return shape is complete', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeCasesDb(casesDir, [makeCase({ id: 'case-1', findings: { f1: makeFinding() } })])
  writeQueueTasks(queueDir, [makeTask({ taskId: 't1', state: 'parked', parkReason: 'r', replanCount: 1 })])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.deepStrictEqual(Object.keys(res).sort(), [
    'addedCount',
    'addedIds',
    'apply',
    'backupPath',
    'existingCount',
    'lessonsPath',
    'ok',
    'totalCount',
  ])
  assert.equal(typeof res.ok, 'boolean')
  assert.equal(typeof res.apply, 'boolean')
  assert.equal(typeof res.lessonsPath, 'string')
  assert.equal(Number.isInteger(res.existingCount), true)
  assert.equal(Number.isInteger(res.addedCount), true)
  assert.equal(Array.isArray(res.addedIds), true)
  assert.equal(Number.isInteger(res.totalCount), true)
  assert.equal(res.totalCount, res.existingCount + res.addedCount)
})

// ---------------------------------------------------------------------------
// syncLessonRegister — empty state produces empty additions
// ---------------------------------------------------------------------------

test('syncLessonRegister with empty cases and tasks adds nothing', (t) => {
  const root = tmpDir(t)
  const lessonsPath = path.join(root, 'lessons', 'lesson-register.json')
  const casesDir = path.join(root, 'queue', 'cases')
  const queueDir = path.join(root, 'queue', 'active')
  writeCasesDb(casesDir, [])
  writeQueueTasks(queueDir, [])

  const res = syncLessonRegister({ lessonsPath, casesDir, queueDir, apply: true })
  assert.equal(res.addedCount, 0)
  assert.equal(res.totalCount, 0)
  assert.equal(res.backupPath, null)
})

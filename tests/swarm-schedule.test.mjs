import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  caseToWorkItem,
  taskToWorkItem,
  projectSchedule,
  readStateCases,
  gatherLiveWork
} from '../scripts/swarm-schedule.mjs'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI_PATH = resolve(repoRoot, 'scripts/swarm-schedule.mjs')

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env }
  })
}

function tempBoardEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-schedule-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    DATABASE_PATH: join(dir, 'workspace.sqlite'),
    SWARM_STATE_DIR: join(dir, 'state')
  }
}

describe('swarm-schedule: work-item conversion', () => {
  test('taskToWorkItem maps board priority tiers and defaults', () => {
    assert.deepEqual(taskToWorkItem({ id: 12, title: 'Fix things', status: 'todo', priority: 'urgent' }), {
      kind: 'task',
      id: '#12',
      title: 'Fix things',
      status: 'todo',
      priority: 'P0',
      blocker: false,
      unblocksCount: 0,
      replanCount: 0,
      costTier: 'daily',
      pinned: { entityKind: 'task', entityId: '12' }
    })
    assert.equal(taskToWorkItem({ id: 1, priority: 'HIGH' }).priority, 'P1')
    assert.equal(taskToWorkItem({ id: 2, priority: 'Medium' }).priority, 'P2')
    assert.equal(taskToWorkItem({ id: 3, priority: 'low' }).priority, 'P3')
    assert.equal(taskToWorkItem({ id: 4, priority: 'blocked-forever' }).priority, 'P2')
    assert.equal(taskToWorkItem({ id: 5, title: '', priority: 'high', replan_count: '7' }).replanCount, 7)
    assert.equal(taskToWorkItem({ id: 6, priority: 'high' }).title, '#6')
    assert.equal(taskToWorkItem({ id: 7, priority: 'high' }).status, 'in_progress')
  })

  test('taskToWorkItem rejects rows without an id and null input', () => {
    assert.equal(taskToWorkItem(null), null)
    assert.equal(taskToWorkItem(undefined), null)
    assert.equal(taskToWorkItem({}), null)
    assert.equal(taskToWorkItem({ id: 0, priority: 'low' }).id, '#0')
  })

  test('caseToWorkItem applies the decision-ready boost and falls back to P2', () => {
    assert.equal(caseToWorkItem(null), null)
    assert.equal(caseToWorkItem({ title: 'no id' }), null)

    const ready = caseToWorkItem({ case_id: 'C-1', title: 'Ship it', status: 'decision_ready' })
    assert.equal(ready.priority, 'P1')
    assert.equal(ready._caseBoost, 45)
    assert.deepEqual(ready.pinned, { entityKind: 'case', entityId: 'C-1' })
    assert.equal(ready.costTier, 'daily')

    const discussing = caseToWorkItem({ case_id: 'C-2', status: 'discussing' })
    assert.equal(discussing.priority, 'P2')
    assert.equal(discussing._caseBoost, 20)
    assert.equal(discussing.title, 'C-2')

    const investigating = caseToWorkItem({ case_id: 'C-3', status: 'investigating' })
    assert.equal(investigating._caseBoost, 10)

    const open = caseToWorkItem({ case_id: 'C-4' })
    assert.equal(open.status, 'open')
    assert.equal(open._caseBoost, 5)

    const unknown = caseToWorkItem({ case_id: 'C-5', status: 'closed' })
    assert.equal(unknown.priority, 'P2')
    assert.equal(unknown._caseBoost, 0)
  })
})

describe('swarm-schedule: projectSchedule projection', () => {
  test('projectSchedule returns an empty simulate plan for no input', () => {
    const plan = projectSchedule()
    assert.equal(plan.mode, 'simulate')
    assert.deepEqual(plan.projected, [])
    assert.deepEqual(plan.counts, { tasks: 0, cases: 0, bottlenecked: 0 })
    assert.deepEqual(plan.bottlenecks, {})

    const blank = projectSchedule({ tasks: null, cases: null })
    assert.deepEqual(blank.counts, { tasks: 0, cases: 0, bottlenecked: 0 })

    const nonArrays = projectSchedule({ tasks: 'nope', cases: 5 })
    assert.deepEqual(nonArrays.counts, { tasks: 0, cases: 0, bottlenecked: 0 })
    assert.deepEqual(nonArrays.projected, [])
  })

  test('projectSchedule orders by priority tier and decays replans', () => {
    const plan = projectSchedule({
      tasks: [
        { id: 2, title: 'medium', status: 'todo', priority: 'medium' },
        { id: 1, title: 'high', status: 'in_progress', priority: 'high' },
        { id: 3, title: 'high replanned', status: 'todo', priority: 'high', replan_count: 10 }
      ]
    })
    assert.deepEqual(plan.projected.map((p) => p.id), ['#1', '#2', '#3'])
    assert.deepEqual(plan.projected.map((p) => p.score), [80, 50, 30])
    assert.deepEqual(plan.projected.map((p) => p.rank), [1, 2, 3])
    assert.equal(plan.counts.tasks, 3)
  })

  test('projectSchedule ranks a decision-ready case above a lower-tier task', () => {
    const plan = projectSchedule({
      tasks: [{ id: 1, title: 'medium task', status: 'todo', priority: 'medium' }],
      cases: [{ case_id: 'C-1', title: 'needs a decision', status: 'decision_ready' }]
    })
    assert.deepEqual(plan.projected.map((p) => p.id), ['C-1', '#1'])
    assert.equal(plan.projected[0].kind, 'case')
    assert.equal(plan.projected[0].pool, 'gemini-api-key')
    assert.equal(plan.projected[0].score, 80)
    assert.equal(plan.projected[1].pool, null)
    assert.equal(plan.counts.cases, 1)
  })

  test('projectSchedule flags bottlenecked pools at the strict <10% boundary', () => {
    const cases = [{ case_id: 'C-1', title: 'ready', status: 'decision_ready' }]

    const low = projectSchedule({
      cases,
      poolBudgets: { 'gemini-api-key': { limitKnown: true, weeklyRemainingPct: 9.9 } }
    })
    assert.equal(low.projected[0].bottleneck, true)
    assert.equal(low.counts.bottlenecked, 1)
    assert.deepEqual(low.bottlenecks, { 'gemini-api-key': { weeklyRemainingPct: 9.9 } })

    const edge = projectSchedule({
      cases,
      poolBudgets: { 'gemini-api-key': { limitKnown: true, weeklyRemainingPct: 10 } }
    })
    assert.equal(edge.projected[0].bottleneck, false)
    assert.equal(edge.counts.bottlenecked, 0)
    assert.deepEqual(edge.bottlenecks, {})

    // Unknown limits and healthy pools are not bottlenecks.
    const healthy = projectSchedule({
      cases,
      poolBudgets: {
        'gemini-api-key': { limitKnown: false, weeklyRemainingPct: 1 },
        other: { limitKnown: true, weeklyRemainingPct: 50 }
      }
    })
    assert.equal(healthy.projected[0].bottleneck, false)
    assert.deepEqual(healthy.bottlenecks, {})

    // Tasks carry no pinned pool, so a tight case pool never demotes them.
    const taskOnly = projectSchedule({
      tasks: [{ id: 1, title: 'task', status: 'todo', priority: 'low' }],
      poolBudgets: { 'gemini-api-key': { limitKnown: true, weeklyRemainingPct: 1 } }
    })
    assert.equal(taskOnly.projected[0].bottleneck, false)
    assert.equal(taskOnly.counts.bottlenecked, 0)
  })

  test('projectSchedule does not mutate input rows and keeps scores rounded', () => {
    const tasks = [{ id: 1, title: 'a', status: 'todo', priority: 'high', replan_count: 0 }]
    const cases = [{ case_id: 'C-1', title: 'b', status: 'open' }]
    const tasksBefore = structuredClone(tasks)
    const casesBefore = structuredClone(cases)

    const plan = projectSchedule({
      tasks,
      cases,
      poolBudgets: { 'gemini-api-key': { limitKnown: true, weeklyRemainingPct: 1 } }
    })

    assert.deepEqual(tasks, tasksBefore, 'task rows must not be mutated')
    assert.deepEqual(cases, casesBefore, 'case rows must not be mutated')
    assert.equal(plan.projected.length, 2)
    for (const item of plan.projected) {
      assert.ok(Number.isFinite(item.score))
      assert.equal(item.score, Math.round(item.score * 100) / 100)
    }
  })
})

describe('swarm-schedule: CLI', () => {
  test('--simulate --json and default text render the same empty plan', (t) => {
    const env = tempBoardEnv(t)
    const json = runCli(['--simulate', '--json'], env)
    assert.equal(json.status, 0, json.stderr)
    const plan = JSON.parse(json.stdout)
    assert.equal(plan.mode, 'simulate')
    assert.deepEqual(plan.projected, [])
    assert.deepEqual(plan.counts, { tasks: 0, cases: 0, bottlenecked: 0 })
    assert.deepEqual(plan.bottlenecks, {})

    const text = runCli(['--simulate'], env)
    assert.equal(text.status, 0, text.stderr)
    assert.match(
      text.stdout,
      /^swarm schedule \(simulate\): 0 tasks \+ 0 cases, 0 bottlenecked\n/
    )
    assert.doesNotMatch(text.stdout, /BOTTLENECK/)
  })

  test('--simulate --help prints usage and exits 0', (t) => {
    const env = tempBoardEnv(t)
    const help = runCli(['--simulate', '--help'], env)
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /Usage: swarm schedule --simulate \[--json\]/)
    assert.doesNotMatch(help.stdout, /swarm schedule \(simulate\)/)
  })
})

test('readStateCases resolves the Generation-2 cases database and opens it strictly read-only', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdirSync, readFileSync, statSync, existsSync } = await import('node:fs')
  const { createHash } = await import('node:crypto')
  const dir = mkdtempSync(join(tmpdir(), 'swarm-schedule-gen2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateRoot = join(dir, 'state')
  const casesDir = join(stateRoot, 'active', 'queue', 'cases')
  mkdirSync(casesDir, { recursive: true })
  const dbPath = join(casesDir, 'cases.sqlite')
  const writer = new DatabaseSync(dbPath)
  writer.exec('CREATE TABLE case_registry_records (payload_json TEXT NOT NULL)')
  writer.prepare('INSERT INTO case_registry_records(payload_json) VALUES (?)').run(JSON.stringify({ case_id: 'GEN2-C1', title: 'Canonical case', status: 'open' }))
  writer.close()
  const beforeBytes = readFileSync(dbPath)
  const beforeHash = createHash('sha256').update(beforeBytes).digest('hex')
  const beforeMtime = statSync(dbPath).mtimeMs
  const env = { SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(dir, 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(dir, 'witness') }
  const rows = await readStateCases({ env })
  assert.deepEqual(rows, [{ case_id: 'GEN2-C1', title: 'Canonical case', status: 'open' }])
  assert.equal(createHash('sha256').update(readFileSync(dbPath)).digest('hex'), beforeHash)
  assert.equal(statSync(dbPath).mtimeMs, beforeMtime)
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(existsSync(dbPath + suffix), false, `${suffix} sidecar was created`)
})


test('readStateCases fails closed when the Generation-2 cases database is missing', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdirSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'swarm-schedule-gen2-missing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateRoot = join(dir, 'state')
  const legacyCasesDir = join(stateRoot, 'queue', 'cases')
  mkdirSync(legacyCasesDir, { recursive: true })
  const legacyDb = new DatabaseSync(join(legacyCasesDir, 'cases.sqlite'))
  legacyDb.exec('CREATE TABLE case_registry_records (payload_json TEXT NOT NULL)')
  legacyDb.prepare('INSERT INTO case_registry_records(payload_json) VALUES (?)').run(JSON.stringify({ case_id: 'LEGACY-MUST-NOT-READ', status: 'open' }))
  legacyDb.close()
  const env = { SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(dir, 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(dir, 'witness') }
  await assert.rejects(() => readStateCases({ env }), /canonical_cases_database_missing/)
})

test('case-registry list honors DATABASE_PATH and treats an absent registry as empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-schedule-dbpath-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = spawnSync(process.execPath, [resolve(repoRoot, 'scripts', 'case-registry.mjs'), 'list'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_PATH: join(dir, 'workspace.sqlite') }
  })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), [])
})

test('gatherLiveWork reads the canonical state registry as the only case source', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'swarm-schedule-canonical-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateRoot = join(dir, 'state')
  const casesDir = join(stateRoot, 'active', 'queue', 'cases')
  mkdirSync(casesDir, { recursive: true })
  const writer = new DatabaseSync(join(casesDir, 'cases.sqlite'))
  writer.exec('CREATE TABLE case_registry_records (payload_json TEXT NOT NULL)')
  writer.prepare('INSERT INTO case_registry_records(payload_json) VALUES (?)')
    .run(JSON.stringify({ case_id: 'GEN2-ONLY', title: 'canonical case', status: 'open' }))
  writer.close()
  const env = {
    ...process.env,
    SWARM_STATE_DIR: stateRoot,
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: join(dir, 'manifest'),
    SWARM_MIGRATION_WITNESS_ROOT: join(dir, 'witness'),
    DATABASE_PATH: join(dir, 'workspace.sqlite')
  }
  const { tasks, cases } = await gatherLiveWork({ env })
  assert.deepEqual(tasks, [])
  assert.deepEqual(cases.map((c) => c.case_id), ['GEN2-ONLY'])
})

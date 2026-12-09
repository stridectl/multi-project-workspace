// Objective: Cover the sensors CLI's surface: catalog, actionable listing,
// scan detection/idempotence, run audits, show/event reads, lifecycle
// transitions, promotion, suggestions, and exit-code validation.
// Requirements: Every test runs the real CLI against a throwaway database and
// explicit --database path; no network, no model calls, no real workspace rows.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/sensors.mjs')

function withWorkspace(run) {
  const dir = mkdtempSync(join(tmpdir(), 'sensors-cli-test-'))
  const database = join(dir, 'workspace.sqlite')
  const env = {
    ...process.env,
    DATABASE_PATH: database,
    SENSOR_STALE_TASK_HOURS: '0',
    SENSOR_STALE_RUN_HOURS: '0',
    SENSOR_SAMPLE_LIMIT: '3',
    SENSOR_CYCLE_AUTO_PROMOTE: 'off'
  }
  try {
    run({
      database,
      env,
      run(args, extra = {}) {
        const command = args[0]
        return spawnSync(
          process.execPath,
          [CLI, command, '--database', database, ...args.slice(1)],
          { encoding: 'utf8', timeout: 30_000, env: { ...env, ...extra.env } }
        )
      },
      db() {
        return createDatabase(database)
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function seed(database, findings) {
  const database_ = createDatabase(database)
  try {
    return database_.applySensorCycle({
      findings: findings.map((entry, index) => ({
        key: entry.key,
        sensorId: entry.sensorId ?? 'test.sensor',
        severity: entry.severity ?? 'medium',
        title: entry.title ?? `Finding ${index + 1}`,
        summary: entry.summary ?? 'Seeded by test.',
        entity: entry.entity ?? { type: 'test', id: String(index + 1) },
        details: entry.details ?? {}
      })),
      sensors: 1,
      triggerKind: 'cli'
    })
  } finally {
    database_.close()
  }
}

function json(result) {
  return JSON.parse(result.stdout)
}

test('catalog lists sensors and candidate ideas in JSON and text modes', () => {
  withWorkspace(({ run }) => {
    const structured = run(['catalog', '--json'])
    assert.equal(structured.status, 0)
    assert.equal(structured.stderr, '')
    const { sensors, ideas } = json(structured)
    assert.ok(sensors.length > 0, 'catalog should include sensors')
    assert.ok(ideas.length > 0, 'catalog should include ideas')

    const sensorIds = new Set(sensors.map((sensor) => sensor.id))
    assert.ok(sensorIds.has('task.blocked_without_reason'))
    assert.ok(sensorIds.has('meta.sensor_suggestion'))
    for (const sensor of sensors) {
      assert.equal(typeof sensor.id, 'string')
      assert.ok(sensor.title)
      assert.ok(sensor.category)
      assert.ok(['low', 'medium', 'high'].includes(sensor.defaultSeverity))
    }

    const ideaIds = new Set(ideas.map((idea) => idea.id))
    assert.ok(ideaIds.has('task.priority_aging'))
    const priorityAging = ideas.find((idea) => idea.id === 'task.priority_aging')
    assert.equal(priorityAging.category, 'tasks')
    assert.equal(priorityAging.defaultSeverity, 'medium')

    const text = run(['catalog'])
    assert.equal(text.status, 0)
    assert.match(text.stdout, /Candidate sensor ideas/)
    assert.ok(text.stdout.includes('task.blocked_without_reason'))
  })
})

test('list defaults to actionable findings and respects --all and --state', () => {
  withWorkspace(({ run, database }) => {
    seed(database, [
      { key: 'test.sensor:high', severity: 'high', title: 'High finding' },
      { key: 'test.sensor:medium', severity: 'medium', title: 'Medium finding' },
      { key: 'test.sensor:low', severity: 'low', title: 'Low finding' }
    ])

    assert.equal(run(['resolve', '1', '--note', 'fixed']).status, 0)
    assert.equal(run(['dismiss', '2', '--note', 'mute']).status, 0)

    const actionable = json(run(['list', '--json']))
    assert.deepEqual(actionable.map((finding) => finding.id), [3])
    assert.equal(actionable[0].state, 'open')

    const all = json(run(['list', '--json', '--all']))
    assert.deepEqual(all.map((finding) => finding.id), [1, 2, 3])
    assert.deepEqual(all.map((finding) => finding.state), ['resolved', 'dismissed', 'open'])

    const dismissedOnly = json(run(['list', '--json', '--state', 'dismissed']))
    assert.deepEqual(dismissedOnly.map((finding) => finding.id), [2])

    const otherSensor = json(run(['list', '--json', '--all', '--sensor', 'other.sensor']))
    assert.deepEqual(otherSensor, [])
  })
})

test('scan persists findings with a run audit and reuses them instead of duplicating', () => {
  withWorkspace(({ run, db }) => {
    const store = db()
    const blocked = store.createTask({
      title: 'Blocked without reason',
      project: 'demo',
      status: 'blocked',
      priority: 'high'
    })
    const active = store.createTask({
      title: 'Active with next move',
      project: 'demo',
      status: 'in_progress',
      priority: 'medium',
      next_move: 'ship it'
    })
    store.close()

    const first = json(run(['scan', '--json']))
    assert.equal(first.run.status, 'completed')
    assert.equal(first.run.triggerKind, 'cli')
    assert.equal(first.run.created, first.counts.created)
    assert.ok(first.run.detected >= 3)
    assert.equal(first.counts.created, first.findings.length)

    const keys = first.findings.map((finding) => finding.key)
    const blockedKey = `task.blocked_without_reason:task:${blocked.id}`
    assert.ok(keys.includes(blockedKey))
    assert.ok(keys.includes(`task.missing_next_move:task:${blocked.id}`))
    assert.ok(keys.includes(`task.stale_in_progress:task:${active.id}`))
    const blockedFinding = first.findings.find((finding) => finding.key === blockedKey)
    assert.equal(blockedFinding.severity, 'high')

    const stored = json(run(['list', '--json', '--sensor', 'task.blocked_without_reason', '--all']))
    assert.equal(stored.length, 1)
    assert.equal(stored[0].occurrences, 1)

    const second = json(run(['scan', '--json']))
    assert.equal(second.run.id, first.run.id + 1)
    assert.equal(second.counts.created, 0)
    assert.equal(second.counts.reopened, 0)
    assert.ok(second.counts.unchanged > 0)
    assert.equal(second.summary.active, first.summary.active)

    const after = json(run(['list', '--json', '--sensor', 'task.blocked_without_reason', '--all']))
    assert.equal(after[0].occurrences, 2)
    assert.equal(after[0].state, 'open')
  })
})

test('scan text output reports counts and --json keeps stdout machine readable', () => {
  withWorkspace(({ run }) => {
    const text = run(['scan'])
    assert.equal(text.status, 0)
    assert.equal(text.stderr, '')
    assert.match(
      text.stdout,
      /^Scan #1 \(cli\): \d+ detected, \d+ created, 0 updated, 0 resolved, 0 reopened, 0 unchanged, 0 promoted\.$/m
    )
    assert.match(text.stdout, /^Active findings: \d+ \(high \d+, medium \d+, low \d+\)\.$/m)

    const structured = run(['scan', '--json'])
    assert.equal(structured.status, 0)
    const parsed = json(structured)
    assert.equal(parsed.run.triggerKind, 'cli')
    assert.equal(parsed.run.created, parsed.counts.created)
    assert.ok(!structured.stdout.includes('Active findings:'))
  })
})

test('show returns a finding with lifecycle events and rejects unknown ids', () => {
  withWorkspace(({ run, database }) => {
    seed(database, [{ key: 'test.sensor:show', severity: 'medium', title: 'Show me' }])

    assert.equal(run(['ack', '1', '--note', 'looks fine']).status, 0)

    const detail = json(run(['show', '1', '--json']))
    assert.equal(detail.id, 1)
    assert.equal(detail.state, 'acknowledged')
    assert.equal(detail.note, 'looks fine')
    assert.deepEqual(detail.events.map((event) => event.action), ['acknowledged', 'created'])
    assert.equal(detail.events[0].note, 'looks fine')

    const trimmed = json(run(['show', '1', '--json', '--events', '1']))
    assert.equal(trimmed.events.length, 1)
    assert.equal(trimmed.events[0].action, 'acknowledged')

    const missing = run(['show', '9999', '--json'])
    assert.equal(missing.status, 1)
    assert.equal(missing.stdout, '')
    assert.equal(missing.stderr, 'Sensor finding 9999 not found.\n')
  })
})

test('finding lifecycle transitions are guarded and reopening clears closure', () => {
  withWorkspace(({ run, database }) => {
    seed(database, [{ key: 'test.sensor:lifecycle', severity: 'medium', title: 'Lifecycle' }])

    const acknowledged = json(run(['ack', '1', '--note', 'seen', '--json']))
    assert.equal(acknowledged.state, 'acknowledged')
    assert.equal(acknowledged.note, 'seen')

    const reack = run(['ack', '1', '--json'])
    assert.equal(reack.status, 1)
    assert.match(reack.stderr, /Only open findings can be acknowledged \(currently acknowledged\)\./)

    const resolved = json(run(['resolve', '1', '--note', 'fixed', '--json']))
    assert.equal(resolved.state, 'resolved')
    assert.ok(resolved.resolvedAt > 0)

    const reopened = json(run(['reopen', '1', '--json']))
    assert.equal(reopened.state, 'open')
    assert.equal(reopened.note, undefined)
    assert.equal(reopened.resolvedAt, undefined)

    const dismissed = json(run(['dismiss', '1', '--note', 'mute', '--json']))
    assert.equal(dismissed.state, 'dismissed')
    const resolveDismissed = run(['resolve', '1', '--json'])
    assert.equal(resolveDismissed.status, 1)
    assert.match(
      resolveDismissed.stderr,
      /Only open or acknowledged findings can be resolved \(currently dismissed\)\./
    )

    const reopenDismissed = json(run(['reopen', '1', '--json']))
    assert.equal(reopenDismissed.state, 'open')

    const listed = json(run(['list', '--json', '--all']))
    assert.equal(listed[0].state, 'open')
  })
})

test('promote creates a task with overrides and refuses non-open or missing findings', () => {
  withWorkspace(({ run, database }) => {
    seed(database, [
      { key: 'test.sensor:promotable', severity: 'low', title: 'Promotable finding' },
      { key: 'test.sensor:already', severity: 'high', title: 'Already promoted' }
    ])

    const promoted = json(run([
      'promote', '1', '--json',
      '--title', 'Do the thing',
      '--priority', 'urgent',
      '--project', 'demo',
      '--task-type', 'test'
    ]))
    assert.equal(promoted.task.id, 1)
    assert.equal(promoted.task.title, 'Do the thing')
    assert.equal(promoted.task.priority, 'urgent')
    assert.equal(promoted.task.project, 'demo')
    assert.equal(promoted.task.task_type, 'test')
    assert.equal(promoted.finding.state, 'acknowledged')
    assert.match(promoted.finding.note, /Promoted to task #1\.$/)

    const listed = json(run(['list', '--json', '--all']))
    assert.equal(listed.find((finding) => finding.id === 1).state, 'acknowledged')

    const second = run(['promote', '1', '--json'])
    assert.equal(second.status, 1)
    assert.match(second.stderr, /Only open findings can be promoted \(currently acknowledged\)\./)

    const missing = run(['promote', '9999', '--json'])
    assert.equal(missing.status, 1)
    assert.equal(missing.stderr, 'Sensor finding not found.\n')

    const defaulted = json(run(['promote', '2', '--json', '--project', 'other']))
    assert.equal(defaulted.task.title, 'Already promoted')
    assert.equal(defaulted.task.priority, 'high')
    assert.equal(defaulted.task.task_type, 'chore')
    assert.equal(defaulted.task.project, 'other')
  })
})

test('cycle auto-promotes by severity and does not re-promote acknowledged findings', () => {
  withWorkspace(({ run, db }) => {
    const store = db()
    store.createTask({ title: 'Blocked needs a reason', project: 'demo', status: 'blocked', priority: 'high' })
    store.createTask({ title: 'Active with next move', project: 'demo', status: 'in_progress', priority: 'medium', next_move: 'ship' })
    store.close()

    const first = json(run(['cycle', '--auto-promote', 'high', '--json']))
    assert.equal(first.run.status, 'completed')
    assert.equal(first.run.triggerKind, 'cli')
    assert.equal(first.run.promoted, first.promotions.length)
    assert.ok(first.promotions.length >= 1)
    assert.ok(first.promotions.some((promotion) =>
      promotion.finding.key === 'task.blocked_without_reason:task:1'
    ))
    for (const promotion of first.promotions) {
      assert.equal(promotion.finding.state, 'acknowledged')
      assert.match(promotion.finding.note, /Promoted to task #\d+\.$/)
    }

    const open = json(run(['list', '--json', '--state', 'open']))
    assert.equal(open.some((finding) =>
      first.promotions.some((promotion) => promotion.finding.key === finding.key)
    ), false)

    const second = json(run(['cycle', '--auto-promote', 'high', '--json']))
    assert.equal(second.run.promoted, 0)
    assert.deepEqual(second.promotions, [])

    const tasks = db().listTasks()
    const promotedTask = tasks.find((task) => task.title === 'Blocked task has no reason')
    assert.ok(promotedTask, 'auto-promotion should create the blocked task finding as a task')
    assert.equal(promotedTask.priority, 'high')
    assert.equal(promotedTask.project, 'workspace')
    assert.equal(promotedTask.task_type, 'chore')
  })
})

test('suggestions lists only meta.sensor_suggestion findings and --all includes dismissed', () => {
  withWorkspace(({ run, db }) => {
    const store = db()
    store.createTask({ title: 'High priority todo', project: 'demo', status: 'todo', priority: 'high' })
    store.close()

    const scanned = json(run(['scan', '--json']))
    const suggestion = scanned.findings.find((finding) =>
      finding.sensorId === 'meta.sensor_suggestion' &&
      finding.key === 'meta.sensor_suggestion:idea:task.priority_aging'
    )
    assert.ok(suggestion, 'scan should suggest the priority aging sensor')
    assert.equal(suggestion.severity, 'medium')
    assert.equal(suggestion.details.evidence.tasks.length, 1)

    const { suggestions: listed } = json(run(['suggestions', '--json']))
    assert.equal(listed.length, 1)
    assert.equal(listed[0].key, 'meta.sensor_suggestion:idea:task.priority_aging')
    assert.equal(listed[0].state, 'open')

    const stored = json(run(['list', '--json', '--sensor', 'meta.sensor_suggestion', '--all']))
    const dismissed = json(run(['dismiss', String(stored[0].id), '--note', 'not now', '--json']))
    assert.equal(dismissed.state, 'dismissed')

    assert.deepEqual(json(run(['suggestions', '--json'])).suggestions, [])
    const { suggestions: allSuggestions } = json(run(['suggestions', '--json', '--all']))
    assert.equal(allSuggestions.length, 1)
    assert.equal(allSuggestions[0].id, stored[0].id)
  })
})

test('runs lists audit runs newest first and honors --limit', () => {
  withWorkspace(({ run }) => {
    const first = json(run(['scan', '--json']))
    const second = json(run(['scan', '--json']))

    const runs = json(run(['runs', '--json']))
    assert.equal(runs.length, 2)
    assert.equal(runs[0].id, second.run.id)
    assert.equal(runs[1].id, first.run.id)
    assert.equal(runs[0].status, 'completed')
    assert.equal(runs[0].triggerKind, 'cli')
    assert.equal(runs[0].created, 0)
    assert.equal(runs[1].created, first.counts.created)
    assert.ok(runs[0].finishedAt >= runs[0].startedAt)

    const limited = json(run(['runs', '--json', '--limit', '1']))
    assert.deepEqual(limited.map((entry) => entry.id), [second.run.id])
  })
})

test('usage and flag errors exit 2 without creating runs or findings', () => {
  withWorkspace(({ run, db }) => {
    const unknown = run(['frobnicate'])
    assert.equal(unknown.status, 2)
    assert.equal(unknown.stdout, '')
    assert.match(unknown.stderr, /^Usage: sensors\.mjs /)

    for (const args of [['ack'], ['ack', 'abc'], ['resolve', '-1']]) {
      const result = run(args)
      assert.equal(result.status, 2)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /requires a numeric finding id\./)
    }

    const badLimit = run(['list', '--limit', '0', '--json'])
    assert.equal(badLimit.status, 2)
    assert.equal(badLimit.stdout, '')
    assert.equal(badLimit.stderr, '--limit must be an integer between 1 and 500.\n')

    const badAutoPromote = run(['cycle', '--auto-promote', 'sometimes', '--json'])
    assert.equal(badAutoPromote.status, 2)
    assert.equal(
      badAutoPromote.stderr,
      '--auto-promote must be one of: off, high, medium, all.\n'
    )

    const badTaskType = run(['cycle', '--task-type', 'nonsense'])
    assert.equal(badTaskType.status, 2)
    assert.match(badTaskType.stderr, /^--task-type must be one of: /)

    const emptyProject = run(['cycle', '--project', '   '])
    assert.equal(emptyProject.status, 2)
    assert.equal(emptyProject.stderr, '--project must not be empty.\n')

    const database = db()
    try {
      assert.equal(database.listSensorFindings({ limit: 10 }).length, 0)
      assert.equal(database.listSensorRuns({ limit: 10 }).length, 0)
    } finally {
      database.close()
    }
  })
})
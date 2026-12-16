import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'
import {
  applyQueueVerdict,
  getDropboxHealth,
  getQueueInfo,
  getTimerInfo,
  parseStatusLine,
  readLastTickStatus
} from '../src/swarmLive.mjs'
import { createSwarmServer } from '../src/server.mjs'

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-live-test-'))
  const env = { ...process.env, SWARM_STATE_DIR: root }
  const paths = statePaths(env)
  mkdirSync(paths.overnightDir, { recursive: true })
  mkdirSync(paths.queueActiveDir, { recursive: true })
  writeFileSync(join(paths.overnightDir, 'last-tick-status.txt'), 'queue_idle tick complete\n')
  const reviewTask = (taskId) => ({
    taskId,
    state: 'review_plan',
    queue: { revision: 1 },
    jobs: [
      { id: 'j1', type: 'plan', status: 'done', result: { planArtifact: { sha256: 'abc123plan' } } },
      { id: 'j2', type: 'review', status: 'pending' },
      { id: 'j3', type: 'build', status: 'pending' }
    ]
  })
  writeFileSync(join(paths.queueActiveDir, 'TASK-DASH-342.json'), JSON.stringify(reviewTask('TASK-DASH-342')))
  writeFileSync(join(paths.queueActiveDir, 'TASK-DASH-APPLY.json'), JSON.stringify(reviewTask('TASK-DASH-APPLY')))
  writeFileSync(
    join(paths.queueActiveDir, 'TASK-DONE-1.json'),
    JSON.stringify({ taskId: 'TASK-DONE-1', state: 'done', queue: { revision: 2 }, jobs: [{ id: 'j1', type: 'plan', status: 'done' }] })
  )
  return { root, env, paths }
}

test('parseStatusLine / readLastTickStatus degrade correctly', () => {
  assert.equal(parseStatusLine('completed successfully').status, 'done')
  assert.equal(parseStatusLine('queue_idle now').status, 'idle')
  assert.equal(parseStatusLine('tick failed badly').status, 'failed')
  assert.equal(parseStatusLine('deferred to next window').status, 'deferred')
  assert.throws(() => parseStatusLine('  '), /empty_tick_status/)

  const fx = makeFixture()
  try {
    const present = readLastTickStatus(fx.paths)
    assert.equal(present.present, true)
    assert.equal(present.status, 'idle')
    assert.equal(present.content, 'queue_idle tick complete')

    writeFileSync(join(fx.paths.overnightDir, 'last-tick-status.txt'), '  \n')
    assert.deepEqual(readLastTickStatus(fx.paths), { content: null, present: true, error: 'malformed' })

    rmSync(join(fx.paths.overnightDir, 'last-tick-status.txt'))
    assert.deepEqual(readLastTickStatus(fx.paths), { content: null, present: false })
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('getTimerInfo exposes nextRun ISO plus nextTrigger; failures degrade to unknown', () => {
  const usec = 1798000000000000
  const ok = getTimerInfo({
    runSystemctl: () => `ActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=${usec}\n`
  })
  assert.equal(ok.timerState, 'active')
  assert.equal(ok.timerEnabled, true)
  assert.equal(ok.nextTrigger, String(usec))
  assert.equal(ok.nextRun, new Date(usec / 1000).toISOString())

  const down = getTimerInfo({ runSystemctl: () => { throw new Error('no systemctl') } })
  assert.deepEqual(down, { timerState: 'unknown', timerEnabled: false, nextTrigger: null, nextRun: null })
})

test('getTimerInfo parses human-local systemd timestamps (live host format)', () => {
  const ist = getTimerInfo({
    runSystemctl: () => 'ActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=Tue 2026-12-15 16:15:00 IST\n'
  })
  assert.equal(ist.nextTrigger, 'Tue 2026-12-15 16:15:00 IST')
  assert.equal(ist.nextRun, '2026-12-15T10:45:00.000Z')

  const utc = getTimerInfo({
    runSystemctl: () => 'ActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=Tue 2026-12-15 10:45:00 UTC\n'
  })
  assert.equal(utc.nextRun, '2026-12-15T10:45:00.000Z')

  const unknownZone = getTimerInfo({
    runSystemctl: () => 'ActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=Tue 2026-12-15 16:15:00 XYZ\n'
  })
  assert.equal(unknownZone.nextRun, null)
})

test('getDropboxHealth maps ActiveState; failures degrade to unknown/unhealthy', () => {
  assert.deepEqual(
    getDropboxHealth({ runSystemctl: () => 'ActiveState=active\n' }),
    { status: 'active', healthy: true }
  )
  const down = getDropboxHealth({ runSystemctl: () => { throw new Error('boom') } })
  assert.equal(down.status, 'unknown')
  assert.equal(down.healthy, false)
})

test('getQueueInfo filters terminal tasks and surfaces plan SHA-256 from artifacts', () => {
  const fx = makeFixture()
  try {
    const info = getQueueInfo(fx.paths)
    const ids = info.tasks.map((t) => t.taskId)
    assert.ok(ids.includes('TASK-DASH-342'))
    assert.ok(!ids.includes('TASK-DONE-1'))
    const task = info.tasks.find((t) => t.taskId === 'TASK-DASH-342')
    assert.equal(task.state, 'review_plan')
    assert.equal(task.planSha256, 'abc123plan')
    assert.deepEqual(task.jobs.map((j) => `${j.id}:${j.status}`), ['j1:done', 'j2:pending', 'j3:pending'])
    assert.equal(typeof info.stats.total, 'number')
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('applyQueueVerdict dry-run previews without writing; invalid/missing fail closed', () => {
  const fx = makeFixture()
  try {
    const preview = applyQueueVerdict({
      env: fx.env, taskId: 'TASK-DASH-342', verdict: 'ACCEPT', reason: 'ok', expectedRevision: 1, apply: false
    })
    assert.equal(preview.ok, true)
    assert.equal(preview.applied, false)
    assert.equal(preview.task.state, 'queued')
    const onDisk = JSON.parse(readFileSync(join(fx.paths.queueActiveDir, 'TASK-DASH-342.json'), 'utf8'))
    assert.equal(onDisk.state, 'review_plan')

    assert.throws(
      () => applyQueueVerdict({ env: fx.env, taskId: 'TASK-DASH-342', verdict: 'bogus', apply: false }),
      /lifecycle_verdict_invalid/
    )
    assert.throws(
      () => applyQueueVerdict({ env: fx.env, taskId: 'NOPE-404', verdict: 'ACCEPT', apply: false }),
      /queue_task_not_found/
    )
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('live server serves #342 panel routes with envelope and OpenAPI entries', async () => {
  const fx = makeFixture()
  const { server } = createSwarmServer({ env: fx.env, ssePollMs: 0 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/swarm`
  try {
    const lastTick = await (await fetch(`${base}/status/last-tick`)).json()
    assert.equal(lastTick.ok, true)
    assert.equal(lastTick.schema, 'swarm.lastTick/v1')
    assert.equal(lastTick.data.content, 'queue_idle tick complete')
    assert.equal(lastTick.data.status, 'idle')

    const timer = await (await fetch(`${base}/schedule/timer`)).json()
    assert.equal(timer.ok, true)
    assert.ok(['active', 'inactive', 'unknown'].includes(timer.data.timerState))
    assert.ok('nextRun' in timer.data && 'nextTrigger' in timer.data)

    const dropbox = await (await fetch(`${base}/health/dropbox`)).json()
    assert.equal(dropbox.ok, true)
    assert.equal(typeof dropbox.data.status, 'string')
    assert.equal(typeof dropbox.data.healthy, 'boolean')

    const queue = await (await fetch(`${base}/queue/active`)).json()
    assert.equal(queue.ok, true)
    const task = queue.data.tasks.find((t) => t.taskId === 'TASK-DASH-342')
    assert.ok(task, 'panel queue fixture visible')
    assert.equal(task.planSha256, 'abc123plan')

    const applied = await fetch(`${base}/queue/TASK-DASH-APPLY/verdict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verdict: 'ACCEPT', reason: 'looks good', expectedRevision: 1 })
    })
    const appliedBody = await applied.json()
    assert.equal(applied.status, 200)
    assert.equal(appliedBody.ok, true)
    assert.equal(appliedBody.data.applied, true)
    const onDisk = JSON.parse(readFileSync(join(fx.paths.queueActiveDir, 'task-TASK-DASH-APPLY.json'), 'utf8'))
    assert.equal(onDisk.state, 'queued')

    const invalid = await fetch(`${base}/queue/TASK-DASH-342/verdict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verdict: 'bogus', expectedRevision: 1 })
    })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error.code, 'verdict_failed')

    const spec = await (await fetch(`${base}/openapi.json`)).json()
    for (const p of ['/status/last-tick', '/schedule/timer', '/health/dropbox', '/queue/active', '/queue/{taskId}/verdict']) {
      assert.ok(spec.paths[p], `openapi path ${p}`)
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(fx.root, { recursive: true, force: true })
  }
})

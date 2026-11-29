import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveEnv,
  ok,
  err,
  buildOpenApiSpec,
  projectSchedule,
  listWorkflows,
  classifyMutationRisk
} from '../../../packages/swarm-sdk/src/index.mjs'

test('swarm-sdk: resolveEnv honors SWARM_* overrides and returns canonical contract', () => {
  const env = resolveEnv({
    MPW_DIR: '/tmp/mpw',
    SWARM_STATE_DIR: '/tmp/state',
    SWARM_API_URL: 'http://127.0.0.1:4200/api/swarm',
    SWARM_WINDOW_SEC: '120',
    SWARM_HORIZON_MS: '60000'
  })
  assert.equal(env.MPW_DIR, '/tmp/mpw')
  assert.equal(env.SWARM_STATE_DIR, '/tmp/state')
  assert.equal(env.SWARM_BOARD_DB, '/tmp/mpw/apps/api/data/workspace.sqlite')
  assert.equal(env.SWARM_API_URL, 'http://127.0.0.1:4200/api/swarm')
  assert.equal(env.SWARM_WINDOW_SEC, 120)
  assert.equal(env.SWARM_HORIZON_MS, 60000)
  assert.equal(env.killSwitch, 'clear')
})

test('swarm-sdk: ok/err envelopes follow swarm.<domain>/v1 contract', () => {
  const s = ok('env', { killSwitch: 'clear' })
  assert.deepEqual(s, { ok: true, schema: 'swarm.env/v1', data: { killSwitch: 'clear' } })
  const e = err('workflow', 'unrecoverable_mutation', 'blocked', { recoverable: false })
  assert.equal(e.ok, false)
  assert.equal(e.schema, 'swarm.workflow/v1')
  assert.equal(e.error.recoverable, false)
})

test('swarm-sdk: buildOpenApiSpec exposes OpenAPI 3.1 paths and Envelope schema', () => {
  const spec = buildOpenApiSpec({ serverUrl: 'http://127.0.0.1:4100/api/swarm' })
  assert.equal(spec.openapi, '3.1.0')
  assert.ok(spec.paths['/env'])
  assert.ok(spec.paths['/status'])
  assert.ok(spec.paths['/schedule'])
  assert.ok(spec.paths['/workflows/{id}/run'])
  assert.ok(spec.paths['/events'])
  assert.ok(spec.components.schemas.Envelope)
})

test('swarm-sdk: re-exports canonical schedule, workflow, and mutationGuard primitives', () => {
  const sched = projectSchedule({ tasks: [{ id: 1, title: 'T1', priority: 'high' }], cases: [] })
  assert.equal(sched.projected.length, 1)
  const wfs = listWorkflows({ workflowsDir: '/tmp/nonexistent-wf-dir' })
  assert.ok(wfs.some((w) => w.id === 'governed-cycle'))
  const risk = classifyMutationRisk('git reset --hard HEAD~1')
  assert.equal(risk.allowed, false)
})

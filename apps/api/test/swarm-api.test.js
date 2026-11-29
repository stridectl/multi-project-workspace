import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSwarmServer } from '../../../packages/swarm-sdk/src/server.mjs'

test('swarm-api: serves OpenAPI 3.1, env, workflows, dry-run run, and kill-switch over HTTP', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'swarm-api-test-'))
  const { server } = createSwarmServer({ env: { ...process.env, SWARM_STATE_DIR: stateDir } })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}/api/swarm`

  try {
    const spec = await (await fetch(`${base}/openapi.json`)).json()
    assert.equal(spec.openapi, '3.1.0')
    assert.ok(spec.paths['/workflows/{id}/run'])

    const envRes = await (await fetch(`${base}/env`)).json()
    assert.equal(envRes.ok, true)
    assert.equal(envRes.schema, 'swarm.env/v1')
    assert.equal(envRes.data.SWARM_STATE_DIR, stateDir)

    const wfs = await (await fetch(`${base}/workflows`)).json()
    assert.equal(wfs.ok, true)
    assert.ok(wfs.data.some((w) => w.id === 'governed-cycle'))

    const dryRun = await (await fetch(`${base}/workflows/governed-cycle/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execute: false })
    })).json()
    assert.equal(dryRun.ok, true)
    assert.equal(dryRun.data.mode, 'dry-run')

    const stopped = await (await fetch(`${base}/stop`, { method: 'POST' })).json()
    assert.equal(stopped.data.killSwitch, 'ARMED')

    const blocked = await fetch(`${base}/workflows/governed-cycle/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ execute: true })
    })
    assert.equal(blocked.status, 423)

    const resumed = await (await fetch(`${base}/resume`, { method: 'POST' })).json()
    assert.equal(resumed.data.killSwitch, 'clear')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(stateDir, { recursive: true, force: true })
  }
})

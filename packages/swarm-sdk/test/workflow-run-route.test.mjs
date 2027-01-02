import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSwarmServer } from '../src/server.mjs'

test('POST /workflows/:id/run uses server env option for loadWorkflow and runWorkflow', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'swarm-wf-route-'))
  try {
    const wfDir = join(stateDir, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    writeFileSync(
      join(wfDir, 'env-check.json'),
      JSON.stringify({
        schema: 'workflow/v1',
        id: 'env-check',
        title: 'Env forwarding check',
        steps: [
          {
            id: 'noop',
            action: 'command',
            command: ['node', '-e', 'console.log(process.env.TEST_SENTINEL || "missing")'],
            when: 'any'
          }
        ]
      })
    )

    const { server } = createSwarmServer({
      ssePollMs: 0,
      env: {
        ...process.env,
        SWARM_STATE_DIR: stateDir,
        TEST_SENTINEL: 'from-server-env'
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const res = await fetch(`${base}/api/swarm/workflows/env-check/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ execute: false })
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.data.ok, true)
      assert.equal(body.data.mode, 'dry-run')

      const missing = await fetch(`${base}/api/swarm/workflows/does-not-exist/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ execute: false })
      })
      assert.equal(missing.status, 404)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

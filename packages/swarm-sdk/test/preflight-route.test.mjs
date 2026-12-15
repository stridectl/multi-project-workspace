import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSwarmServer } from '../src/server.mjs'

test('POST /preflight runs the injected runner and validates query', async () => {
  const seen = []
  const { server } = createSwarmServer({
    ssePollMs: 0,
    preflightRunner: (query, opts) => {
      seen.push({ query, rootDir: opts.rootDir })
      return { recommendation: 'extend-existing', query, existingCodeMatches: [{}], promptHistory: { matches: [] }, llmTokensUsed: 0 }
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const res = await fetch(`${base}/api/swarm/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'add rate limiting' })
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.schema, 'swarm.preflight/v1')
    assert.equal(body.data.recommendation, 'extend-existing')
    assert.equal(seen[0].query, 'add rate limiting')
    assert.ok(seen[0].rootDir.includes('Code'))

    const bad = await fetch(`${base}/api/swarm/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: ' ' })
    })
    assert.equal(bad.status, 400)
    assert.equal(seen.length, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

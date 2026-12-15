import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSwarmServer } from '../src/server.mjs'

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function close(server) {
  return new Promise((resolve) => server.close(resolve))
}

function makeUpstream(label) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body, contentType: req.headers['content-type'] })
      const payload = JSON.stringify({ upstream: label, method: req.method, url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(payload)
    })
  })
  return { server, seen }
}

test('proxies /api/* to apps/api and /satellite/* (prefix stripped) to satellite; /api/swarm stays local', async () => {
  const api = makeUpstream('api')
  const sat = makeUpstream('satellite')
  const cocli = makeUpstream('co-cli')
  const apiPort = await listen(api.server)
  const satPort = await listen(sat.server)
  const cocliPort = await listen(cocli.server)
  const stateRoot = mkdtempSync(join(tmpdir(), 'swarm-proxy-state-'))
  const dist = mkdtempSync(join(tmpdir(), 'swarm-proxy-dist-'))
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<title>panel</title>\n')
  const { server } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: stateRoot },
    ssePollMs: 0,
    webDistDir: dist,
    apiProxyTarget: `http://127.0.0.1:${apiPort}`,
    satelliteProxyTarget: `http://127.0.0.1:${satPort}`,
    coCliProxyTarget: `http://127.0.0.1:${cocliPort}`
  })
  await listen(server)
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const tasks = await (await fetch(`${base}/api/tasks?status=todo`)).json()
    assert.equal(tasks.upstream, 'api')
    assert.equal(tasks.url, '/api/tasks?status=todo')
    assert.equal(api.seen[0].method, 'GET')

    const created = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'via proxy' })
    })
    const createdBody = await created.json()
    assert.equal(created.status, 200)
    assert.deepEqual(JSON.parse(createdBody.body), { title: 'via proxy' })
    assert.match(api.seen[1].contentType, /^application\/json/)

    const summary = await (await fetch(`${base}/satellite/summary`)).json()
    assert.equal(summary.upstream, 'satellite')
    assert.equal(summary.url, '/summary')
    assert.equal(sat.seen[0].url, '/summary')

    // SDK routes are not proxied even though they share the /api prefix.
    const status = await (await fetch(`${base}/api/swarm/status`)).json()
    assert.equal(status.ok, true)
    assert.equal(status.schema, 'swarm.status/v1')
    assert.equal(api.seen.length, 2)

    // Co-cli proxy: GET forwarded with prefix stripped; writes refused.
    const agents = await (await fetch(`${base}/co-cli/api/agents/status`)).json()
    assert.equal(agents.upstream, 'co-cli')
    assert.equal(agents.url, '/api/agents/status')
    assert.equal(cocli.seen.length, 1)

    const refused = await fetch(`${base}/co-cli/api/agents/status`, { method: 'POST', body: '{}' })
    assert.equal(refused.status, 405)
    assert.match((await refused.json()).error, /read-only/)
    assert.equal(cocli.seen.length, 1)

    // Static panel hosting still works alongside the proxy.
    const home = await fetch(`${base}/`)
    assert.equal(home.status, 200)
    assert.match(await home.text(), /panel/)
  } finally {
    await close(server)
    await close(api.server)
    await close(sat.server)
    await close(cocli.server)
    rmSync(stateRoot, { recursive: true, force: true })
    rmSync(dist, { recursive: true, force: true })
  }
})

test('co-cli agents/status is canonicalized at the gateway (aider ≡ vercel-aider, #462)', async () => {
  const upstream = createServer((req, res) => {
    const payload = JSON.stringify({
      pools: {
        kill_switch_active: false,
        pools: [
          { pool: 'aider', tier: 'T1-daily', available: true, dispatchable: true, reliability: 1, remaining_ratio: 1, burn_deficit: 0.87, used_5h: 0, reset_in_hours: 3.11 },
          { pool: 'vercel-aider', tier: 'T1-daily', available: true, dispatchable: true, reliability: 1, remaining_ratio: 0.9, burn_deficit: 0.5, used_5h: 23, reset_in_hours: 2.5 }
        ]
      },
      recent_ticks: [],
      rings: []
    })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(payload)
  })
  const upstreamPort = await listen(upstream)
  const stateRoot = mkdtempSync(join(tmpdir(), 'swarm-proxy-canon-'))
  const { server } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: stateRoot },
    ssePollMs: 0,
    coCliProxyTarget: `http://127.0.0.1:${upstreamPort}`
  })
  await listen(server)
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const body = await (await fetch(`${base}/co-cli/api/agents/status`)).json()
    assert.equal(body.pools.pools.length, 1)
    assert.equal(body.pools.pools[0].pool, 'vercel-aider')
    assert.deepEqual(body.pools.pools[0].aliases, ['aider'])
    assert.equal(body.pools.pools[0].used_5h, 23)
  } finally {
    await close(server)
    await close(upstream)
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('upstream unavailable degrades to 502 proxy_upstream_unavailable (main.js-shaped error)', async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'swarm-proxy-down-'))
  const { server } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: stateRoot },
    ssePollMs: 0,
    apiProxyTarget: 'http://127.0.0.1:9',
    satelliteProxyTarget: 'http://127.0.0.1:9'
  })
  await listen(server)
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const res = await fetch(`${base}/api/tasks`)
    assert.equal(res.status, 502)
    const body = await res.json()
    assert.match(body.error, /^proxy_upstream_unavailable: http:\/\/127\.0\.0\.1:9/)
  } finally {
    await close(server)
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

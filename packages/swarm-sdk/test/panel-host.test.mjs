import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSwarmServer, resolveStaticFile } from '../src/server.mjs'

function makeDist() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-panel-dist-'))
  const dist = join(root, 'dist')
  mkdirSync(join(dist, 'assets'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Swarm Panel</title><main id="app"></main>\n')
  writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log("panel")\n')
  writeFileSync(join(dist, 'assets', 'style-xyz.css'), 'body{margin:0}\n')
  return { root, dist }
}

async function withServer(options, fn) {
  const { server } = createSwarmServer({ ssePollMs: 0, ...options })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('resolveStaticFile serves index/assets, SPA-falls back, and blocks traversal', () => {
  const { root, dist } = makeDist()
  try {
    assert.equal(resolveStaticFile(dist, '/').filePath, join(dist, 'index.html'))
    assert.equal(resolveStaticFile(dist, '/index.html').contentType, 'text/html; charset=utf-8')
    assert.equal(resolveStaticFile(dist, '/assets/app-abc123.js').contentType, 'text/javascript; charset=utf-8')
    assert.equal(resolveStaticFile(dist, '/some/spa/route').filePath, join(dist, 'index.html'))
    assert.equal(resolveStaticFile(dist, '/assets/missing.js'), null)
    assert.equal(resolveStaticFile(dist, '/../secret.txt'), null)
    assert.equal(resolveStaticFile(dist, '/%2e%2e%2fsecret.txt'), null)
    assert.equal(resolveStaticFile(dist, '/assets/../../secret.txt'), null)
    writeFileSync(join(root, 'secret.txt'), 'outside dist\n')
    assert.equal(resolveStaticFile(dist, '/../secret.txt'), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('live server hosts panel at origin root while API routes stay intact', async () => {
  const { root, dist } = makeDist()
  const stateRoot = mkdtempSync(join(tmpdir(), 'swarm-panel-state-'))
  try {
    await withServer(
      { env: { ...process.env, SWARM_STATE_DIR: stateRoot }, webDistDir: dist },
      async (base) => {
        const home = await fetch(`${base}/`)
        assert.equal(home.status, 200)
        assert.match(home.headers.get('content-type'), /text\/html/)
        assert.match(await home.text(), /Swarm Panel/)

        const asset = await fetch(`${base}/assets/app-abc123.js`)
        assert.equal(asset.status, 200)
        assert.match(asset.headers.get('content-type'), /javascript/)
        assert.match(await asset.text(), /panel/)

        const head = await fetch(`${base}/`, { method: 'HEAD' })
        assert.equal(head.status, 200)
        assert.ok(Number(head.headers.get('content-length')) > 0)
        assert.equal(await head.text(), '')

        const spa = await fetch(`${base}/some/client/route`)
        assert.equal(spa.status, 200)
        assert.match(await spa.text(), /Swarm Panel/)

        const missing = await fetch(`${base}/assets/missing.js`)
        assert.equal(missing.status, 404)
        assert.equal((await missing.json()).error.code, 'not_found')

        const traversal = await fetch(`${base}/%2e%2e%2fpackage.json`)
        assert.equal(traversal.status, 404)

        const status = await (await fetch(`${base}/api/swarm/status`)).json()
        assert.equal(status.ok, true)
        assert.equal(status.schema, 'swarm.status/v1')
      }
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('missing dist degrades to a recoverable web_dist_missing 404', async () => {
  await withServer({ webDistDir: '/definitely/not-a-real-dist-dir-342' }, async (base) => {
    const res = await fetch(`${base}/`)
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.equal(body.error.code, 'web_dist_missing')
    assert.match(body.error.message, /apps\/web/)
    assert.equal(body.error.recoverable, true)
  })
})

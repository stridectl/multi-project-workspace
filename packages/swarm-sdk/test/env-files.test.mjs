import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importEnvFile, listEnvFiles, readEnvFile } from '../src/envFiles.mjs'
import { createSwarmServer } from '../src/server.mjs'

function makeFixture() {
  const mpw = mkdtempSync(join(tmpdir(), 'swarm-env-mpw-'))
  const state = mkdtempSync(join(tmpdir(), 'swarm-env-state-'))
  writeFileSync(join(mpw, '.env'), '# fixture env\nSECRET_A=supersecretvalue\nPLAIN=hello\n', { mode: 0o664 })
  const env = {
    ...process.env,
    MPW_DIR: mpw,
    SWARM_STATE_DIR: state,
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '1'
  }
  return { mpw, state, env }
}

test('list + read expose keys masked only (no values, fingerprint present)', () => {
  const fx = makeFixture()
  try {
    const list = listEnvFiles({ env: fx.env })
    assert.equal(list.length, 4)
    const ws = list.find((f) => f.scope === 'workspace')
    assert.equal(ws.exists, true)
    assert.equal(ws.keyCount, 2)
    assert.equal(list.find((f) => f.scope === 'apps/api').exists, false)

    const read = readEnvFile({ env: fx.env, scope: 'workspace' })
    assert.deepEqual(read.keys.map((k) => k.key), ['SECRET_A', 'PLAIN'])
    assert.equal(read.keys[0].masked, '••••••••')
    assert.equal(read.keys[0].length, 'supersecretvalue'.length)
    assert.match(read.keys[0].fingerprint, /^[0-9a-f]{12}$/)
    assert.ok(!JSON.stringify(read).includes('supersecretvalue'))
    assert.equal(readEnvFile({ env: fx.env, scope: '../etc/passwd' }), null)
  } finally {
    rmSync(fx.mpw, { recursive: true, force: true })
    rmSync(fx.state, { recursive: true, force: true })
  }
})

test('import merges atomically with backup+audit and never echoes values', () => {
  const fx = makeFixture()
  try {
    const before = statSync(join(fx.mpw, '.env'))
    assert.equal(before.mode & 0o777, 0o664)
    const result = importEnvFile({ env: fx.env, scope: 'workspace', content: 'SECRET_A=newvalue\nNEW_KEY=hello\n' })
    assert.deepEqual(result.written, ['SECRET_A', 'NEW_KEY'])
    assert.deepEqual(result.replaced, ['SECRET_A'])
    assert.deepEqual(result.added, ['NEW_KEY'])
    assert.ok(result.backup)

    const after = readFileSync(join(fx.mpw, '.env'), 'utf8')
    assert.match(after, /^# fixture env/m)
    assert.match(after, /^SECRET_A=newvalue$/m)
    assert.match(after, /^PLAIN=hello$/m)
    assert.match(after, /^NEW_KEY=hello$/m)
    assert.equal(statSync(join(fx.mpw, '.env')).mode & 0o777, 0o600)

    const backup = join(fx.state, 'backups', 'env', result.backup)
    assert.ok(existsSync(backup))
    assert.match(readFileSync(backup, 'utf8'), /supersecretvalue/)
    assert.equal(statSync(backup).mode & 0o777, 0o600)

    const audit = readFileSync(join(fx.state, 'overnight', 'env-audit.jsonl'), 'utf8')
    assert.ok(!audit.includes('newvalue'))
    assert.ok(audit.includes('"written":["SECRET_A","NEW_KEY"]'))
    assert.ok(!JSON.stringify(result).includes('newvalue'))
  } finally {
    rmSync(fx.mpw, { recursive: true, force: true })
    rmSync(fx.state, { recursive: true, force: true })
  }
})

test('import rejects invalid keys, empty content, unknown scopes', () => {
  const fx = makeFixture()
  try {
    assert.throws(() => importEnvFile({ env: fx.env, scope: 'workspace', content: 'BAD-KEY=x\n' }), /invalid key/)
    assert.throws(() => importEnvFile({ env: fx.env, scope: 'workspace', content: '# only comments\n' }), /no valid/)
    assert.throws(() => importEnvFile({ env: fx.env, scope: '../../etc', content: 'A=1\n' }), /unknown env scope/)
    // File untouched by rejected imports.
    assert.match(readFileSync(join(fx.mpw, '.env'), 'utf8'), /supersecretvalue/)
  } finally {
    rmSync(fx.mpw, { recursive: true, force: true })
    rmSync(fx.state, { recursive: true, force: true })
  }
})

test('server endpoints: masked read, scoped import, unknown scope 404', async () => {
  const fx = makeFixture()
  const { server } = createSwarmServer({ env: fx.env, ssePollMs: 0 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const list = await (await fetch(`${base}/api/swarm/env-files`)).json()
    assert.equal(list.ok, true)
    assert.equal(list.data.length, 4)

    const read = await (await fetch(`${base}/api/swarm/env-files/workspace`)).json()
    assert.equal(read.ok, true)
    assert.ok(!JSON.stringify(read).includes('supersecretvalue'))

    const unknown = await fetch(`${base}/api/swarm/env-files/nope`)
    assert.equal(unknown.status, 404)

    const imported = await fetch(`${base}/api/swarm/env-files/apps%2Fapi/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'API_KEY=xyz123\n' })
    })
    assert.equal(imported.status, 200)
    assert.match(readFileSync(join(fx.mpw, 'apps', 'api', '.env'), 'utf8'), /API_KEY=xyz123/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(fx.mpw, { recursive: true, force: true })
    rmSync(fx.state, { recursive: true, force: true })
  }
})

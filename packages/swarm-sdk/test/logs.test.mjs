import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectJournalLog, collectTickLog, redactLines } from '../src/logs.mjs'
import { createSwarmServer } from '../src/server.mjs'

test('redactLines masks credential contexts but preserves commit SHAs', () => {
  const input = [
    'API_KEY=supersecretvalue',
    'token: abcdef123456',
    'Authorization: Bearer abc.def.ghi',
    'curl https://user:hunter2@example.com/path',
    'ghp_1234567890abcdefghijklmnopqrstuv',
    'sk-proj-1234567890abcdefghij',
    'commit 8fba8048e1a44408a8972cbb76d8ffd737b30c48 landed',
    'plain log line with no secrets'
  ]
  const out = redactLines(input)
  assert.match(out[0], /^API_KEY=\[REDACTED\]$/)
  assert.match(out[1], /^token: \[REDACTED\]$/)
  assert.match(out[2], /Bearer \[REDACTED\]$/)
  assert.match(out[3], /user:\[REDACTED\]@example\.com/)
  assert.equal(out[4], '[REDACTED]')
  assert.equal(out[5], '[REDACTED]')
  assert.equal(out[6], input[6])
  assert.equal(out[7], input[7])
  assert.ok(!out.join('\n').includes('supersecretvalue'))
  assert.ok(!out.join('\n').includes('hunter2'))
})

test('redactLines collapses PEM private key blocks', () => {
  const out = redactLines([
    'before',
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvwIBADANBgkqhkiG9w0BAQEFAASC',
    '-----END PRIVATE KEY-----',
    'after'
  ])
  assert.deepEqual(out, ['before', '[REDACTED PEM BLOCK]', '[REDACTED PEM BLOCK]', '[REDACTED PEM BLOCK]', 'after'])
})

test('collectTickLog tails and redacts cron.log, clamps lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-logs-state-'))
  const env = { ...process.env, SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1' }
  try {
    const dir = join(root, 'overnight')
    mkdirSync(dir, { recursive: true })
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`)
    lines[19] = 'API_KEY=leakedsecret'
    writeFileSync(join(dir, 'cron.log'), lines.join('\n') + '\n')
    const data = collectTickLog({ env, lines: 3 })
    assert.equal(data.exists, true)
    assert.equal(data.lines.length, 3)
    assert.equal(data.lines[2], 'API_KEY=[REDACTED]')
    const missing = collectTickLog({ env: { ...env, SWARM_STATE_DIR: join(root, 'nope') } })
    assert.deepEqual(missing, { source: 'tick', exists: false, lines: [] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('collectJournalLog enforces allowlist and redacts stub output', () => {
  assert.throws(() => collectJournalLog({ unit: 'sshd', runJournal: () => '' }), /unknown journal unit/)
  const data = collectJournalLog({
    unit: 'swarm-api',
    lines: 2,
    runJournal: (args) => {
      assert.deepEqual(args, ['--user', '-u', 'swarm-api', '-n', '2', '--no-pager', '-o', 'short-iso'])
      return '2026-01-01T00:00:00+00:00 host node[1]: secret=abc123\nplain\n'
    }
  })
  assert.equal(data.unit, 'swarm-api')
  assert.match(data.lines[0], /secret=\[REDACTED\]/)
})

test('server serves /logs/tick and rejects unknown journal units', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-logs-route-'))
  const env = { ...process.env, SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1' }
  const dir = join(root, 'overnight')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cron.log'), 'hello tick\n')
  const { server } = createSwarmServer({ env, ssePollMs: 0 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const tick = await (await fetch(`${base}/api/swarm/logs/tick?lines=5`)).json()
    assert.equal(tick.ok, true)
    assert.equal(tick.schema, 'swarm.tickLog/v1')
    assert.deepEqual(tick.data.lines, ['hello tick'])

    const bad = await fetch(`${base}/api/swarm/logs/journal?unit=sshd`)
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error.code, 'unknown_unit')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})

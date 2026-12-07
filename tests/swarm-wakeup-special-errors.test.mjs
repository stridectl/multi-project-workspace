import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI_PATH = fileURLToPath(new URL('../scripts/swarm-cli.sh', import.meta.url))

function runWakeup(specialErrorLines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-wakeup-special-errors-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(root, 'sessions', 'swarm-sessions.json'), JSON.stringify({ sessions: [], pools: {} }))
  if (specialErrorLines !== undefined) {
    const dir = path.join(root, 'active', 'errors')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'special-errors.jsonl'), specialErrorLines)
  }

  try {
    const out = execFileSync('bash', [CLI_PATH, 'wakeup'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        SWARM_STATE_DIR: root,
        SWARM_STATE_LAYOUT: 'legacy',
        SWARM_WORKSPACE_ROOT: root,
      },
    })
    const match = out.match(/^specialErrors: (.+)$/m)
    assert.ok(match, 'wakeup emits specialErrors summary')
    return JSON.parse(match[1])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('swarm wakeup defaults specialErrors to empty when the ledger is missing', () => {
  assert.deepEqual(runWakeup(), { total: 0, grouped: [] })
})

test('swarm wakeup groups unresolved special errors by code, cli, and model', () => {
  const summary = runWakeup([
    { code: 'E_RATE', cli: 'alpha', model: 'm1', resolved: false, last_seen: '2026-12-01T00:00:00Z' },
    { code: 'E_RATE', cli: 'alpha', model: 'm1', resolved: false, last_seen: '2026-12-03T00:00:00Z' },
    { code: 'E_AUTH', cli: 'beta', model: 'm2', resolved: false, last_seen: '2026-12-02T00:00:00Z' },
  ].map(JSON.stringify).join('\n') + '\n')

  assert.deepEqual(summary, {
    total: 3,
    grouped: [
      { code: 'E_RATE', cli: 'alpha', model: 'm1', count: 2, last_seen: '2026-12-03T00:00:00Z' },
      { code: 'E_AUTH', cli: 'beta', model: 'm2', count: 1, last_seen: '2026-12-02T00:00:00Z' },
    ],
  })
})

test('swarm wakeup excludes resolved special errors', () => {
  const summary = runWakeup([
    { code: 'E_OPEN', cli: 'alpha', model: 'm1', resolved: false, last_seen: '2026-12-02T00:00:00Z' },
    { code: 'E_DONE', cli: 'alpha', model: 'm1', resolved: true, last_seen: '2026-12-03T00:00:00Z' },
  ].map(JSON.stringify).join('\n'))

  assert.deepEqual(summary, {
    total: 1,
    grouped: [{ code: 'E_OPEN', cli: 'alpha', model: 'm1', count: 1, last_seen: '2026-12-02T00:00:00Z' }],
  })
})

test('swarm wakeup ignores malformed special error JSONL lines', () => {
  const summary = runWakeup([
    '{malformed json',
    JSON.stringify({ code: 'E_OK', cli: 'alpha', model: 'm1', resolved: false, last_seen: '2026-12-04T00:00:00Z' }),
  ].join('\n'))

  assert.deepEqual(summary, {
    total: 1,
    grouped: [{ code: 'E_OK', cli: 'alpha', model: 'm1', count: 1, last_seen: '2026-12-04T00:00:00Z' }],
  })
})

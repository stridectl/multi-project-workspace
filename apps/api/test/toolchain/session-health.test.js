import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assessSessionHealth,
  CLI_TTL_MS,
  DEFAULT_SESSION_TTL_MS,
  sessionTtlMsForCli
} from '../../src/toolchain/dispatch/session-health.js'

const NOW = Date.parse('2026-01-15T12:00:00.000Z')
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const ago = (ms) => new Date(NOW - ms).toISOString()

test('CLI_TTL_MS: non-resumable direct-HTTP clis get 1h, default is 7d', () => {
  assert.equal(DEFAULT_SESSION_TTL_MS, 7 * DAY)
  assert.equal(CLI_TTL_MS.curl, HOUR)
  assert.equal(CLI_TTL_MS['noname:cli:rest'], HOUR)
  assert.equal(CLI_TTL_MS['noname:cli:remote-execution'], HOUR)
  assert.equal(Object.isFrozen(CLI_TTL_MS), true)
})

test('default cli keeps the long 7d TTL', () => {
  for (const session of [
    { lastUsedAt: ago(2 * DAY) },
    { cli: 'codex', lastUsedAt: ago(2 * DAY) },
    { cli: 'codex', lastUsedAt: ago(HOUR + 1) },
    { cli: 'codex', lastUsedAt: ago(7 * DAY) }
  ]) {
    const r = assessSessionHealth(session, NOW)
    assert.notEqual(r.state, 'expired')
    assert.notEqual(r.reason, 'ttl_elapsed')
  }
  const old = assessSessionHealth({ cli: 'codex', lastUsedAt: ago(8 * DAY) }, NOW)
  assert.equal(old.state, 'expired')
  assert.equal(old.reason, 'ttl_elapsed')
})

test('rest cli (and other direct-HTTP clis) expire at 1h', () => {
  for (const cli of ['curl', 'noname:cli:rest', 'noname:cli:remote-execution']) {
    const fresh = assessSessionHealth({ cli, lastUsedAt: ago(30 * 60 * 1000) }, NOW)
    assert.notEqual(fresh.state, 'expired', `${cli} at 30m must not be expired`)
    const stale = assessSessionHealth({ cli, lastUsedAt: ago(2 * HOUR) }, NOW)
    assert.equal(stale.state, 'expired', `${cli} at 2h must be expired`)
    assert.equal(stale.reason, 'ttl_elapsed')
  }
  // Boundary: exactly 1h is not yet expired (expiry is lastUsedAt + TTL < now).
  const edge = assessSessionHealth({ cli: 'noname:cli:rest', lastUsedAt: ago(HOUR) }, NOW)
  assert.notEqual(edge.state, 'expired')
  const past = assessSessionHealth({ cli: 'noname:cli:rest', lastUsedAt: ago(HOUR + 1) }, NOW)
  assert.equal(past.state, 'expired')
})

test('unknown cli uses the default TTL', () => {
  const fresh = assessSessionHealth({ cli: 'mystery-cli', lastUsedAt: ago(2 * DAY) }, NOW)
  assert.notEqual(fresh.state, 'expired')
  const stale = assessSessionHealth({ cli: 'mystery-cli', lastUsedAt: ago(8 * DAY) }, NOW)
  assert.equal(stale.state, 'expired')
  assert.equal(stale.reason, 'ttl_elapsed')
  assert.equal(sessionTtlMsForCli('mystery-cli'), DEFAULT_SESSION_TTL_MS)
  assert.equal(sessionTtlMsForCli(undefined), DEFAULT_SESSION_TTL_MS)
  assert.equal(sessionTtlMsForCli(null), DEFAULT_SESSION_TTL_MS)
  // Prototype property names must not resolve as table entries.
  assert.equal(sessionTtlMsForCli('constructor'), DEFAULT_SESSION_TTL_MS)
})

test('sessionTtlMs option still applies when cli has no table entry', () => {
  const r = assessSessionHealth(
    { cli: 'mystery-cli', lastUsedAt: ago(2 * HOUR) },
    NOW,
    { sessionTtlMs: HOUR }
  )
  assert.equal(r.state, 'expired')
  assert.equal(r.reason, 'ttl_elapsed')
})

test('explicit expiresAt still decides alone over per-cli TTL', () => {
  const session = {
    cli: 'noname:cli:rest',
    lastUsedAt: ago(2 * DAY),
    expiresAt: new Date(NOW + DAY).toISOString()
  }
  assert.notEqual(assessSessionHealth(session, NOW).state, 'expired')
})

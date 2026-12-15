import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectQuotaHeadroom, collectQuotaBurnRate, collectPoolCooldowns, parseBurnRateParams } from '../src/quotaHeadroom.mjs'
import { createSwarmServer } from '../src/server.mjs'

const NOW = Date.parse('2026-12-15T12:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()

function ledgerRow(pool, atMs, status = 'ok', elapsedMs = 100) {
  return JSON.stringify({ quotaPool: pool, taskId: 'T', status, atMs, at: iso(atMs), elapsedMs })
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-quota-test-'))
  const ledgerDir = join(root, 'ledger', 'overnight')
  const overnightDir = join(root, 'active', 'overnight')
  mkdirSync(ledgerDir, { recursive: true })
  mkdirSync(overnightDir, { recursive: true })
  const lines = [
    ledgerRow('agy-gemini', Date.parse('2026-12-01T10:00:00.000Z'), 'ok', 500), // old: burn-rate window only when wide
    ledgerRow('agy-gemini', Date.parse('2026-12-13T09:15:00.000Z'), 'ok', 700),
    ledgerRow('agy-gemini', Date.parse('2026-12-14T09:15:00.000Z'), 'exit_1', 300),
    ledgerRow('agy-gemini', Date.parse('2026-12-15T10:00:00.000Z'), 'ok', 1_200),
    ledgerRow('cline-free', Date.parse('2026-12-15T11:00:00.000Z'), 'exit_5', 50),
    ledgerRow('cline-free', Date.parse('2026-12-15T11:30:00.000Z'), 'ok', 80),
    'not-json-malformed'
  ]
  const ledgerPath = join(ledgerDir, 'pool-calls-5h.jsonl')
  writeFileSync(ledgerPath, lines.join('\n') + '\n')
  const snapshot = {
    schema: 'quota-snapshot/v1',
    updated_at: '2026-12-15T06:30:58.923245Z',
    burned_pct: { daily: 0, weekly: 37, monthly: 81.5 },
    pace_pct: { daily: 47.8809, weekly: 6.8401, monthly: 43.48 },
    pool_burned_pct: {
      'agy-gemini': { burned_pct: 37, remaining_ratio: 0.63, reset_in_hours: 5, observed_at: '2026-12-15T06:30:43.828Z', source: 'agy_live_query' }
    },
    pools: { 'agy-gemini': 'gemini-4-neon-low' }
  }
  const snapshotPath = join(overnightDir, 'quota-snapshot.json')
  writeFileSync(snapshotPath, JSON.stringify(snapshot))
  const poolStateDir = join(root, 'active', 'overnight', 'pool-state')
  mkdirSync(poolStateDir, { recursive: true })
  const agyPoolStatePath = join(poolStateDir, 'agy-gemini.json')
  writeFileSync(agyPoolStatePath, JSON.stringify({
    pool: 'agy-gemini', limits: null, quota: null, updated_at: '2026-12-15T06:30:43.828Z',
    cooldowns: {
      'agents:coverage': iso(NOW + 30 * 60_000),
      'entry:audit': iso(NOW - 60_000),
      'burned:lane': 'not-a-date'
    },
    outcomes: {
      ok: 3, fail: 1, timeouts: 0,
      recent: [
        { ts: iso(NOW - 3_600_000), success: true, exit_reason: 'ok' },
        { ts: iso(NOW - 600_000), success: false, exit_reason: 'nonzero_exit' }
      ]
    }
  }))
  writeFileSync(join(poolStateDir, 'cline-free.json'), JSON.stringify({
    pool: 'cline-free', limits: null, quota: null, updated_at: '2026-12-15T11:30:00.000Z',
    outcomes: { ok: 1, fail: 1, timeouts: 0, recent: [{ ts: iso(NOW - 1_800_000), success: false, exit_reason: 'nonzero_exit' }] }
  }))
  writeFileSync(join(poolStateDir, 'broken.json'), '{not-json')
  return { root, ledgerPath, snapshotPath, poolStateDir, agyPoolStatePath }
}

test('headroom: snapshot observation + recent ledger calls, bounded warnings', () => {
  const fx = makeFixture()
  try {
    const data = collectQuotaHeadroom({ stateDir: fx.root, now: NOW })
    assert.equal(data.available, true)
    assert.equal(data.source, 'quota-snapshot+ledger')
    assert.equal(data.window.burnedPct.weekly, 37)
    const agy = data.pools.find((p) => p.pool === 'agy-gemini')
    assert.equal(agy.remainingRatio, 0.63)
    assert.equal(agy.available, true)
    assert.equal(agy.resetAt, '2026-12-15T11:30:43.828Z')
    assert.deepEqual(agy.recentCalls5h, { total: 1, ok: 1, failed: 0 })
    const cline = data.pools.find((p) => p.pool === 'cline-free')
    assert.equal(cline.source, 'ledger')
    assert.equal(cline.available, null)
    assert.deepEqual(cline.recentCalls5h, { total: 2, ok: 1, failed: 1 })
    assert.deepEqual(cline.limitedBy, ['no_quota_observation'])
    assert.ok(data.warnings.some((w) => w.startsWith('malformed_lines_skipped')))
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('burn-rate: daily buckets zero-filled, hourly sparse, window bounds', () => {
  const fx = makeFixture()
  try {
    const daily = collectQuotaBurnRate({ stateDir: fx.root, now: NOW, nights: 3, bucket: 'daily' })
    assert.equal(daily.available, true)
    assert.equal(daily.windowStart, '2026-12-13T00:00:00.000Z')
    assert.equal(daily.zeroFilled, true)
    const agy = daily.series.find((s) => s.pool === 'agy-gemini')
    assert.equal(agy.buckets.length, 3)
    assert.deepEqual(agy.buckets.map((b) => [b.calls, b.ok, b.failed]), [[1, 1, 0], [1, 0, 1], [1, 1, 0]])
    assert.equal(agy.totals.elapsedMs, 700 + 300 + 1_200)
    const cline = daily.series.find((s) => s.pool === 'cline-free')
    assert.deepEqual(cline.buckets.map((b) => b.calls), [0, 0, 2])

    const hourly = collectQuotaBurnRate({ stateDir: fx.root, now: NOW, nights: 1, bucket: 'hourly' })
    assert.equal(hourly.zeroFilled, false)
    const hAgy = hourly.series.find((s) => s.pool === 'agy-gemini')
    assert.deepEqual(hAgy.buckets.map((b) => b.bucketStart), ['2026-12-15T10:00:00.000Z'])
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('cooldowns: pool-state lane countdowns + ledger failure history by status', () => {
  const fx = makeFixture()
  try {
    const data = collectPoolCooldowns({ stateDir: fx.root, now: NOW })
    assert.equal(data.available, true)
    assert.equal(data.source, 'pool-state+ledger')
    assert.equal(data.rateLimit.classified, false)
    const agy = data.pools.find((p) => p.pool === 'agy-gemini')
    assert.equal(agy.source, 'pool-state+ledger')
    assert.equal(agy.cooldown.active, true)
    assert.equal(agy.cooldown.nextUntil, iso(NOW + 30 * 60_000))
    assert.equal(agy.cooldown.nextRemainingMs, 30 * 60_000)
    assert.equal(agy.cooldown.activeLanes, 1)
    assert.equal(agy.cooldown.lanes.length, 2) // malformed lane entry skipped
    const expired = agy.cooldown.lanes.find((l) => l.lane === 'entry:audit')
    assert.equal(expired.active, false)
    assert.equal(expired.remainingMs, 0)
    assert.equal(agy.outcomes.ok, 3)
    assert.deepEqual(agy.outcomes.recent.map((r) => r.exitReason), ['ok', 'nonzero_exit'])
    assert.deepEqual(agy.ledger5h.byStatus, { ok: 1 })
    assert.equal(agy.ledger5h.lastFailureAt, null)

    const cline = data.pools.find((p) => p.pool === 'cline-free')
    assert.equal(cline.cooldown.active, false)
    assert.deepEqual(cline.cooldown.lanes, [])
    assert.deepEqual(cline.ledger5h.byStatus, { exit_5: 1, ok: 1 })
    assert.equal(cline.ledger5h.lastFailureAt, '2026-12-15T11:00:00.000Z')
    assert.ok(data.warnings.includes('malformed_pool_state_skipped:1'))
    assert.ok(data.warnings.includes('malformed_cooldown_entries_skipped:1'))
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('cooldowns: symlinked pool-state file escaping the root is rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-cooldown-link-'))
  const outside = mkdtempSync(join(tmpdir(), 'swarm-cooldown-outside-'))
  try {
    const outsideFile = join(outside, 'evil.json')
    writeFileSync(outsideFile, JSON.stringify({ pool: 'evil-pool', outcomes: { ok: 1, fail: 0, timeouts: 0, recent: [] } }))
    const poolStateDir = join(root, 'active', 'overnight', 'pool-state')
    mkdirSync(poolStateDir, { recursive: true })
    symlinkSync(outsideFile, join(poolStateDir, 'evil.json'))
    const data = collectPoolCooldowns({ stateDir: root, now: NOW })
    assert.equal(data.available, false)
    assert.ok(data.warnings.includes('pool_state_path_rejected'))
    assert.deepEqual(data.pools, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('parseBurnRateParams: validation + clamping', () => {
  assert.deepEqual(parseBurnRateParams({}), { ok: true, bucket: 'daily', nights: 7, clamped: false })
  assert.equal(parseBurnRateParams({ bucket: 'weekly' }).ok, false)
  assert.equal(parseBurnRateParams({ nights: '1.5' }).ok, false)
  assert.equal(parseBurnRateParams({ nights: 'abc' }).ok, false)
  assert.deepEqual(parseBurnRateParams({ nights: '999' }), { ok: true, bucket: 'daily', nights: 14, clamped: true })
  assert.deepEqual(parseBurnRateParams({ bucket: 'hourly', nights: '999' }), { ok: true, bucket: 'hourly', nights: 7, clamped: true })
})

test('unavailable state root degrades to structured empty payloads', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-quota-empty-'))
  try {
    const headroom = collectQuotaHeadroom({ stateDir: root, now: NOW })
    assert.equal(headroom.available, false)
    assert.equal(headroom.source, 'unavailable')
    assert.deepEqual(headroom.pools, [])
    const burn = collectQuotaBurnRate({ stateDir: root, now: NOW })
    assert.equal(burn.available, false)
    assert.deepEqual(burn.series, [])
    assert.ok(burn.warnings.includes('ledger_unavailable'))
    const cooldowns = collectPoolCooldowns({ stateDir: root, now: NOW })
    assert.equal(cooldowns.available, false)
    assert.deepEqual(cooldowns.pools, [])
    assert.ok(cooldowns.warnings.includes('pool_state_unavailable'))
    assert.ok(cooldowns.warnings.includes('ledger_unavailable'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('symlinked ledger escaping the state root is rejected fail-closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-quota-link-'))
  const outside = mkdtempSync(join(tmpdir(), 'swarm-quota-outside-'))
  try {
    const outsideFile = join(outside, 'pool-calls-5h.jsonl')
    writeFileSync(outsideFile, ledgerRow('agy-gemini', NOW) + '\n')
    const ledgerDir = join(root, 'ledger', 'overnight')
    mkdirSync(ledgerDir, { recursive: true })
    symlinkSync(outsideFile, join(ledgerDir, 'pool-calls-5h.jsonl'))
    const data = collectQuotaHeadroom({ stateDir: root, now: NOW })
    assert.equal(data.available, false)
    assert.ok(data.warnings.includes('ledger_path_rejected'))
    assert.deepEqual(data.pools, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('tail read bounds bytes and reports truncation', () => {
  const fx = makeFixture()
  try {
    const data = collectQuotaHeadroom({ stateDir: fx.root, now: NOW, tailBytes: 140 })
    assert.equal(data.truncated, true)
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('candidate resolution: newest ledger wins, canonical wins ties', () => {
  const makeDual = (legacyMtime, canonicalMtime) => {
    const root = mkdtempSync(join(tmpdir(), 'swarm-quota-dual-'))
    const legacyDir = join(root, 'overnight')
    const canonicalDir = join(root, 'ledger', 'overnight')
    mkdirSync(legacyDir, { recursive: true })
    mkdirSync(canonicalDir, { recursive: true })
    const legacyPath = join(legacyDir, 'pool-calls-5h.jsonl')
    const canonicalPath = join(canonicalDir, 'pool-calls-5h.jsonl')
    writeFileSync(legacyPath, ledgerRow('legacy-pool', Date.parse('2026-12-15T10:00:00.000Z')) + '\n')
    writeFileSync(canonicalPath, ledgerRow('canonical-pool', Date.parse('2026-12-15T10:00:00.000Z')) + '\n')
    utimesSync(legacyPath, legacyMtime, legacyMtime)
    utimesSync(canonicalPath, canonicalMtime, canonicalMtime)
    return { root }
  }

  // Newer canonical beats older legacy (the live F4 situation).
  const newer = makeDual(new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-15T00:00:00.000Z'))
  try {
    const burn = collectQuotaBurnRate({ stateDir: newer.root, now: NOW, nights: 7, bucket: 'daily' })
    assert.deepEqual(burn.series.map((x) => x.pool), ['canonical-pool'])
  } finally {
    rmSync(newer.root, { recursive: true, force: true })
  }

  // Newer legacy beats older canonical (latest mtime wins either way).
  const legacyNewer = makeDual(new Date('2026-12-15T00:00:00.000Z'), new Date('2026-12-01T00:00:00.000Z'))
  try {
    const burn = collectQuotaBurnRate({ stateDir: legacyNewer.root, now: NOW, nights: 7, bucket: 'daily' })
    assert.deepEqual(burn.series.map((x) => x.pool), ['legacy-pool'])
  } finally {
    rmSync(legacyNewer.root, { recursive: true, force: true })
  }

  // Equal mtimes: canonical layout wins the tie.
  const tieTime = new Date('2026-12-15T00:00:00.000Z')
  const tied = makeDual(tieTime, tieTime)
  try {
    const burn = collectQuotaBurnRate({ stateDir: tied.root, now: NOW, nights: 7, bucket: 'daily' })
    assert.deepEqual(burn.series.map((x) => x.pool), ['canonical-pool'])
  } finally {
    rmSync(tied.root, { recursive: true, force: true })
  }
})

test('swarm-api: /quota/headroom + /quota/burn-rate over HTTP, read-only', async () => {
  const fx = makeFixture()
  const { server } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: fx.root },
    ssePollMs: 0,
    sseHeartbeatMs: 0,
    quotaNow: () => NOW
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}/api/swarm`
  const ledgerBefore = readFileSync(fx.ledgerPath, 'utf8')
  const snapshotBefore = readFileSync(fx.snapshotPath, 'utf8')
  const poolStateBefore = readFileSync(fx.agyPoolStatePath, 'utf8')
  try {
    const spec = await (await fetch(`${base}/openapi.json`)).json()
    assert.ok(spec.paths['/quota/headroom'])
    assert.ok(spec.paths['/quota/burn-rate'])
    assert.ok(spec.paths['/quota/cooldowns'])

    const headroom = await (await fetch(`${base}/quota/headroom`)).json()
    assert.equal(headroom.ok, true)
    assert.equal(headroom.schema, 'swarm.quotaHeadroom/v1')
    assert.ok(headroom.data.pools.some((p) => p.pool === 'agy-gemini' && p.remainingRatio === 0.63))

    const burn = await (await fetch(`${base}/quota/burn-rate?nights=2&bucket=daily`)).json()
    assert.equal(burn.ok, true)
    assert.equal(burn.data.series.find((s) => s.pool === 'agy-gemini').buckets.length, 2)

    const clamped = await (await fetch(`${base}/quota/burn-rate?nights=999`)).json()
    assert.equal(clamped.data.nights, 14)
    assert.equal(clamped.data.clamped, true)

    const bad = await fetch(`${base}/quota/burn-rate?bucket=weekly`)
    assert.equal(bad.status, 400)

    const cooldowns = await (await fetch(`${base}/quota/cooldowns`)).json()
    assert.equal(cooldowns.ok, true)
    assert.equal(cooldowns.schema, 'swarm.quotaCooldowns/v1')
    const agyCd = cooldowns.data.pools.find((p) => p.pool === 'agy-gemini')
    assert.equal(agyCd.cooldown.active, true)
    assert.equal(agyCd.cooldown.nextRemainingMs, 30 * 60_000)

    assert.equal(readFileSync(fx.ledgerPath, 'utf8'), ledgerBefore)
    assert.equal(readFileSync(fx.snapshotPath, 'utf8'), snapshotBefore)
    assert.equal(readFileSync(fx.agyPoolStatePath, 'utf8'), poolStateBefore)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(fx.root, { recursive: true, force: true })
  }
})

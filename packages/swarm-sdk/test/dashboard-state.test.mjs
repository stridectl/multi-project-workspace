import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalizeAgentPools, canonicalizeAgentTicks, collectDashboardState } from '../src/dashboardState.mjs'
import { createSwarmServer } from '../src/server.mjs'

const CONTRACT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'env-name-aliases.v4.json')
const CANONICAL = Object.keys(JSON.parse(readFileSync(CONTRACT, 'utf8')).poolAliases)[0]

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-dash-state-'))
  const env = {
    ...process.env,
    SWARM_STATE_DIR: root,
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '1'
  }
  const put = (rel, content) => {
    const file = join(root, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  put('overnight/overnight-report.json', {
    ok: true, mode: 'overnight', stopReason: 'queue_idle', ticksExecuted: 3,
    consecutiveFailures: 0, discoveryRuns: 1, elapsedMs: 1200,
    writtenAt: new Date().toISOString(), queueStats: { queued: 1 }
  })
  put('overnight/last-tick-status.txt', 'idle fixture\n')
  put(`overnight/pool-state/${CANONICAL}.json`, {
    pool: CANONICAL,
    outcomes: { ok: 2, fail: 1, timeouts: 0, recent: [{ ts: '2026-01-01T00:00:00Z', status: 'ok' }] },
    cooldowns: { 'lane:x': new Date(Date.now() + 60000).toISOString() },
    quota: { remaining_pct: 55 }
  })
  put('overnight/pool-state/old-pool.json', { pool: 'totally-legacy-pool', outcomes: { ok: 0, fail: 0 } })
  put('queue/active/TASK-1.json', { taskId: 'TASK-1', state: 'queued', priority: 'P2' })
  put('cases/a.json', '{}')
  put('cases/b.json', '{}')
  put('wishlist/items.json', { W1: { id: 'W1', title: 'Wish one', state: 'open_wishlist' } })
  put('sessions/swarm-sessions.json', {
    updatedAt: '2026-01-01T00:00:00Z',
    quotaObservations: [{ quotaPool: CANONICAL, weeklyRemainingPct: 42, source: 'fixture' }]
  })
  put('handoffs/latest-auto-handoff.md', 'short\n')
  return { root, env }
}

const stubGate = async () => ({ decision: { allow_dispatch: false, bottleneck: 'cpu' } })

test('collectDashboardState aggregates run, legacy pools, queue, registries, alerts', async () => {
  const fx = makeFixture()
  try {
    const state = await collectDashboardState({ env: fx.env, runScaleGate: stubGate })
    assert.equal(state.killSwitch, false)
    assert.equal(state.run.ticks, 3)
    assert.equal(state.lastTick, 'idle fixture')

    const canonical = state.pools.find((p) => p.pool === CANONICAL)
    assert.ok(canonical, 'canonical pool present')
    assert.equal(canonical.legacy, false)
    assert.equal(canonical.ok, 2)
    assert.equal(canonical.cooldowns.length, 1)

    const legacy = state.pools.find((p) => p.pool === 'totally-legacy-pool')
    assert.ok(legacy, 'legacy pool present')
    assert.equal(legacy.legacy, true)

    assert.deepEqual(state.queue.byState, { queued: 1 })
    assert.equal(state.registries.cases, 2)
    assert.equal(state.wishlists.length, 1)
    assert.equal(state.wishlists[0].title, 'Wish one')
    assert.equal(state.quotaObservations[0].quotaPool, CANONICAL)
    assert.equal(state.sessionRotation.rotateRecommended, false)
    assert.ok(state.alerts.some((a) => a.text.includes('Scale gate blocking dispatch')))
    assert.ok(state.alerts.some((a) => a.text.includes('cooldown lane:x')))
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('server exposes observatory aggregation at /api/swarm/dashboard/state', async () => {
  const fx = makeFixture()
  const { server } = createSwarmServer({ env: fx.env, ssePollMs: 0 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const body = await (await fetch(`${base}/api/swarm/dashboard/state`)).json()
    assert.equal(body.ok, true)
    assert.equal(body.schema, 'swarm.dashboardState/v1')
    assert.equal(body.data.stateRoot, fx.root)
    assert.ok(body.data.pools.some((p) => p.pool === 'totally-legacy-pool' && p.legacy === true))
    assert.equal(body.data.registries.cases, 2)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('canonicalizeAgentPools merges aider into vercel-aider (#462)', () => {
  const aliasMap = new Map([['aider', 'vercel-aider'], ['vercel', 'vercel-aider']])
  const merged = canonicalizeAgentPools([
    { pool: 'aider', tier: 'T1-daily', available: true, dispatchable: true, reliability: 1, remaining_ratio: 1, burn_deficit: 0.87, used_5h: 0, reset_in_hours: 3.11 },
    { pool: 'vercel-aider', tier: 'T1-daily', available: true, dispatchable: true, reliability: 1, remaining_ratio: 0.9, burn_deficit: 0.5, used_5h: 23, reset_in_hours: 2.5 },
    { pool: 'gemini-api', tier: 'T1-daily', available: true, dispatchable: true, used_5h: 4 }
  ], aliasMap)
  assert.equal(merged.length, 2)
  const aider = merged.find((p) => p.pool === 'vercel-aider')
  assert.deepEqual(aider.aliases, ['aider'])
  assert.equal(aider.used_5h, 23)
  assert.equal(aider.remaining_ratio, 0.9)
  assert.equal(aider.burn_deficit, 0.87)
  assert.equal(aider.reset_in_hours, 2.5)
  assert.equal(aider.dispatchable, true)
  assert.ok(merged.some((p) => p.pool === 'gemini-api' && !p.aliases))
  assert.equal(aider.legacy, true, 'merged alias drift stays LEGACY-visible')
})

test('canonicalizeAgentPools flags unknown names legacy when canonical set known', () => {
  const aliasMap = new Map([['aider', 'vercel-aider']])
  const merged = canonicalizeAgentPools([
    { pool: 'vercel-aider', available: true },
    { pool: 'gateway:colab', available: true },
    { pool: 'opencode-console-groq', available: true },
  ], aliasMap, ['vercel-aider', 'gemini-api'])
  assert.equal(merged.find((p) => p.pool === 'vercel-aider').legacy, undefined)
  assert.equal(merged.find((p) => p.pool === 'gateway:colab').legacy, true)
  assert.equal(merged.find((p) => p.pool === 'opencode-console-groq').legacy, true)
})

test('canonicalizeAgentTicks renames alias pools, preserves other fields', () => {
  const aliasMap = new Map([['aider', 'vercel-aider'], ['opencode', 'opencode-opencode']])
  const ticks = [
    { pool: 'aider', job: 'implement', tier: 'T1-daily' },
    { pool: 'opencode-opencode', job: 'plan', tier: 'T1-daily' },
    { pool: 'gateway:colab', job: 'discover' },
    { job: 'review' },
  ]
  const out = canonicalizeAgentTicks(ticks, aliasMap)
  assert.deepEqual(out.map((t) => t.pool), ['vercel-aider', 'opencode-opencode', 'gateway:colab', undefined])
  assert.equal(out[0].job, 'implement')
})

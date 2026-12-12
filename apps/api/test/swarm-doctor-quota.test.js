import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildRelayQuotaSummary, formatRelayQuotaDoctor, quotaReasonCode } from '../../../scripts/swarm-doctor-quota.mjs'
import { loadPoolBudgets, readLiveSqliteQuota } from '../../../scripts/swarm-quota-ring.mjs'

// #190: `swarm doctor` must surface the relay's quota admission view without
// duplicating the budget math (it reuses loadPoolBudgets + countPoolCallsInWindow).

test('buildRelayQuotaSummary counts all provider-available pools without CONSERVE tiers', () => {
  const statusInfo = {
    ok: true,
    source: 'sqlite',
    quota: {
      'nous-hermes-free': { weeklyRemainingPct: 100 },
      'gemini-api-key': { weeklyRemainingPct: 42 },
      'cloudflare-workers-ai': { weeklyRemainingPct: 100 },
      'agy-gemini': { weeklyRemainingPct: 13 }
    },
    conservePools: ['agy-gemini']
  }
  const budgets = loadPoolBudgets({ quota: statusInfo.quota, conservePools: statusInfo.conservePools })
  const summary = buildRelayQuotaSummary({
    stateDir: '/nonexistent-state',
    statusInfo,
    budgets,
    countCalls: (pool) => (pool === 'gemini-api-key' ? 5 : pool === 'nous-hermes-free' ? 9 : 0)
  })

  assert.equal(summary.schema, 'relay-quota-summary/v1')
  assert.equal(summary.ok, true)
  assert.equal(summary.source, 'sqlite')
  // Monthly/weekly labels and ahead-of-pace conservation no longer exclude pools.
  // #205 registered cline-free / mistral-vibe / codex-exec (+3), #240 added 5 OpenCode console/vercel pools (+5),
  // graphn lane added 'graphn-ai' (+1) -> 19 pools, 16 eligible.
  // #317 audit added 'colab-free'/'kaggle-free' policy entries (+2) -> 21 pools, 18 eligible.
  // agy-argon consolidated into agy-gemini (2026-11-29) -> 20 pools, 18 eligible.
  assert.equal(summary.total, 20)
  assert.equal(summary.eligibleCount, 20)
  assert.equal(summary.conserveCount, 0)
  assert.equal(summary.totalCalls, 14)
  assert.match(summary.headline, /^relay_quota: 20\/20 available pools \(14 observed calls\/5h; round-robin allocation\)$/)
  // Top lanes are eligible and sorted by weekly remaining desc.
  assert.equal(summary.top.length <= 4, true)
  assert.ok(summary.top.every((b) => b.eligible))
  assert.deepEqual(
    summary.pools.filter((p) => !p.eligible).map((p) => `${p.pool}:${p.reasonCode}`).sort(),
    []
  )
})

test('buildRelayQuotaSummary ignores legacy conserve flags and synthetic caps', () => {
  const statusInfo = { ok: true, source: 'sqlite', quota: {}, conservePools: [] }
  const budgets = loadPoolBudgets({ quota: {}, conservePools: [] })
  // Mirror loadPoolBudgets' own cap arithmetic so the injected count agrees.
  for (const b of Object.values(budgets)) {
    if (b.pool === 'agy-gemini') b.callsInWindow = 4
  }
  const summary = buildRelayQuotaSummary({
    stateDir: '/nonexistent-state',
    statusInfo,
    budgets,
    allowConserve: true,
    countCalls: (pool) => (pool === 'agy-gemini' ? 4 : 0)
  })

  assert.equal(summary.allowConserve, false)
  assert.match(summary.headline, /round-robin allocation/)
  // agy-gemini has a real 4/5h cap -> reasonCode cap5h; uncapped $0 pools stay admitted.
  // Note loadPoolBudgets already computes admitted=true for a conserve pool whose weekly
  // quota is intact, so eligibility (not admission) is what excludes it by default.
  const gemini = summary.pools.find((p) => p.pool === 'agy-gemini')
  const hermes = summary.pools.find((p) => p.pool === 'nous-hermes-free')
  assert.equal(gemini.reasonCode, 'admitted')
  assert.equal(gemini.eligible, true)
  assert.equal(gemini.cap, null)
  assert.equal(hermes.quotaAdmitted, true)
  assert.equal(hermes.cap, null)
  assert.equal(quotaReasonCode({ quotaAdmitted: true, conserve: false, callsInWindow: 0 }), 'admitted')
})

test('formatRelayQuotaDoctor renders the summary line and lane lines, or an honest unavailable line', () => {
  const summary = {
    ok: true,
    headline: 'relay_quota: 2/10 available pools (3 observed calls/5h; round-robin allocation)',
    top: [
      { pool: 'gemini-api-key', eligible: true, quotaAdmitted: true, remainingPct: 42, resetAt: null }
    ]
  }
  assert.deepEqual(formatRelayQuotaDoctor(summary), [
    'relay_quota: 2/10 available pools (3 observed calls/5h; round-robin allocation)',
    '  gemini-api-key: eligible=true available=true remaining=42% reset=unknown'
  ])
  assert.deepEqual(formatRelayQuotaDoctor({ ...summary, top: [] }), [
    'relay_quota: 2/10 available pools (3 observed calls/5h; round-robin allocation)',
    '  (no eligible pool)'
  ])
  assert.deepEqual(formatRelayQuotaDoctor({ ok: false }), ['relay_quota: unavailable (quota store unreadable)'])
})

test('live quota store + doctor summary agrees with `swarm relay quota-status`', () => {
  const scriptPath = resolve(new URL('../../../scripts/swarm-relay.mjs', import.meta.url).pathname)
  const out = execFileSync(process.execPath, [scriptPath, 'quota-status'], { encoding: 'utf8' })

  const statusInfo = readLiveSqliteQuota()
  assert.equal(statusInfo.ok, true)
  const budgets = loadPoolBudgets({ countCalls: () => 0, quota: statusInfo.quota, conservePools: statusInfo.conservePools })
  const summary = buildRelayQuotaSummary({ stateDir: '/nonexistent-state', statusInfo, budgets })

  // Every pool the relay prints must appear in the doctor summary with the same verdict.
  for (const line of out.split('\n')) {
    const m = line.match(/^\s{2}(\S+): eligible=(\w+) available=(\w+)/)
    if (!m) continue
    const pool = summary.pools.find((p) => p.pool === m[1])
    assert.ok(pool, `doctor summary missing pool ${m[1]}`)
    assert.equal(String(pool.eligible), m[2], `${m[1]} eligible`)
    assert.equal(String(pool.quotaAdmitted), m[3], `${m[1]} quotaAdmitted`)
    assert.equal(String(pool.conserve), 'false')
  }
})

test('swarm doctor prints a relay quota summary block', () => {
  const cli = resolve(new URL('../../../scripts/swarm-cli.sh', import.meta.url).pathname)
  const home = mkdtempSync(join(tmpdir(), 'doctor-home-'))
  const stateRoot = join(home, '.local/state/curl-ai-bridge')
  try {
    // Minimal registry so `swarm status` (the doctor's first step) can run offline.
    mkdirSync(join(stateRoot, 'sessions'), { recursive: true })
    writeFileSync(join(stateRoot, 'sessions/swarm-sessions.json'), JSON.stringify({ sessions: [] }))
    const out = execFileSync('bash', [cli, 'doctor'], { encoding: 'utf8', cwd: resolve(new URL('../../', import.meta.url).pathname), env: { ...process.env, HOME: home, SWARM_STATE_ROOT: stateRoot, SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1' }, timeout: 60_000 })
    assert.match(out, /relay_quota:/)
    assert.ok(out.includes('available pools (') && out.includes('round-robin allocation'))
    // The per-lane lines are the doctor's added value over the raw guardrails line.
    assert.match(out, /\n  \S+: eligible=(true|false) available=(true|false) remaining=/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

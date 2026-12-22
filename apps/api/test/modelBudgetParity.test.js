/**
 * MODEL-BUDGET-PORT-001 Tier 0 - golden parity fixtures for createModelBudget.
 *
 * This test pins the externally observable behavior of the current adapter
 * (modelBudgetAdapter.js) with a fixed clock, explicit env and a deterministic
 * store. Later tiers of the port extraction must keep these goldens
 * byte-identical unless a behavior change is explicitly approved.
 *
 * Goldens live in test/fixtures/modelBudget/<scenario>.json and are committed.
 * Regenerate a golden only when a behavior change is approved:
 *
 *   UPDATE_MODEL_BUDGET_GOLDENS=1 node --test test/modelBudgetParity.test.js
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createDatabase } from '../src/database.js'
import { createModelBudget } from '../src/modelBudgetAdapter.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const GOLDEN_DIR = join(HERE, 'fixtures', 'modelBudget')
const UPDATE = process.env.UPDATE_MODEL_BUDGET_GOLDENS === '1'

const MINUTE = 60000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function clockAt(iso) {
  let now = Date.parse(iso)
  return {
    now: () => now,
    advance(ms) { now += ms },
    set(value) { now = Date.parse(value) }
  }
}

/**
 * Canonical JSON with lossless encoding of values JSON would otherwise drop:
 * undefined -> {"$undefined":true}, non-finite numbers -> {"$number":"Infinity"}.
 */
function canonical(value) {
  return JSON.stringify(value, (key, item) => {
    if (item === undefined) return { $undefined: true }
    if (typeof item === 'number' && !Number.isFinite(item)) return { $number: String(item) }
    if (typeof item === 'bigint') return { $bigint: String(item) }
    return item
  }, 2)
}

/**
 * Deterministic in-memory stand-in for the SQLite quota repository. It mirrors
 * the method contract createModelBudget consumes; the SQLite path is exercised
 * separately by scenarios with `repository: 'sqlite'`.
 */
function createMemoryRepository() {
  const rows = new Map() // `${id}|${policy}|${bucket}` -> used
  const key = (id, policy, bucket) => `${id}|${policy}|${bucket}`
  const parse = (entry) => {
    const [id, policy, bucket] = entry.split('|')
    return { id, policy, bucket: Number(bucket) }
  }
  return {
    getQuota(id, policy, bucket) { return rows.get(key(id, policy, bucket)) },
    addQuota(id, policy, bucket, amount) {
      const next = (rows.get(key(id, policy, bucket)) ?? 0) + amount
      rows.set(key(id, policy, bucket), next)
      return next
    },
    setQuota(id, policy, bucket, used) {
      rows.set(key(id, policy, bucket), used)
      return used
    },
    deleteQuotaPolicy(id, policy) {
      for (const entry of [...rows.keys()]) {
        const row = parse(entry)
        if (row.id === id && row.policy === policy) rows.delete(entry)
      }
    },
    getLatestQuota(id, policy) {
      const matches = [...rows.entries()]
        .map(([entry, used]) => ({ ...parse(entry), used }))
        .filter((row) => row.id === id && row.policy === policy)
        .sort((a, b) => b.bucket - a.bucket)
      return matches[0] ? [matches[0].bucket, matches[0].used] : undefined
    },
    listQuota(id, policy) {
      return [...rows.entries()]
        .map(([entry, used]) => ({ ...parse(entry), used }))
        .filter((row) => row.id === id && row.policy === policy)
        .sort((a, b) => a.bucket - b.bucket)
    },
    listQuotaByPolicy(policy) {
      return [...rows.entries()]
        .map(([entry, used]) => ({ ...parse(entry), used }))
        .filter((row) => row.policy === policy)
        .sort((a, b) => a.bucket - b.bucket)
    },
    pruneQuotaBefore(before) {
      for (const entry of [...rows.keys()]) {
        if (parse(entry).bucket < before) rows.delete(entry)
      }
    }
  }
}

/**
 * Scenario contract:
 * - name: golden file base name
 * - env / profiles: passed to createModelBudget
 * - start: fixed clock origin
 * - repository: undefined (memory buckets) | 'memory-repo' | 'sqlite'
 * - steps: ordered list of
 *     { advance: ms }                  move the clock
 *     { do: action, args: [...], as }   seed action; `as` stores the result
 *     { probe: name, args: [...] }      recorded in the golden
 *     { recreate: true }               new budget instance on the same store
 *     { setEnv: { KEY: value } }         mutate the scenario env object in place
 *   `$name` in args resolves to the stored result (or its reservationId).
 */
const SCENARIOS = [
  {
    name: 'legacy-daily-requests-day-rollover',
    env: { KAGGLE_AI_MAX_REQUESTS_PER_DAY: '2' },
    start: '2026-01-15T23:30:00Z',
    steps: [
      { probe: 'snapshot', args: ['kaggle-3b'] },
      { do: 'record', args: ['kaggle-3b'] },
      { do: 'record', args: ['kaggle-3b'] },
      { probe: 'snapshot', args: ['kaggle-3b'] },
      { probe: 'check', args: ['kaggle-3b'] },
      { advance: 2 * HOUR }, // crosses UTC midnight
      { probe: 'snapshot', args: ['kaggle-3b'] },
      { probe: 'check', args: ['kaggle-3b'] }
    ]
  },
  {
    name: 'observed-requests-and-429-cooldown',
    env: { OPENCODE_AI_MAX_REQUESTS_PER_DAY: '3' },
    start: '2026-01-15T10:00:00Z',
    steps: [
      { do: 'record', args: ['opencode'] },
      { do: 'observe429', args: ['opencode', { retryAfter: 90 }] },
      { probe: 'snapshot', args: ['opencode'] },
      { probe: 'check', args: ['opencode'] },
      { advance: 91 * 1000 },
      { probe: 'snapshot', args: ['opencode'] },
      { probe: 'check', args: ['opencode'] },
      { advance: DAY },
      { probe: 'snapshot', args: ['opencode'] }
    ]
  },
  {
    name: 'agy-shared-pools-and-reservations',
    env: {
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '20',
      AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '5'
    },
    start: '2026-01-12T10:00:00Z', // Monday UTC
    steps: [
      { do: 'reserve', args: ['agy', { scope: 'claude-sonnet-5-5-medium', calls: 2 }], as: 'r1' },
      { probe: 'snapshot', args: ['agy', 'gpt-oss-120b-medium'] },
      { probe: 'snapshot', args: ['agy', 'gemini-3.8-flash-medium'] },
      { do: 'settle', args: ['$r1'] },
      { do: 'record', args: ['agy', 1, 'gpt-oss-120b-medium'] },
      { probe: 'snapshot', args: ['agy', 'claude-sonnet-5-5-medium'] },
      { do: 'observe429', args: ['agy', { scope: 'claude-sonnet-5-5-medium', retryAfter: 300 }] },
      { probe: 'check', args: ['agy', 'gpt-oss-120b-medium'] },
      { probe: 'check', args: ['agy', 'gemini-3.8-flash-high'] },
      { advance: 301 * 1000 },
      { probe: 'check', args: ['agy', 'gpt-oss-120b-medium'] },
      { probe: 'headroom', args: ['agy', 'gemini-3.8-flash-medium'] }
    ]
  },
  {
    name: 'agy-session-window-pacing',
    env: {
      AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '10',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '40'
    },
    start: '2026-01-14T09:00:00Z', // Wednesday UTC, mid-week
    steps: [
      { do: 'record', args: ['agy', 3, 'gemini-3.8-flash-medium'] },
      { probe: 'snapshot', args: ['agy', 'gemini-3.8-flash-medium'] },
      { probe: 'headroom', args: ['agy', 'gemini-3.8-flash-medium'] },
      { advance: 5 * HOUR },
      { probe: 'snapshot', args: ['agy', 'gemini-3.8-flash-medium'] }
    ]
  },
  {
    name: 'synced-week-reset-and-synced-at',
    env: { AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '20' },
    start: '2026-01-14T09:00:00Z',
    steps: [
      { do: 'syncPoolState', args: ['agy', { scope: 'gemini-3.8-flash-medium', weeklyRemainingPercent: 40, weeklyResetSeconds: 3 * DAY / 1000, sessionRemainingPercent: 80, sessionResetSeconds: 2 * HOUR / 1000 }] },
      { probe: 'snapshot', args: ['agy', 'gemini-3.8-flash-medium'] },
      { probe: 'headroom', args: ['agy', 'gemini-3.8-flash-medium'] },
      { advance: 3 * DAY },
      { probe: 'snapshot', args: ['agy', 'gemini-3.8-flash-medium'] }
    ]
  },
  {
    name: 'reservation-ttl-expiry',
    env: { OPENCODE_AI_MAX_REQUESTS_PER_DAY: '5' },
    start: '2026-01-15T10:00:00Z',
    steps: [
      { do: 'reserve', args: ['opencode', { calls: 2, ttlMs: 60 * 1000 }], as: 'r1' },
      { probe: 'snapshot', args: ['opencode'] },
      { advance: 61 * 1000 },
      { probe: 'snapshot', args: ['opencode'] },
      { do: 'release', args: ['$r1'] },
      { probe: 'snapshot', args: ['opencode'] }
    ]
  },
  {
    name: 'los-angeles-fixed-day-dst-boundary',
    profiles: {
      api: [{
        unit: 'requests',
        limit: 4,
        window: 'day',
        reset: 'fixed',
        timezone: 'America/Los_Angeles'
      }]
    },
    start: '2026-03-08T09:30:00Z', // 01:30 PST on the DST spring-forward day
    steps: [
      { probe: 'snapshot', args: ['api'] },
      { do: 'record', args: ['api'] },
      { do: 'record', args: ['api'] },
      { probe: 'snapshot', args: ['api'] },
      { advance: 2 * HOUR }, // 04:30 PDT after the jump
      { probe: 'snapshot', args: ['api'] },
      { advance: 24 * HOUR },
      { probe: 'snapshot', args: ['api'] }
    ]
  },
  {
    name: 'sqlite-persistence-and-recreate',
    env: { KAGGLE_AI_MAX_REQUESTS_PER_DAY: '3' },
    start: '2026-01-15T10:00:00Z',
    repository: 'sqlite',
    steps: [
      { do: 'record', args: ['kaggle-3b'] },
      { do: 'record', args: ['kaggle-3b'] },
      { probe: 'snapshot', args: ['kaggle-3b'] },
      { recreate: true },
      { probe: 'snapshot', args: ['kaggle-3b'] },
      { probe: 'check', args: ['kaggle-3b'] },
      { do: 'observe429', args: ['kaggle-3b', { retryAfter: 120 }] },
      { recreate: true },
      { probe: 'check', args: ['kaggle-3b'] },
      { advance: 121 * 1000 },
      { probe: 'check', args: ['kaggle-3b'] }
    ]
  },
  {
    // MODEL-BUDGET-ENV-SNAPSHOT-002: the environment is frozen at construction,
    // so mutating the caller's object afterwards cannot move the observed day
    // bucket (UTC Jan 16 vs LA Jan 15 at 04:30Z) or the pricing reads.
    name: 'env-mutation-after-construction',
    env: { GEMINI_API_MAX_REQUESTS_PER_MINUTE: '10', GEMINI_API_TIMEZONE: 'UTC' },
    start: '2026-01-16T04:30:00Z',
    steps: [
      { do: 'record', args: ['gemini-api'] },
      { probe: 'snapshot', args: ['gemini-api'] },
      { setEnv: { GEMINI_API_TIMEZONE: 'America/Los_Angeles' } },
      { probe: 'snapshot', args: ['gemini-api'] }
    ]
  },
  {
    name: 'memory-repo-prune-retention',
    env: { OPENCODE_AI_MAX_REQUESTS_PER_DAY: '2' },
    start: '2026-01-15T10:00:00Z',
    repository: 'memory-repo',
    steps: [
      { do: 'record', args: ['opencode'] },
      { probe: 'snapshot', args: ['opencode'] },
      { advance: 401 * DAY },
      { do: 'prune' },
      { probe: 'snapshot', args: ['opencode'] }
    ]
  }
]

const ACTIONS = {
  record(budget, args) { return budget.record(...args) },
  recordUsage(budget, args) { return budget.recordUsage(...args) },
  reserve(budget, args) { return budget.reserve(...args) },
  settle(budget, args) { return budget.settle(...args) },
  release(budget, args) { return budget.release(...args) },
  cooldown(budget, args) { return budget.cooldown(...args) },
  clearCooldowns(budget, args) { return budget.clearCooldowns(...args) },
  observe429(budget, args) { return budget.observe429(...args) },
  syncPoolState(budget, args) { return budget.syncPoolState(...args) },
  prune(budget, args) { return budget.prune(...args) }
}

const PROBES = {
  snapshot(budget, args) { return budget.snapshot(...args) },
  check(budget, args) { return budget.check(...args) },
  headroom(budget, args) { return budget.headroom(...args) }
}

function resolveArg(value, stored) {
  if (typeof value !== 'string' || !value.startsWith('$')) return value
  const saved = stored.get(value.slice(1))
  return saved && typeof saved === 'object' && 'reservationId' in saved
    ? saved.reservationId
    : saved
}

async function runScenario(scenario) {
  const clock = clockAt(scenario.start)
  const stored = new Map()
  const probes = []
  let directory = null
  let repository
  if (scenario.repository === 'sqlite') {
    directory = await mkdtemp(join(tmpdir(), 'model-budget-parity-'))
    repository = createDatabase(join(directory, 'quota.sqlite'))
  } else if (scenario.repository === 'memory-repo') {
    repository = createMemoryRepository()
  }

  const build = () => createModelBudget({
    env: scenario.env ?? {},
    now: clock.now,
    repository,
    ...(scenario.profiles ? { profiles: scenario.profiles } : {})
  })

  let budget = build()
  try {
    for (const step of scenario.steps) {
      if ('advance' in step) {
        clock.advance(step.advance)
      } else if (step.setEnv) {
        Object.assign(scenario.env, step.setEnv)
      } else if (step.recreate) {
        budget = build()
      } else if (step.do) {
        const args = (step.args ?? []).map((value) => resolveArg(value, stored))
        const result = ACTIONS[step.do](budget, args)
        if (step.as) stored.set(step.as, result)
      } else if (step.probe) {
        const args = (step.args ?? []).map((value) => resolveArg(value, stored))
        probes.push({ step: step.probe, args: step.args, result: PROBES[step.probe](budget, args) })
      } else {
        throw new Error(`unknown step: ${JSON.stringify(step)}`)
      }
    }
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true })
  }
  return { scenario: scenario.name, start: scenario.start, probes }
}

for (const scenario of SCENARIOS) {
  test(`parity golden: ${scenario.name}`, async () => {
    const actual = canonical(await runScenario(scenario))
    const goldenPath = join(GOLDEN_DIR, `${scenario.name}.json`)
    if (UPDATE) {
      await mkdir(GOLDEN_DIR, { recursive: true })
      await writeFile(goldenPath, actual + '\n')
      return
    }
    const expected = (await readFile(goldenPath, 'utf8')).trimEnd()
    assert.equal(actual, expected, `golden drift for ${scenario.name}; regenerate only for an approved behavior change`)
  })
}

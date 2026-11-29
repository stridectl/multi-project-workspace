import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelBudget, resolveQuotaProfiles } from '../src/modelBudget.js'
import { createModelRegistry } from '../src/modelRegistry.js'
import { createModelScheduler } from '../src/modelScheduler.js'
import {
  buildSwarmRoster,
  groupModelsByProvider,
  modelProviderKey,
  planAgentDispatch,
  providerSnapshots,
  resolveAgentModel
} from '../src/providerQuota.js'

const MINUTE = 60000

function clockAt(iso) {
  let now = Date.parse(iso)
  return {
    now: () => now,
    advance(ms) { now += ms }
  }
}

function model(overrides) {
  return {
    id: 'model-a',
    label: 'Model A',
    provider: 'provider-a',
    backend: 'http',
    callable: true,
    autoSelect: true,
    remote: true,
    priority: 10,
    billingCategory: 'free',
    ...overrides
  }
}

test('provider grouping keeps generic slots in separate quota domains', () => {
  const models = [
    model({ id: 'local-0.5b', provider: 'local', backend: 'http' }),
    model({ id: 'local-1.5b', provider: 'local', backend: 'http' }),
    model({ id: 'slot-a', provider: 'serverless', backend: 'http' }),
    model({ id: 'slot-b', provider: 'serverless', backend: 'http' }),
    model({ id: 'opencode', provider: 'opencode', backend: 'opencode-cli', cli: { model: 'free/model' } })
  ]

  assert.equal(modelProviderKey(models[0]), 'local')
  assert.equal(modelProviderKey(models[2]), 'serverless:slot-a')
  assert.equal(modelProviderKey(models[4]), 'opencode')

  const groups = groupModelsByProvider(models)
  assert.equal(groups.length, 4)
  assert.equal(groups.find((group) => group.groupKey === 'local').models.length, 2)
  assert.equal(
    groups.filter((group) => group.provider === 'serverless').length,
    2
  )
})

test('provider snapshots prefer a model with quota headroom', () => {
  const clock = clockAt('2026-01-15T10:00:00Z')
  const budget = createModelBudget({
    profiles: {
      'model-a': [{ unit: 'requests', limit: 2, window: 'minute', reset: 'rolling' }],
      'model-b': [{ unit: 'requests', limit: 1, window: 'minute', reset: 'rolling' }]
    },
    now: clock.now
  })
  budget.record('model-a')
  budget.record('model-b')

  const models = [
    model({ id: 'model-a', label: 'Model A', priority: 10 }),
    model({ id: 'model-b', label: 'Model B', priority: 20 })
  ]
  const snapshots = providerSnapshots({ models, modelBudget: budget })
  assert.equal(snapshots.length, 1)
  const [provider] = snapshots
  assert.equal(provider.provider, 'provider-a')
  assert.equal(provider.ok, true)
  assert.equal(provider.preferredModel, 'model-a')
  assert.equal(provider.headroom, 0.5)
  assert.equal(provider.availableCount, 1)
  assert.equal(provider.models.find((entry) => entry.id === 'model-b').ok, false)

  // With both slots spent, the provider reports the earliest reset instead of
  // pretending a model is available.
  budget.record('model-a')
  const blocked = providerSnapshots({ models, modelBudget: budget })[0]
  assert.equal(blocked.ok, false)
  assert.equal(blocked.retryAfter, 60)
  assert.equal(blocked.headroom, 0)
})

test('dispatch plans serialize agents that share a provider', () => {
  const models = [
    model({ id: 'model-a', provider: 'provider-a' }),
    model({ id: 'model-b', provider: 'provider-b' })
  ]
  const agents = [
    { id: 'agt_1', name: 'parent', role: 'parent', model: 'model-a' },
    { id: 'agt_2', name: 'worker-a', role: 'worker', model: 'model-a' },
    { id: 'agt_3', name: 'worker-b', role: 'worker', model: 'model-b' }
  ]

  const plan = planAgentDispatch({
    models,
    agents,
    parallelLimit: 1,
    activeAssignments: [{ toAgentId: 'agt_2', state: 'delivered' }]
  })
  const providerA = plan.providers.find((provider) => provider.provider === 'provider-a')
  const providerB = plan.providers.find((provider) => provider.provider === 'provider-b')
  assert.equal(providerA.ok, false)
  assert.match(providerA.reason, /active assignment/)
  assert.equal(providerB.ok, true)
  assert.equal(plan.ok, false)

  const free = planAgentDispatch({ models, agents, parallelLimit: 1 })
  assert.equal(free.ok, true)
})

test('reservations gate concurrent dispatches and settle usage once', () => {
  const clock = clockAt('2026-01-15T10:00:00Z')
  const budget = createModelBudget({
    profiles: {
      api: [
        { policy: 'rpm', unit: 'requests', limit: 1, window: 'minute', reset: 'rolling' },
        { policy: 'tpm', unit: 'tokens', limit: 100, window: 'minute', reset: 'rolling' }
      ]
    },
    now: clock.now
  })

  const first = budget.reserve('api', { calls: 1, tokens: 60 })
  assert.equal(first.ok, true)
  assert.equal(budget.headroom('api').ratio, 0)
  assert.equal(budget.snapshot('api').remaining, 0)

  const second = budget.reserve('api', { calls: 1, tokens: 10 })
  assert.equal(second.ok, false)
  assert.equal(second.retryAfter, 60)

  // A settlement records both the call and the real token usage exactly once.
  const settled = budget.settle(first.reservationId, {
    usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 }
  })
  assert.equal(settled.settled, true)
  const snapshot = budget.snapshot('api')
  assert.equal(snapshot.limiters.find((limiter) => limiter.policy === 'rpm').used, 1)
  assert.equal(snapshot.limiters.find((limiter) => limiter.policy === 'tpm').used, 50)
  assert.equal(snapshot.remaining, 0)
  assert.equal(budget.settle(first.reservationId).settled, false)

  clock.advance(MINUTE)
  const next = budget.reserve('api', { calls: 1, tokens: 50 })
  assert.equal(next.ok, true)
})

test('released and expired reservations stop blocking a provider', () => {
  const clock = clockAt('2026-01-15T10:00:00Z')
  const budget = createModelBudget({
    profiles: {
      api: [{ unit: 'requests', limit: 1, window: 'minute', reset: 'rolling' }]
    },
    now: clock.now
  })

  const released = budget.reserve('api', { ttlMs: 1000 })
  assert.equal(budget.check('api').ok, false)
  assert.equal(budget.release(released.reservationId), true)
  assert.equal(budget.check('api').ok, true)

  const expired = budget.reserve('api', { ttlMs: 1000 })
  assert.equal(budget.check('api').ok, false)
  clock.advance(1001)
  assert.equal(budget.check('api').ok, true)
  assert.equal(budget.release(expired.reservationId), false)
})

test('automatic selection skips a provider with no quota headroom', async () => {
  const clock = clockAt('2026-01-15T10:00:00Z')
  const budget = createModelBudget({
    profiles: {
      'model-a': [{ unit: 'requests', limit: 1, window: 'day', reset: 'fixed' }]
    },
    now: clock.now
  })
  budget.record('model-a')

  const models = [
    model({ id: 'model-a', label: 'Model A', provider: 'provider-a', priority: 10 }),
    model({ id: 'model-b', label: 'Model B', provider: 'provider-b', priority: 5 })
  ]
  const scheduler = createModelScheduler({
    models,
    getResourceMetrics: async () => ({
      loadAverage: 0.1,
      availableMemoryMb: 4096,
      diskBusyPercent: 10
    }),
    getCpuLoadLimit: () => 1,
    minAvailableMemoryMb: 1024,
    maxDiskBusyPercent: 30,
    turnCooldownMs: 0,
    probeModel: async () => ({ ok: true }),
    getModelBudget: (entry) => budget.check(entry.id, entry.cli?.model)
  })

  const selected = await scheduler.select()
  assert.equal(selected.error, undefined)
  assert.equal(selected.model.id, 'model-b')
  selected.release({ inferenceStarted: false })
})

test('scoped billing overrides propagate and scheduler prefers free over subscription/payg', async () => {
  const models = createModelRegistry({
    env: {
      OPENCODE_AI_MODEL: 'opencode/qwen3.6-plus-free',
      AI_BILLING_CATEGORIES: JSON.stringify({
        opencode: 'free',
        'opencode@paid/pro-model': 'payg',
        'agy@claude': 'subscription'
      })
    }
  })

  const opencodeDefault = resolveAgentModel(models, 'opencode')
  assert.equal(opencodeDefault.billingCategory, 'free')

  const opencodePaid = resolveAgentModel(models, 'opencode@paid/pro-model')
  assert.equal(opencodePaid.billingCategory, 'payg')

  const agyClaude = resolveAgentModel(models, 'agy@claude')
  assert.equal(agyClaude.billingCategory, 'subscription')

  const candidates = [
    model({ id: 'paid-fast', provider: 'paid', billingCategory: 'payg', priority: 100 }),
    model({ id: 'sub-model', provider: 'sub', billingCategory: 'subscription', priority: 80 }),
    model({ id: 'free-model', provider: 'free', billingCategory: 'free', priority: 5 })
  ]
  const scheduler = createModelScheduler({
    models: candidates,
    getResourceMetrics: async () => ({
      loadAverage: 0.1,
      availableMemoryMb: 4096,
      diskBusyPercent: 5
    }),
    getCpuLoadLimit: () => 1,
    minAvailableMemoryMb: 1024,
    maxDiskBusyPercent: 30,
    turnCooldownMs: 0,
    probeModel: async () => ({ ok: true })
  })

  const selected = await scheduler.select()
  assert.equal(selected.error, undefined)
  assert.equal(selected.model.id, 'free-model')
  selected.release({ inferenceStarted: false })
})

test('local resource gate busy state marks local snapshots and dispatch plans blocked', () => {
  const models = [
    model({
      id: 'local-1.5b',
      provider: 'local',
      remote: false,
      limitKind: 'resource',
      billingCategory: 'free',
      priority: 20
    }),
    model({
      id: 'colab-3b',
      provider: 'colab',
      remote: true,
      limitKind: 'compute_utilization',
      billingCategory: 'free',
      priority: 8
    })
  ]

  const resourceStatus = {
    models: [
      {
        id: 'local-1.5b',
        state: 'busy',
        available: false,
        busyReasons: ['available memory 900 MB is below 1792 MB']
      },
      {
        id: 'colab-3b',
        state: 'ready',
        available: true
      }
    ]
  }

  const snapshots = providerSnapshots({ models, resourceStatus })
  const localProvider = snapshots.find((entry) => entry.provider === 'local')
  assert.equal(localProvider.ok, false)
  assert.equal(localProvider.headroom, 0)
  assert.equal(localProvider.models[0].resourceBlocked, true)

  const plan = planAgentDispatch({
    models,
    resourceStatus,
    agents: [
      { id: 'a1', role: 'worker', name: 'worker-1', model: 'local-1.5b' },
      { id: 'a2', role: 'worker', name: 'worker-2', model: 'colab-3b' }
    ]
  })
  assert.equal(plan.ok, false)
  assert.equal(plan.agents[0].ok, false)
  assert.equal(plan.agents[0].resourceBlocked, true)
  assert.equal(plan.agents[1].ok, true)
})

test('buildSwarmRoster prefers configured free live pools over batch or unprofiled remote optimism', () => {
  const models = [
    model({
      id: 'kaggle-3b',
      provider: 'kaggle',
      execution: 'batch',
      autoSelect: false,
      limitKind: 'compute_utilization',
      priority: 90
    }),
    model({
      id: 'unprofiled-remote',
      provider: 'other',
      execution: 'live',
      autoSelect: true,
      limitKind: 'provider_model',
      priority: 80
    }),
    model({
      id: 'colab-3b',
      provider: 'colab',
      execution: 'live',
      autoSelect: true,
      limitKind: 'compute_utilization',
      priority: 10
    })
  ]

  const budget = createModelBudget({
    profiles: {
      'colab-3b': [{ unit: 'requests', limit: 10, window: 'day', reset: 'fixed' }]
    }
  })

  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    includeReviewer: false
  })
  assert.equal(roster.workers.length, 1)
  assert.equal(roster.workers[0].model, 'colab-3b')
})

test('buildSwarmRoster separates AGY 2 weekly pools, prioritizes Tier 0 workers, and assigns Tier 1 reviewer', () => {
  const clock = clockAt('2026-01-12T08:00:00Z') // Monday UTC
  const budget = createModelBudget({
    env: {
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '40',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '40',
      AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '40',
      AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK: '40'
    },
    now: clock.now
  })

  const models = [
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      cli: { command: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }
    }),
    model({
      id: 'agy',
      provider: 'agy',
      backend: 'agy-cli',
      limitKind: 'provider_model',
      cli: { command: 'agy', model: 'gemini-3.8-flash-medium' }
    })
  ]

  const gemHigh = resolveAgentModel(models, 'agy@gemini-3.8-flash-high')
  const claude = resolveAgentModel(models, 'agy@claude-sonnet-5-5-medium')
  const gpt = resolveAgentModel(models, 'agy@gpt-oss-120b-medium')
  const argon = resolveAgentModel(models, 'agy@gemini-4-argon-medium')

  assert.equal(modelProviderKey(gemHigh), 'agy:gemini')
  assert.equal(modelProviderKey(claude), 'agy:claude-gpt')
  assert.equal(modelProviderKey(gpt), 'agy:claude-gpt')
  assert.equal(modelProviderKey(argon), 'agy:gemini') // argon shares the gemini pool
  assert.equal(modelProviderKey(resolveAgentModel(models, 'agy@google/gemini-3.8-flash-high')), 'agy:gemini')
  assert.equal(modelProviderKey(resolveAgentModel(models, 'agy@anthropic/claude-opus-4-1-high')), 'agy:claude-gpt')

  // Spend routine daily/flash headroom slightly ahead or equal: Tier 0 carries workers while
  // Tier 1 (claude-gpt / gemini-4-argon) serves as high-reasoning reviewer.
  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: true,
    opencodeModels: ['opencode/deepseek-v4.1-flash-free'],
    agyModels: [
      'gemini-3.8-flash-medium',
      'gemini-3.8-flash-high',
      'claude-sonnet-5-5-medium',
      'gpt-oss-120b-medium',
      'gemini-4-argon-medium'
    ]
  })

  assert.equal(roster.workers.length, 2)
  assert.deepEqual(
    roster.workers.map((worker) => worker.groupKey).sort(),
    ['agy:gemini', 'opencode:opencode/deepseek-v4.1-flash-free']
  )
  assert.equal(roster.reviewer.groupKey, 'agy:claude-gpt')

  // When workerCount=4, workers fan out across both AGY weekly pools plus OpenCode without colliding.
  const wideRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 4,
    includeReviewer: false,
    opencodeModels: ['opencode/deepseek-v4.1-flash-free'],
    agyModels: [
      'gemini-3.8-flash-medium',
      'gemini-3.8-flash-high',
      'claude-sonnet-5-5-medium',
      'gpt-oss-120b-medium',
      'gemini-4-argon-medium'
    ]
  })
  assert.deepEqual(
    wideRoster.workers.map((worker) => worker.groupKey).sort(),
    ['agy:claude-gpt', 'agy:gemini', 'agy:gemini', 'opencode:opencode/deepseek-v4.1-flash-free'] // argon is a 2nd model in the gemini pool
  )

  // Ahead-of-pace weekly pool steps back behind on-pace Tier 1 weekly pool.
  budget.record('agy', 20, 'gemini-3.8-flash-medium') // 50% on Monday morning -> aheadOfPace
  const pacedRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: false,
    opencodeModels: ['opencode/deepseek-v4.1-flash-free'],
    agyModels: [
      'gemini-3.8-flash-medium',
      'claude-sonnet-5-5-medium',
      'gemini-4-argon-medium'
    ]
  })
  assert.ok(!pacedRoster.workers.some((worker) => worker.groupKey === 'agy:gemini'))
  assert.ok(
    pacedRoster.workers.some((worker) => worker.groupKey === 'opencode:opencode/deepseek-v4.1-flash-free')
  )
})

test('buildSwarmRoster keeps on-pace Tier 0 AGY workers ahead of fresher Tier 1 pools', () => {
  const clock = clockAt('2026-01-16T20:00:00Z') // Friday UTC, late in the quota week
  const budget = createModelBudget({
    env: {
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '40',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '40',
      AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '40',
      AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK: '40'
    },
    now: clock.now
  })
  const models = [
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      cli: { command: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }
    }),
    model({
      id: 'agy',
      provider: 'agy',
      backend: 'agy-cli',
      limitKind: 'provider_model',
      cli: { command: 'agy', model: 'gemini-3.8-flash-medium' }
    })
  ]

  // Tier 0 gemini has less raw headroom than the untouched Tier 1 pools but is
  // still on pace for the week, so workers should spend it before them.
  budget.record('agy', 30, 'gemini-3.8-flash-medium')
  const gemini = budget.snapshot('agy', 'gemini-3.8-flash-medium')
  assert.equal(gemini.pacing.aheadOfPace, false)
  assert.ok(gemini.pacedHeadroom < 1)

  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: false,
    opencodeModels: ['opencode/deepseek-v4.1-flash-free'],
    agyModels: [
      'gemini-3.8-flash-medium',
      'claude-sonnet-5-5-medium',
      'gemini-4-argon-medium'
    ]
  })
  assert.ok(roster.workers.some((worker) => worker.groupKey === 'agy:gemini'))
  assert.ok(
    roster.workers.some((worker) => worker.groupKey === 'opencode:opencode/deepseek-v4.1-flash-free')
  )
  assert.ok(!roster.workers.some((worker) => worker.groupKey === 'agy:claude-gpt'))
  assert.ok(!roster.workers.some((worker) => worker.groupKey === 'agy:gemini-4-argon'))
})

test('buildSwarmRoster prefers harvestable 5h session pools after syncPoolState (argon shares gemini)', () => {
  const clock = clockAt('2026-11-14T06:35:00Z')
  const budget = createModelBudget({
    env: {
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '100',
      AGY_AI_SESSION_HOURS: '5',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '45',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '200',
      AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H: '40',
      AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '200',
      AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK: '100'
    },
    now: clock.now
  })
  budget.syncPoolState('agy', {
    scope: 'gemini-3.8-flash-medium',
    weeklyRemainingPercent: 91.81,
    weeklyResetSeconds: (163 * 3600) + (15 * 60),
    sessionRemainingPercent: 71.33,
    sessionResetSeconds: 15 * 60
  })
  budget.syncPoolState('agy', {
    scope: 'claude-sonnet-5-5-medium',
    weeklyRemainingPercent: 99.95,
    weeklyResetSeconds: (138 * 3600) + (36 * 60),
    sessionRemainingPercent: 100
  })

  const models = [
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      cli: { command: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }
    }),
    model({
      id: 'agy',
      provider: 'agy',
      backend: 'agy-cli',
      limitKind: 'provider_model',
      cli: { command: 'agy', model: 'gemini-3.8-flash-medium' }
    })
  ]

  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: true,
    opencodeModels: ['opencode/deepseek-v4.1-flash-free'],
    agyModels: [
      'gemini-3.8-flash-medium',
      'claude-sonnet-5-5-medium',
      'gemini-4-argon-medium'
    ]
  })

  assert.ok(roster.workers.some((worker) => worker.groupKey === 'agy:gemini'))
  assert.ok(!roster.workers.some((worker) => worker.groupKey === 'agy:gemini-4-argon'))
  assert.equal(roster.reviewer?.groupKey, 'agy:claude-gpt')
})

test('console-google API key models share one GCP project domain while running concurrently with agy OAuth', () => {
  const clock = clockAt('2026-11-14T07:00:00Z')
  const budget = createModelBudget({
    env: {
      OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY: '50',
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '100',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '200'
    },
    now: clock.now
  })

  const models = [
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      cli: { command: 'opencode', model: 'console-google/gemini-3.8-flash' }
    }),
    model({
      id: 'agy',
      provider: 'agy',
      backend: 'agy-cli',
      limitKind: 'provider_model',
      cli: { command: 'agy', model: 'gemini-3.8-flash-medium' }
    })
  ]

  const g38 = resolveAgentModel(models, 'opencode@console-google/gemini-3.8-flash')
  const g35Lite = resolveAgentModel(models, 'opencode@console-google/gemini-3.5-flash-lite')
  const gemma4 = resolveAgentModel(models, 'opencode@console-google/gemma-4-31b-it')
  const agyGem = resolveAgentModel(models, 'agy@gemini-3.8-flash-medium')
  const deepseek = resolveAgentModel(models, 'opencode@opencode/deepseek-v4.1-flash-free')

  assert.equal(modelProviderKey(g38), 'opencode:console-google')
  assert.equal(modelProviderKey(g35Lite), 'opencode:console-google')
  assert.equal(modelProviderKey(gemma4), 'opencode:console-google')
  assert.equal(modelProviderKey(agyGem), 'agy:gemini')
  assert.equal(modelProviderKey(deepseek), 'opencode:opencode/deepseek-v4.1-flash-free')

  // Only one worker is scheduled onto opencode:console-google even with multiple console-google models
  // listed, while agy:gemini runs in parallel because OAuth and API key quotas are independent.
  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: false,
    opencodeModels: [
      'console-google/gemini-3.8-flash',
      'console-google/gemini-3.5-flash-lite',
      'console-google/gemma-4-31b-it'
    ],
    agyModels: ['gemini-3.8-flash-medium']
  })

  const groupKeys = roster.workers.map((worker) => worker.groupKey).sort()
  assert.deepEqual(groupKeys, ['agy:gemini', 'opencode:console-google'])

  // A 429 on gemini-3.8-flash automatically fails over the opencode:console-google slot to
  // console-google/gemini-3.5-flash-lite while keeping agy:gemini concurrent.
  budget.observe429('opencode', { scope: 'console-google/gemini-3.8-flash', retryAfter: 300 })
  const failoverRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: false,
    opencodeModels: [
      'console-google/gemini-3.8-flash',
      'console-google/gemini-3.5-flash-lite',
      'console-google/gemma-4-31b-it'
    ],
    agyModels: ['gemini-3.8-flash-medium']
  })

  const googleWorker = failoverRoster.workers.find((worker) => worker.groupKey === 'opencode:console-google')
  assert.equal(googleWorker?.model, 'opencode@console-google/gemini-3.5-flash-lite')
})

test('gemini-api shares one gemini-api:gcp-project domain alongside agy & opencode, blocks gemini-4-argon, and fails over per model', () => {
  const budget = createModelBudget({
    env: {
      GEMINI_API_MAX_REQUESTS_PER_DAY: '50',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '50',
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '50'
    }
  })

  const models = [
    model({
      id: 'gemini-api',
      provider: 'gemini-api',
      backend: 'gemini-api-cli',
      limitKind: 'provider_model',
      billingCategory: 'free',
      cli: { command: 'gemini-api', model: 'gemini-3.8-flash' }
    }),
    model({
      id: 'agy',
      provider: 'agy',
      backend: 'agy-cli',
      limitKind: 'provider_model',
      billingCategory: 'free',
      cli: { command: 'agy', model: 'gemini-3.8-flash-medium' }
    }),
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      billingCategory: 'free',
      cli: { command: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }
    })
  ]

  const ga38 = resolveAgentModel(models, 'gemini-api@gemini-3.8-flash')
  const gaGemma = resolveAgentModel(models, 'gemini-api@gemma-4-31b-it')
  assert.equal(modelProviderKey(ga38), 'gemini-api:gcp-project')
  assert.equal(modelProviderKey(gaGemma), 'gemini-api:gcp-project')

  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 3,
    includeReviewer: false,
    geminiApiModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-argon-medium', 'gemma-4-31b-it'],
    agyModels: ['gemini-3.8-flash-medium'],
    opencodeModels: ['opencode/deepseek-v4.1-flash-free']
  })

  const groupKeys = roster.workers.map((worker) => worker.groupKey).sort()
  assert.deepEqual(groupKeys, ['agy:gemini', 'gemini-api:gcp-project', 'opencode:opencode/deepseek-v4.1-flash-free'])
  assert.ok(!roster.workers.some((worker) => String(worker.model).includes('argon')))

  budget.observe429('gemini-api', { scope: 'gemini-3.8-flash', retryAfter: 300 })
  const failoverRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 3,
    includeReviewer: false,
    geminiApiModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemma-4-31b-it'],
    agyModels: ['gemini-3.8-flash-medium'],
    opencodeModels: ['opencode/deepseek-v4.1-flash-free']
  })

  const geminiApiWorker = failoverRoster.workers.find((worker) => worker.groupKey === 'gemini-api:gcp-project')
  assert.equal(geminiApiWorker?.model, 'gemini-api@gemini-3.5-flash-lite')
})

test('gemini-api-paid is excluded from routine swarms and unlocks only via explicit opt-in or allowPaidEscalation', () => {
  const budget = createModelBudget({
    env: {
      GEMINI_API_MAX_REQUESTS_PER_DAY: '50',
      OPENCODE_AI_MAX_REQUESTS_PER_DAY: '50',
      GEMINI_API_PAID_PREPAY_BALANCE_USD: '5',
      GEMINI_API_PAID_MAX_REQUESTS_PER_DAY: '100'
    }
  })

  const models = [
    model({
      id: 'gemini-api',
      provider: 'gemini-api',
      backend: 'gemini-api-cli',
      limitKind: 'provider_model',
      billingCategory: 'free',
      cli: { command: 'gemini-api', model: 'gemini-3.8-flash' }
    }),
    model({
      id: 'gemini-api-paid',
      provider: 'gemini-api-paid',
      backend: 'gemini-api-cli',
      limitKind: 'provider_model',
      billingCategory: 'payg',
      escalationOnly: true,
      allowProModels: true,
      cli: { command: 'gemini-api', userProject: 'prepay-gcp', model: 'gemini-4-argon', allowProModels: true }
    }),
    model({
      id: 'opencode',
      provider: 'opencode',
      backend: 'opencode-cli',
      limitKind: 'provider_model',
      billingCategory: 'free',
      cli: { command: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }
    })
  ]

  const paidModel = resolveAgentModel(models, 'gemini-api-paid@gemini-4-argon')
  assert.equal(modelProviderKey(paidModel), 'gemini-api-paid:gcp-project')

  const routineRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: true
  })
  assert.ok(!routineRoster.workers.some((w) => w.provider === 'gemini-api-paid'))
  assert.notEqual(routineRoster.reviewer?.provider, 'gemini-api-paid')

  const explicitRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 2,
    includeReviewer: false,
    geminiApiPaidModels: ['gemini-4-argon']
  })
  const paidWorker = explicitRoster.workers.find((w) => w.provider === 'gemini-api-paid')
  assert.ok(paidWorker)
  assert.equal(paidWorker.model, 'gemini-api-paid@gemini-4-argon')
  assert.equal(paidWorker.groupKey, 'gemini-api-paid:gcp-project')

  // Exhaust free lanes, verify routine swarm stays on free lanes (fail-closed) when allowPaidEscalation is false,
  // and escalates to gemini-api-paid only when allowPaidEscalation: true.
  for (let i = 0; i < 50; i += 1) {
    budget.record('gemini-api', 1, 'gemini-3.8-flash')
    budget.record('opencode', 1, 'opencode/deepseek-v4.1-flash-free')
  }
  const failClosedRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    includeReviewer: false,
    allowPaidEscalation: false
  })
  assert.notEqual(failClosedRoster.workers[0]?.provider, 'gemini-api-paid')

  const escalatedRoster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    includeReviewer: false,
    allowPaidEscalation: true
  })
  assert.equal(escalatedRoster.workers[0]?.provider, 'gemini-api-paid')
  assert.equal(escalatedRoster.workers[0]?.scope, 'gemini-4-argon')
})

test('prompt-size TPM guard rejects 8000-TPM Groq models for large prompts while allowing 30000-TPM alternatives', async () => {
  const {
    estimatePromptTokensForMessages,
    fitsPromptTpmLimit,
    knownModelTpmLimit
  } = await import('../src/providerQuota.js')

  const largePromptTokens = estimatePromptTokensForMessages([
    { role: 'system', content: 's'.repeat(3500) },
    { role: 'user', content: 'u'.repeat(31500) }
  ])
  assert.equal(largePromptTokens, 10000)

  const groqOss120b = {
    id: 'opencode',
    provider: 'opencode',
    backend: 'opencode-cli',
    cli: { model: 'console-groq/openai/gpt-oss-120b' }
  }
  const highTpmOpencode = {
    id: 'opencode',
    provider: 'opencode',
    backend: 'opencode-cli',
    limits: [{ unit: 'tokens', window: 'minute', limit: 30000 }],
    cli: { model: 'console-nvidia/meta/llama-3.1-70b-instruct' }
  }

  assert.equal(knownModelTpmLimit(groqOss120b), 8000)
  assert.equal(knownModelTpmLimit(highTpmOpencode), 30000)
  assert.equal(knownModelTpmLimit({ cli: { model: 'console-groq/qwen/qwen3.8-27b' } }), 8000)
  assert.equal(knownModelTpmLimit({ cli: { model: 'console-groq/openai/gpt-oss-safeguard-20b' } }), 2000)
  assert.equal(knownModelTpmLimit({ cli: { model: 'console-groq/meta-llama/llama-3.1-8b-instant' } }), 6000)
  assert.equal(fitsPromptTpmLimit(groqOss120b, largePromptTokens), false)
  // Even a tiny 100-token prompt + 8500 opencode CLI overhead = 8600 * 1.15 = 9890 > 8000
  assert.equal(fitsPromptTpmLimit(groqOss120b, 100), false)
  assert.equal(fitsPromptTpmLimit(highTpmOpencode, largePromptTokens), true)
})

test('capability-aware worker routing prefers supportsLocalTools backends for repo/CLI slices', async () => {
  const {
    modelSupportsLocalTools,
    sliceRequiresLocalTools
  } = await import('../src/providerQuota.js')

  assert.equal(sliceRequiresLocalTools('Verify CLI help outputs for ./workspace ai quota'), true)
  assert.equal(sliceRequiresLocalTools('Audit docs/ai-backends-and-quotas.md'), true)
  assert.equal(sliceRequiresLocalTools('Summarize key takeaways from the provided notes'), false)

  const models = createModelRegistry({ env: {} })
  const agy = models.find((m) => m.id === 'agy')
  const opencode = models.find((m) => m.id === 'opencode')
  const geminiApi = models.find((m) => m.id === 'gemini-api')
  assert.equal(modelSupportsLocalTools(agy), true)
  assert.equal(modelSupportsLocalTools(opencode), true)
  assert.equal(modelSupportsLocalTools(geminiApi), false)

  const budget = createModelBudget({
    profiles: resolveQuotaProfiles({ env: {} })
  })
  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    includeReviewer: false,
    agyModels: ['gemini-3.8-flash-medium'],
    geminiApiModels: ['gemini-3.8-flash'],
    requiresLocalTools: true
  })
  assert.equal(modelSupportsLocalTools(roster.workers[0]), true)
  assert.equal(roster.workers[0]?.provider, 'agy')
})

test('buildSwarmRoster pins explicit reviewerModel and rejects unknown reviewerModel', () => {
  const models = createModelRegistry({ env: {} })
  const budget = createModelBudget({
    profiles: resolveQuotaProfiles({ env: {} })
  })
  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    agyModels: ['gemini-3.8-flash-medium', 'claude-sonnet-5-5-medium'],
    reviewerModel: 'agy@claude-sonnet-5-5-medium'
  })
  assert.equal(roster.reviewer?.model, 'agy@claude-sonnet-5-5-medium')

  assert.throws(
    () => buildSwarmRoster({
      models,
      modelBudget: budget,
      workerCount: 1,
      reviewerModel: 'nonexistent-model-xyz'
    }),
    /Unknown reviewer model/
  )
})

test('buildSwarmRoster prefers non-local reviewer over local-* when reviewerModel is omitted', () => {
  const models = createModelRegistry({ env: {} })
  const budget = createModelBudget({
    profiles: resolveQuotaProfiles({ env: {} })
  })
  const roster = buildSwarmRoster({
    models,
    modelBudget: budget,
    workerCount: 1,
    agyModels: ['gemini-3.8-flash-medium'],
    geminiApiModels: ['gemini-3.8-flash']
  })
  assert.notEqual(roster.reviewer?.provider, 'local')
})

test('workspace-cli.mjs derives local model ports from LOCAL_MODEL_DEFINITIONS without hardcoding', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const cliSource = readFileSync(resolve(import.meta.dirname, '../../../scripts/workspace-cli.mjs'), 'utf8')
  assert.match(cliSource, /LOCAL_MODEL_DEFINITIONS/)
  assert.doesNotMatch(cliSource, /LOCAL_AI_0_5B_PORT\s*\|\|\s*8080/)
  assert.doesNotMatch(cliSource, /LOCAL_AI_1_5B_PORT\s*\|\|\s*8081/)
})


test('strict swarm allowlist covers parent, reviewer, and every worker; rejects unknown and contradictory constraints', () => {
  const models = createModelRegistry({ env: {} })
  const budget = createModelBudget({ profiles: resolveQuotaProfiles({ env: {} }) })
  const roster = buildSwarmRoster({
    models, modelBudget: budget, workerCount: 3,
    modelAllowlist: ['local-1.5b'], reviewerModel: 'local-1.5b',
    opencodeModels: ['opencode/minimax-m2.5-free'],
    agyModels: ['claude-sonnet-5-5-medium'],
    geminiApiModels: ['gemini-2.5-flash']
  })
  assert.deepEqual(roster.agents.map((agent) => agent.model), [
    'local-1.5b', 'local-1.5b', 'local-1.5b', 'local-1.5b', 'local-1.5b'
  ])
  assert.equal(roster.authorization.constrained, true)
  assert.throws(() => buildSwarmRoster({ models, modelBudget: budget, modelAllowlist: ['missing-model'] }), /Unknown or non-callable/)
  assert.throws(() => buildSwarmRoster({ models, modelBudget: budget, modelAllowlist: ['local-1.5b'], reviewerModel: 'gemini-api@gemini-2.5-flash' }), /outside the active swarm model allowlist/)
  assert.throws(() => buildSwarmRoster({ models, modelBudget: budget, modelAllowlist: ['gemini-api@gemini-2.5-flash'], localOnly: true }), /not an approved local provider/)
})

test('--local-only constrains every roster role to registered local models', () => {
  const models = createModelRegistry({ env: {} })
  const budget = createModelBudget({ profiles: resolveQuotaProfiles({ env: {} }) })
  const roster = buildSwarmRoster({ models, modelBudget: budget, workerCount: 3, localOnly: true })
  assert.ok(roster.agents.length >= 4)
  assert.ok(roster.agents.every((agent) => agent.provider === 'local'))
  assert.equal(roster.authorization.localOnly, true)
})

/**
 * AGENTBUS-BROKER-PORT-001 Tier 0 - golden parity harness for createAgentBus.
 *
 * The broker (src/agentBus.js) is a factory closure over a database port. This
 * harness pins its externally observable behavior - every broker return value
 * plus the ordered trace of store writes and the final persisted state - using
 * a scripted in-memory AgentBusStoreV1 fake, fixed ids and a fixed clock.
 *
 * Tier 1+ of the port extraction must keep these goldens byte-identical unless
 * a behavior change is explicitly approved.
 *
 * Goldens live in test/fixtures/agentBus/<scenario>.json and are committed.
 * Regenerate a golden only when a behavior change is approved:
 *
 *   UPDATE_AGENTBUS_GOLDENS=1 node --test test/agentBusParity.test.js
 *
 * No production code changes in this tier.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createAgentBus } from '../src/agentBus.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const GOLDEN_DIR = join(HERE, 'fixtures', 'agentBus')
const UPDATE = process.env.UPDATE_AGENTBUS_GOLDENS === '1'
const START = Date.parse('2026-01-01T00:00:00.000Z')

const TEST_MODEL = {
  id: 'test-model',
  label: 'Test Model',
  provider: 'provider-a',
  backend: 'http',
  callable: true,
  autoSelect: true,
  billingCategory: 'free'
}

const AGENTS = [
  { role: 'parent', name: 'parent', model: 'test-model' },
  { role: 'reviewer', name: 'reviewer', model: 'test-model' },
  { role: 'worker', name: 'worker-a', model: 'test-model' },
  { role: 'worker', name: 'worker-b', model: 'test-model' }
]

function createClock(start = START) {
  let now = start
  return {
    now: () => now,
    value: () => now,
    advance(ms) { now += ms },
    set(iso) { now = Date.parse(iso) }
  }
}

function summarizeUsage(entries) {
  const totals = {
    entries: entries.length,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    durationMs: 0
  }
  const groups = new Map()
  for (const entry of entries) {
    for (const key of ['calls', 'promptTokens', 'completionTokens', 'totalTokens', 'durationMs']) {
      totals[key] += entry[key]
    }
    const groupKey = `${entry.model}|${entry.provider}`
    const group = groups.get(groupKey) ?? {
      model: entry.model,
      provider: entry.provider,
      calls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      durationMs: 0
    }
    for (const key of ['calls', 'promptTokens', 'completionTokens', 'totalTokens', 'durationMs']) {
      group[key] += entry[key]
    }
    groups.set(groupKey, group)
  }
  totals.byModel = [...groups.values()].sort(
    (a, b) => b.totalTokens - a.totalTokens || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)
  )
  return totals
}

/**
 * Scripted in-memory stand-in for the SQLite AgentBusStoreV1. Every method
 * mirrors the semantics of src/db/agentRuns.js (including the claim
 * transaction: TTL expiry wins over lease requeue) and every mutation is
 * recorded in order so the golden pins the persisted-write trace too.
 */
function createFakeStore({ tasks = {} } = {}) {
  const runs = new Map()
  const agents = new Map()
  const messages = new Map()
  const events = []
  const usage = new Map()
  const writes = []
  let nextEventId = 0

  const clone = (value) => value === undefined ? undefined : structuredClone(value)
  const defined = (value) => {
    if (Array.isArray(value)) return value.map(defined)
    if (value && typeof value === 'object') {
      const result = {}
      for (const [key, item] of Object.entries(value)) {
        if (item !== undefined) result[key] = defined(item)
      }
      return result
    }
    return value
  }
  const record = (op, args) => { writes.push({ op, args: clone(defined(args)) }) }

  const runView = (run) => {
    if (!run) return null
    return clone({
      id: run.id,
      ...(run.taskId !== null ? { taskId: run.taskId } : {}),
      state: run.state,
      ...(run.primaryAgentId !== null ? { primaryAgentId: run.primaryAgentId } : {}),
      ...(run.reviewerAgentId !== null ? { reviewerAgentId: run.reviewerAgentId } : {}),
      modelPlan: run.modelPlan,
      budget: run.budget,
      plan: run.plan,
      checkpoint: run.checkpoint,
      ...(run.result !== null ? { result: run.result } : {}),
      ...(run.error !== null ? { error: run.error } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.startedAt !== null ? { startedAt: run.startedAt } : {}),
      ...(run.finishedAt !== null ? { finishedAt: run.finishedAt } : {})
    })
  }

  const agentView = (agent, { includeTokenHash = false } = {}) => {
    if (!agent) return null
    return clone({
      id: agent.id,
      runId: agent.runId,
      role: agent.role,
      name: agent.name,
      model: agent.model,
      backend: agent.backend,
      state: agent.state,
      ...(agent.leaseUntil !== null ? { leaseUntil: agent.leaseUntil } : {}),
      ...(agent.heartbeatAt !== null ? { heartbeatAt: agent.heartbeatAt } : {}),
      promptCacheKey: agent.promptCacheKey,
      createdAt: agent.createdAt,
      ...(agent.finishedAt !== null ? { finishedAt: agent.finishedAt } : {}),
      ...(includeTokenHash ? { tokenHash: agent.tokenHash } : {})
    })
  }

  const messageView = (message) => {
    if (!message) return null
    return clone({
      id: message.id,
      runId: message.runId,
      fromAgentId: message.fromAgentId,
      toAgentId: message.toAgentId,
      kind: message.kind,
      correlationId: message.correlationId,
      seq: message.seq,
      state: message.state,
      payload: message.payload,
      artifactRefs: message.artifactRefs,
      idempotencyKey: message.idempotencyKey,
      attempts: message.attempts,
      maxAttempts: message.maxAttempts,
      ...(message.result !== null ? { result: message.result } : {}),
      ...(message.error !== null ? { error: message.error } : {}),
      ...(message.leaseOwner !== null ? { leaseOwner: message.leaseOwner } : {}),
      ...(message.leaseUntil !== null ? { leaseUntil: message.leaseUntil } : {}),
      createdAt: message.createdAt,
      ...(message.deliveredAt !== null ? { deliveredAt: message.deliveredAt } : {}),
      ...(message.ackedAt !== null ? { ackedAt: message.ackedAt } : {}),
      ...(message.expiresAt !== null ? { expiresAt: message.expiresAt } : {})
    })
  }

  const messagesOfRun = (runId) =>
    [...messages.values()].filter((message) => message.runId === runId)

  return {
    // Test-only helpers.
    writes: () => clone(writes),
    dump() {
      return clone({
        runs: [...runs.values()].map(runView),
        agents: [...agents.values()].map((agent) => agentView(agent)),
        messages: [...messages.values()].sort((a, b) => a.seq - b.seq).map(messageView),
        events,
        usage: Object.fromEntries(
          [...runs.keys()].map((runId) => [runId, summarizeUsage(usage.get(runId) ?? [])])
        )
      })
    },

    // AgentBusStoreV1 surface, mirroring src/db/agentRuns.js.
    getTask(id) {
      return tasks[id] ?? null
    },
    createAgentRun({
      id,
      taskId = null,
      state = 'draft',
      primaryAgentId = null,
      reviewerAgentId = null,
      modelPlan = {},
      budget = {},
      plan = {},
      checkpoint = {},
      createdAt,
      updatedAt
    }) {
      record('createAgentRun', {
        id, taskId, state, primaryAgentId, reviewerAgentId, modelPlan, budget, plan, checkpoint, createdAt, updatedAt
      })
      runs.set(id, {
        id,
        taskId,
        state,
        primaryAgentId,
        reviewerAgentId,
        modelPlan: clone(modelPlan),
        budget: clone(budget),
        plan: clone(plan),
        checkpoint: clone(checkpoint),
        result: null,
        error: null,
        createdAt,
        updatedAt,
        startedAt: null,
        finishedAt: null
      })
      return runView(runs.get(id))
    },
    getAgentRun(id) {
      return runView(runs.get(id))
    },
    listAgentRuns({ taskId, state, limit = 50 } = {}) {
      return [...runs.values()]
        .filter((run) => taskId === undefined || run.taskId === taskId)
        .filter((run) => state === undefined || run.state === state)
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, limit)
        .map(runView)
    },
    setAgentRunState(id, { state, startedAt, finishedAt, error, result, updatedAt }) {
      record('setAgentRunState', { id, state, startedAt, finishedAt, error, result, updatedAt })
      const run = runs.get(id)
      run.state = state
      run.updatedAt = updatedAt
      if (startedAt !== undefined) run.startedAt = startedAt
      if (finishedAt !== undefined) run.finishedAt = finishedAt
      if (error !== undefined) run.error = error
      if (result !== undefined) run.result = clone(result)
      return runView(run)
    },
    setAgentRunCheckpoint(id, checkpoint, updatedAt) {
      record('setAgentRunCheckpoint', { id, checkpoint, updatedAt })
      const run = runs.get(id)
      run.checkpoint = clone(checkpoint)
      run.updatedAt = updatedAt
      return runView(run)
    },
    addAgentRunUsage(entry) {
      record('addAgentRunUsage', entry)
      const entries = usage.get(entry.runId) ?? []
      entries.push(clone(entry))
      usage.set(entry.runId, entries)
      return summarizeUsage(entries)
    },
    getAgentRunUsage(runId) {
      return summarizeUsage(usage.get(runId) ?? [])
    },
    listActiveAgentAssignments(runId) {
      return messagesOfRun(runId)
        .filter((message) => message.kind === 'assign')
        .filter((message) => ['queued', 'leased', 'delivered', 'acked'].includes(message.state))
        .map((message) => ({ id: message.id, toAgentId: message.toAgentId, state: message.state }))
    },
    createAgent({ id, runId, role, name, model, backend = '', state = 'idle', tokenHash, promptCacheKey = '', createdAt }) {
      record('createAgent', { id, runId, role, name, model, backend, state, tokenHash, promptCacheKey, createdAt })
      agents.set(id, {
        id, runId, role, name, model, backend, state, tokenHash, promptCacheKey, createdAt,
        leaseUntil: null, heartbeatAt: null, finishedAt: null
      })
      return agentView(agents.get(id))
    },
    getAgent(id) {
      return agentView(agents.get(id))
    },
    getAgentByRunAndName(runId, name) {
      const agent = [...agents.values()].find((entry) => entry.runId === runId && entry.name === name)
      return agentView(agent)
    },
    getAgentByTokenHash(tokenHash) {
      const agent = [...agents.values()].find((entry) => entry.tokenHash === tokenHash)
      return agentView(agent, { includeTokenHash: true })
    },
    listAgents(runId) {
      const rank = { parent: 0, reviewer: 1, worker: 2 }
      return [...agents.values()]
        .filter((agent) => agent.runId === runId)
        .sort((a, b) => rank[a.role] - rank[b.role] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((agent) => agentView(agent))
    },
    updateAgent(id, patch = {}) {
      record('updateAgent', { id, ...patch })
      const agent = agents.get(id)
      for (const key of ['state', 'model', 'backend', 'leaseUntil', 'heartbeatAt', 'finishedAt', 'promptCacheKey']) {
        if (patch[key] !== undefined) agent[key] = patch[key]
      }
      return agentView(agent)
    },
    createAgentMessage({
      id,
      runId,
      fromAgentId,
      toAgentId,
      kind,
      correlationId = '',
      seq,
      payload = {},
      artifactRefs = [],
      idempotencyKey,
      maxAttempts = 3,
      createdAt,
      expiresAt = null
    }) {
      record('createAgentMessage', {
        id, runId, fromAgentId, toAgentId, kind, correlationId, seq, payload, artifactRefs,
        idempotencyKey, maxAttempts, createdAt, expiresAt
      })
      messages.set(id, {
        id, runId, fromAgentId, toAgentId, kind, correlationId, seq, state: 'queued',
        payload: clone(payload), artifactRefs: clone(artifactRefs), idempotencyKey,
        attempts: 0, maxAttempts, result: null, error: null, leaseOwner: null,
        leaseUntil: null, createdAt, deliveredAt: null, ackedAt: null, expiresAt
      })
      return messageView(messages.get(id))
    },
    getAgentMessage(id) {
      return messageView(messages.get(id))
    },
    findAgentMessageByIdempotency(runId, idempotencyKey) {
      const message = [...messages.values()].find(
        (entry) => entry.runId === runId && entry.idempotencyKey === idempotencyKey
      )
      return messageView(message)
    },
    nextAgentMessageSeq(runId) {
      return Math.max(0, ...messagesOfRun(runId).map((message) => message.seq)) + 1
    },
    listAgentMessages(runId, { limit = 100, afterSeq = 0 } = {}) {
      return messagesOfRun(runId)
        .filter((message) => message.seq > afterSeq)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit)
        .sort((a, b) => a.seq - b.seq)
        .map(messageView)
    },
    claimAgentMessages(runId, agentId, { limit = 10, nowMs, leaseMs = 30000 } = {}) {
      record('claimAgentMessages', { runId, agentId, limit, nowMs, leaseMs })
      const runMessages = messagesOfRun(runId)
      let expired = 0
      for (const message of runMessages) {
        if (!['queued', 'leased', 'delivered'].includes(message.state)) continue
        if (message.expiresAt !== null && message.expiresAt <= nowMs) {
          message.state = 'expired'
          message.error = message.error ?? 'Message expired.'
          message.leaseOwner = null
          message.leaseUntil = null
          expired += 1
        }
      }
      let requeued = 0
      for (const message of runMessages) {
        if (!['leased', 'delivered'].includes(message.state)) continue
        if (message.leaseUntil !== null && message.leaseUntil <= nowMs) {
          message.state = 'queued'
          message.leaseOwner = null
          message.leaseUntil = null
          requeued += 1
        }
      }
      const claimed = runMessages
        .filter((message) => message.toAgentId === agentId)
        .filter((message) => message.state === 'queued')
        .filter((message) => message.expiresAt === null || message.expiresAt > nowMs)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
      for (const message of claimed) {
        message.state = 'delivered'
        message.deliveredAt = message.deliveredAt ?? nowMs
        message.leaseOwner = agentId
        message.leaseUntil = nowMs + leaseMs
      }
      return { messages: claimed.map(messageView), expired, requeued }
    },
    ackAgentMessage(id, ackedAt) {
      record('ackAgentMessage', { id, ackedAt })
      const message = messages.get(id)
      message.state = 'acked'
      message.ackedAt = ackedAt
      message.leaseOwner = null
      message.leaseUntil = null
      return messageView(message)
    },
    completeAgentMessage(id, result) {
      record('completeAgentMessage', { id, result })
      const message = messages.get(id)
      message.state = 'completed'
      message.result = result === undefined ? null : clone(result)
      message.error = null
      message.leaseOwner = null
      message.leaseUntil = null
      return messageView(message)
    },
    failAgentMessage(id, { state, error, attempts }) {
      record('failAgentMessage', { id, state, error, attempts })
      const message = messages.get(id)
      message.state = state
      message.error = error
      message.attempts = attempts
      message.leaseOwner = null
      message.leaseUntil = null
      return messageView(message)
    },
    expireAgentRunMessages(runId) {
      record('expireAgentRunMessages', { runId })
      let changes = 0
      for (const message of messagesOfRun(runId)) {
        if (!['queued', 'leased', 'delivered'].includes(message.state)) continue
        message.state = 'expired'
        message.error = message.error ?? 'Run cancelled.'
        message.leaseOwner = null
        message.leaseUntil = null
        changes += 1
      }
      return changes
    },
    appendAgentEvent(runId, agentId, type, data, createdAt) {
      record('appendAgentEvent', { runId, agentId, type, data, createdAt })
      nextEventId += 1
      const event = {
        id: nextEventId,
        runId,
        ...(agentId ? { agentId } : {}),
        type,
        data: clone(data ?? {}),
        createdAt
      }
      events.push(event)
      return clone(event)
    },
    listAgentEvents(runId, { limit = 200 } = {}) {
      return events
        .filter((event) => event.runId === runId)
        .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
        .slice(0, limit)
        .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
        .map(clone)
    },
    listAgentTaskOps() {
      return []
    }
  }
}

const CALLS = {
  createRun: (bus, [body]) => bus.createRun(body),
  getRun: (bus, [runId]) => bus.getRun(runId),
  listRuns: (bus, [options]) => bus.listRuns(options),
  startRun: (bus, [runId]) => bus.startRun(runId),
  transitionRun: (bus, [runId, state, options]) => bus.transitionRun(runId, state, options),
  cancelRun: (bus, [runId, reason]) => bus.cancelRun(runId, reason),
  checkpointRun: (bus, [input]) => bus.checkpointRun(input),
  authenticate: (bus, [token]) => bus.authenticate(token),
  sendMessage: (bus, [input]) => bus.sendMessage(input),
  claimInbox: (bus, [input]) => bus.claimInbox(input),
  ackMessage: (bus, [input]) => bus.ackMessage(input),
  completeMessage: (bus, [input]) => bus.completeMessage(input),
  failMessage: (bus, [input]) => bus.failMessage(input),
  heartbeat: (bus, [input]) => bus.heartbeat(input),
  recordUsage: (bus, [input]) => bus.recordUsage(input),
  checkRunBudget: (bus, [runId]) => bus.checkRunBudget(runId)
}

function resolveValue(value, context) {
  if (typeof value === 'string') {
    if (value === '$run') return context.runId
    if (value.startsWith('$agent:')) return context.agents[value.slice('$agent:'.length)]?.id
    if (value.startsWith('$saved:')) {
      const [, name, path] = value.split(':')
      let saved = context.saved[name]
      for (const key of path ? path.split('.') : []) saved = saved?.[key]
      return saved
    }
    return value
  }
  if (Array.isArray(value)) return value.map((entry) => resolveValue(entry, context))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveValue(entry, context)])
    )
  }
  return value
}

function runScenario(scenario) {
  const clock = createClock()
  const store = createFakeStore({ tasks: scenario.tasks ?? {} })
  let idCounter = 0
  const bus = createAgentBus({
    database: store,
    env: scenario.env ?? {},
    now: clock.now,
    idFactory: (prefix) => `${prefix}_${++idCounter}`,
    models: scenario.models ?? []
  })
  const context = { runId: null, agents: {}, saved: {} }
  const steps = []
  for (const step of scenario.steps) {
    if (step.advance !== undefined) {
      clock.advance(step.advance)
      steps.push({ advance: step.advance, now: clock.value() })
      continue
    }
    if (step.setClock !== undefined) {
      clock.set(step.setClock)
      steps.push({ setClock: step.setClock, now: clock.value() })
      continue
    }
    const args = resolveValue(step.args ?? [], context)
    const result = CALLS[step.call](bus, args)
    steps.push({ call: step.call, args, result })
    if (step.as) context.saved[step.as] = result
    if (step.call === 'createRun' && result && !result.error) {
      context.runId = result.id
      context.agents = Object.fromEntries(result.agents.map((agent) => [agent.name, agent]))
    }
  }
  return sanitize({
    scenario: scenario.name,
    steps,
    writes: store.writes(),
    final: store.dump()
  })
}

/** Replace the two values that are random by construction: raw tokens and their hashes. */
function sanitize(value) {
  if (typeof value === 'string') {
    if (/^agent_[A-Za-z0-9_-]{10,}$/.test(value)) return '<agent-token>'
    if (/^[0-9a-f]{64}$/.test(value)) return '<sha256>'
    return value
  }
  if (Array.isArray(value)) return value.map(sanitize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]))
  }
  return value
}

/**
 * Canonical JSON with lossless encoding of values JSON would otherwise drop:
 * undefined -> {"$undefined":true}, non-finite numbers -> {"$number":"Infinity"}.
 */
function canonical(value) {
  return JSON.stringify(value, (key, item) => {
    if (item === undefined) return { $undefined: true }
    if (typeof item === 'number' && !Number.isFinite(item)) return { $number: String(item) }
    return item
  }, 2)
}

const SCENARIOS = [
  {
    name: 'lifecycle-create-start-transition',
    tasks: { 42: { id: 42, title: 'Tier-0 parity task' } },
    steps: [
      {
        call: 'createRun',
        args: [{
          task_id: 42,
          agents: AGENTS,
          model_plan: { parent: 'test-model' },
          plan: { note: 'tier0' },
          budget: { maxTokens: 1000, maxCalls: 10, maxMs: 60000 }
        }]
      },
      { call: 'getRun', args: ['$run'] },
      { advance: 1500 },
      { call: 'transitionRun', args: ['$run', 'running'] },
      { call: 'startRun', args: ['$run'] },
      { call: 'transitionRun', args: ['$run', 'dispatching'] },
      { call: 'transitionRun', args: ['$run', 'running'] },
      { call: 'transitionRun', args: ['$run', 'reviewing'] },
      { call: 'transitionRun', args: ['$run', 'completed', { result: { approved: true } }] },
      { call: 'transitionRun', args: ['$run', 'running'] },
      { call: 'transitionRun', args: ['$run', 'nonsense'] },
      { call: 'cancelRun', args: ['$run', 'too late'] },
      { call: 'getRun', args: ['$run'] },
      { call: 'listRuns', args: [{ state: 'completed' }] }
    ]
  },
  {
    name: 'messaging-send-claim-ack-complete',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        as: 'send1',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'result',
          payload: { summary: 'finished', facts: ['one'] },
          artifactRefs: ['file:apps/api/src/app.js'],
          idempotencyKey: 'result-1',
          correlationId: 'work-1'
        }]
      },
      { call: 'claimInbox', as: 'claim1', args: [{ agentId: '$agent:parent', runId: '$run', limit: 5 }] },
      { call: 'ackMessage', args: [{ agentId: '$agent:parent', messageId: '$saved:send1:message.id' }] },
      {
        call: 'completeMessage',
        args: [{ agentId: '$agent:parent', messageId: '$saved:send1:message.id', result: { accepted: true } }]
      },
      { call: 'completeMessage', args: [{ agentId: '$agent:parent', messageId: '$saved:send1:message.id' }] },
      {
        call: 'sendMessage',
        as: 'send2',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-a',
          kind: 'assign',
          payload: { goal: 'inspect' },
          idempotencyKey: 'assign-1'
        }]
      },
      { call: 'claimInbox', as: 'claim2', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      {
        call: 'completeMessage',
        args: [{ agentId: '$agent:worker-a', messageId: '$saved:claim2:messages.0.id' }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'duplicate-send',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        as: 'first',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: { phase: 'running' },
          idempotencyKey: 'same-key'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: { phase: 'running' },
          idempotencyKey: 'same-key'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: { phase: 'done' },
          idempotencyKey: 'same-key'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-a',
          kind: 'assign',
          payload: { goal: 'x' },
          idempotencyKey: 'same-key'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: { phase: 'running' },
          idempotencyKey: ''
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: ['not', 'an', 'object'],
          idempotencyKey: 'bad-payload'
        }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'worker-to-worker-rejection',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'worker-b',
          kind: 'result',
          payload: { summary: 'sneaky' },
          idempotencyKey: 'peer-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'reviewer',
          kind: 'question',
          payload: { question: 'help' },
          idempotencyKey: 'reviewer-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'assign',
          payload: {},
          idempotencyKey: 'wrong-kind-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'worker-a',
          kind: 'progress',
          payload: { phase: 'self' },
          idempotencyKey: 'self-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'ghost',
          kind: 'progress',
          payload: { phase: 'nowhere' },
          idempotencyKey: 'ghost-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          token: 'agent_this-is-not-a-real-token',
          runId: '$run',
          to: 'parent',
          kind: 'progress',
          payload: { phase: 'unknown' },
          idempotencyKey: 'no-auth-1'
        }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'provider-concurrency-limit',
    models: [TEST_MODEL],
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        as: 'assign1',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-a',
          kind: 'assign',
          payload: { goal: 'first unit' },
          idempotencyKey: 'provider-concurrency-1'
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-b',
          kind: 'assign',
          payload: { goal: 'second unit' },
          idempotencyKey: 'provider-concurrency-2'
        }]
      },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      {
        call: 'completeMessage',
        args: [{ agentId: '$agent:worker-a', messageId: '$saved:assign1:message.id', result: { summary: 'done' } }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-b',
          kind: 'assign',
          payload: { goal: 'second unit' },
          idempotencyKey: 'provider-concurrency-2'
        }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'budget-exhaustion',
    steps: [
      {
        call: 'createRun',
        args: [{
          agents: AGENTS,
          budget: { maxTokens: 10, maxCalls: 10, maxMs: 600000 }
        }]
      },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'recordUsage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          usage: { calls: 1, prompt_tokens: 3, completion_tokens: 2, duration_ms: 15 }
        }]
      },
      {
        call: 'recordUsage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          usage: { calls: 1, promptTokens: 5, completionTokens: 2, durationMs: 20 }
        }]
      },
      { call: 'checkRunBudget', args: ['$run'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-a',
          kind: 'assign',
          payload: { goal: 'over budget' },
          idempotencyKey: 'run-budget-1'
        }]
      },
      { call: 'recordUsage', args: [{ agentId: '$agent:worker-a', runId: '$run', usage: { calls: -1 } }] },
      { call: 'recordUsage', args: [{ agentId: '$agent:worker-a', runId: '$run', usage: ['nope'] }] },
      { advance: 600000 },
      { call: 'checkRunBudget', args: ['$run'] },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'cancel',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent',
          runId: '$run',
          to: 'worker-a',
          kind: 'assign',
          payload: { goal: 'work' },
          idempotencyKey: 'cancel-1'
        }]
      },
      { call: 'cancelRun', args: ['$run', 'Budget exhausted.'] },
      { call: 'getRun', args: ['$run'] },
      { call: 'cancelRun', args: ['$run', 'Budget exhausted.'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a',
          runId: '$run',
          to: 'parent',
          kind: 'result',
          payload: { summary: 'late' },
          idempotencyKey: 'cancel-2'
        }]
      },
      { call: 'transitionRun', args: ['$run', 'running'] },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'checkpoint',
    env: { AGENT_CHECKPOINT_MAX_BYTES: '1024' },
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'checkpointRun',
        args: [{ agentId: '$agent:parent', runId: '$run', checkpoint: { round: 1, budgetUsed: { maxTokens: 100 } } }]
      },
      {
        call: 'checkpointRun',
        args: [{ agentId: '$agent:parent', runId: '$run', checkpoint: { round: 2 } }]
      },
      {
        call: 'checkpointRun',
        args: [{ agentId: '$agent:parent', runId: '$run', checkpoint: ['not', 'an', 'object'] }]
      },
      {
        call: 'checkpointRun',
        args: [{ agentId: '$agent:parent', runId: '$run', checkpoint: { blob: 'x'.repeat(1100) } }]
      },
      {
        call: 'checkpointRun',
        args: [{ token: 'agent_invalid', runId: '$run', checkpoint: { round: 3 } }]
      },
      { call: 'cancelRun', args: ['$run'] },
      {
        call: 'checkpointRun',
        args: [{ agentId: '$agent:parent', runId: '$run', checkpoint: { round: 3 } }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'heartbeat',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a', state: 'running', leaseMs: 5000 }] },
      { advance: 100 },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a' }] },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a', leaseMs: 999 }] },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a', leaseMs: 300001 }] },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a', state: 'bogus' }] },
      { call: 'heartbeat', args: [{ token: 'agent_invalid' }] },
      { call: 'heartbeat', args: [{ agentId: 'agt_missing' }] },
      { call: 'cancelRun', args: ['$run'] },
      { call: 'heartbeat', args: [{ agentId: '$agent:worker-a' }] }
    ]
  },
  {
    name: 'unknown-outcome',
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent', runId: '$run', to: 'worker-a', kind: 'assign',
          payload: { goal: 'flaky unit' }, idempotencyKey: 'outcome-1'
        }]
      },
      { call: 'claimInbox', as: 'claim1', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      {
        call: 'failMessage',
        args: [{
          agentId: '$agent:worker-a', messageId: '$saved:claim1:messages.0.id',
          error: 'transient', retryable: true
        }]
      },
      { call: 'claimInbox', as: 'claim2', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      {
        call: 'failMessage',
        args: [{
          agentId: '$agent:worker-a', messageId: '$saved:claim2:messages.0.id',
          error: 'transient again', retryable: true
        }]
      },
      { call: 'claimInbox', as: 'claim3', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      {
        call: 'failMessage',
        args: [{
          agentId: '$agent:worker-a', messageId: '$saved:claim3:messages.0.id',
          error: 'gave up', retryable: true
        }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent', runId: '$run', to: 'worker-b', kind: 'assign',
          payload: { goal: 'hard-fail unit' }, idempotencyKey: 'outcome-2'
        }]
      },
      { call: 'claimInbox', as: 'claim4', args: [{ agentId: '$agent:worker-b', runId: '$run' }] },
      {
        call: 'failMessage',
        args: [{
          agentId: '$agent:worker-b', messageId: '$saved:claim4:messages.0.id',
          error: 'fatal', retryable: false
        }]
      },
      {
        call: 'failMessage',
        args: [{ agentId: '$agent:worker-b', messageId: '$saved:claim4:messages.0.id', error: 'again' }]
      },
      {
        call: 'completeMessage',
        args: [{ agentId: '$agent:worker-a', messageId: '$saved:claim3:messages.0.id' }]
      },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent', runId: '$run', to: 'worker-a', kind: 'assign',
          payload: { goal: 'shape unit' }, idempotencyKey: 'outcome-3'
        }]
      },
      { call: 'claimInbox', as: 'claim5', args: [{ agentId: '$agent:worker-a', runId: '$run' }] },
      { call: 'failMessage', args: [{ agentId: '$agent:worker-a', messageId: '$saved:claim5:messages.0.id' }] },
      {
        call: 'completeMessage',
        args: [{
          agentId: '$agent:worker-a', messageId: '$saved:claim5:messages.0.id', result: ['not', 'an', 'object']
        }]
      },
      {
        call: 'completeMessage',
        args: [{
          agentId: '$agent:worker-a', messageId: '$saved:claim5:messages.0.id', result: { summary: 'recovered' }
        }]
      },
      {
        call: 'sendMessage',
        as: 'late',
        args: [{
          agentId: '$agent:worker-b', runId: '$run', to: 'parent', kind: 'progress',
          payload: { phase: 'queued' }, idempotencyKey: 'outcome-4'
        }]
      },
      { call: 'ackMessage', args: [{ agentId: '$agent:parent', messageId: '$saved:late:message.id' }] },
      { call: 'getRun', args: ['$run'] }
    ]
  },
  {
    name: 'claim-lease-and-expiry',
    env: { AGENT_MESSAGE_TTL_MS: '1000' },
    steps: [
      { call: 'createRun', args: [{ agents: AGENTS }] },
      { call: 'startRun', args: ['$run'] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent', runId: '$run', to: 'worker-a', kind: 'assign',
          payload: { goal: 'short-lived' }, idempotencyKey: 'lease-1'
        }]
      },
      { advance: 500 },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-a', runId: '$run', leaseMs: 1000 }] },
      { advance: 1001 },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-a', runId: '$run', leaseMs: 1000 }] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:parent', runId: '$run', to: 'worker-b', kind: 'assign',
          payload: { goal: 'long-lived' }, idempotencyKey: 'lease-2', ttlMs: 60000
        }]
      },
      { advance: 400 },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-b', runId: '$run', leaseMs: 1000 }] },
      { advance: 1001 },
      { call: 'claimInbox', args: [{ agentId: '$agent:worker-b', runId: '$run', leaseMs: 1000 }] },
      {
        call: 'sendMessage',
        args: [{
          agentId: '$agent:worker-a', runId: '$run', to: 'parent', kind: 'result',
          payload: { summary: 'stale' }, idempotencyKey: 'lease-3', deadlineAt: 1
        }]
      },
      { call: 'getRun', args: ['$run'] }
    ]
  }
]

for (const scenario of SCENARIOS) {
  test(`parity golden: ${scenario.name}`, async () => {
    const actual = canonical(runScenario(scenario))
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

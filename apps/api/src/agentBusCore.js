// Objective: Pure agent-bus algebra - budgets, usage normalization, run transitions and token identity.
// Requirements: Zero host I/O. Requests, env maps and counters are values; the adapter owns the database and clock.
// Relevant Files: apps/api/src/agentBus.js (adapter), apps/api/src/agentBusCore.js
// Important Context: Extracted from the user file agentBus.js without behavior change.
import { createHash } from 'node:crypto'

export const DEFAULT_BUDGET = {
  maxTokens: 20000,
  maxCalls: 20,
  maxMs: 600000
}

export const RUN_TRANSITIONS = {
  draft: new Set(['planning', 'cancelled']),
  planning: new Set(['dispatching', 'running', 'failed', 'cancelled']),
  dispatching: new Set(['running', 'failed', 'cancelled']),
  running: new Set(['reviewing', 'completed', 'failed', 'cancelled']),
  reviewing: new Set(['running', 'completed', 'failed', 'cancelled']),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set()
}

export function errorResult(status, message, extra = {}) {
  return { error: { status, body: { error: message, ...extra } } }
}

export function readIntegerEnv(env, key, fallback, { min = 0 } = {}) {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`${key} must be a number greater than or equal to ${min}.`)
  }
  return Math.floor(value)
}

export function normalizeBudget(budget, defaults) {
  if (budget === undefined) return { ...defaults }
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return null
  const normalized = { ...defaults }
  for (const key of ['maxTokens', 'maxCalls', 'maxMs']) {
    if (budget[key] === undefined) continue
    if (!Number.isFinite(budget[key]) || budget[key] < 0) return null
    normalized[key] = Math.floor(budget[key])
  }
  return normalized
}

export const MAX_USAGE_VALUE = 1_000_000_000

export function readUsageCount(value, fallback = 0) {
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_USAGE_VALUE) return null
  return Math.floor(parsed)
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return { error: 'Usage must be a JSON object.' }
  }
  const calls = readUsageCount(usage.calls, 1)
  const promptTokens = readUsageCount(
    usage.promptTokens ?? usage.prompt_tokens
  )
  const completionTokens = readUsageCount(
    usage.completionTokens ?? usage.completion_tokens
  )
  const explicitTotal = readUsageCount(usage.totalTokens ?? usage.total_tokens)
  const durationMs = readUsageCount(usage.durationMs ?? usage.duration_ms)
  if (calls === null || promptTokens === null || completionTokens === null ||
      explicitTotal === null || durationMs === null) {
    return { error: 'Usage values must be non-negative numbers within range.' }
  }
  return {
    calls,
    promptTokens,
    completionTokens,
    totalTokens: explicitTotal === 0 && (promptTokens > 0 || completionTokens > 0)
      ? promptTokens + completionTokens
      : explicitTotal,
    durationMs,
    ...(typeof usage.model === 'string' && usage.model.trim()
      ? { model: usage.model.trim() }
      : {})
  }
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export function readToken(request) {
  const header = request.get('x-agent-token')
  if (typeof header === 'string' && header.trim()) return header.trim()
  const authorization = request.get('authorization')
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice('Bearer '.length).trim()
  }
  return ''
}

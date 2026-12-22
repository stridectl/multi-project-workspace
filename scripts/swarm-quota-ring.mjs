#!/usr/bin/env node
/**
 * Quota-aware ring slot selection (pure; no I/O, no network).
 *
 * Availability-first pool selection. Provider-reported exhaustion, cooldowns,
 * and reset timestamps determine eligibility. There are no monthly/weekly tiers,
 * conservation reserves, or synthetic per-pool call caps; the relay owns fair rotation.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStateRoot } from './swarm-state-paths.mjs'
import { createDatabase } from '../apps/api/src/database.js'
import { createModelBudget } from '../apps/api/src/modelBudgetAdapter.js'
import { modelQuotaProfiles } from '../apps/api/src/modelRegistry.js'
import { createModelRegistry } from '../apps/api/src/modelRegistryHost.js'
import { buildQuotaReport } from './ai-quota.mjs'
import { ROOT_DIR, resolveDatabasePath } from './env.mjs'

export const RING_PRESETS = Object.freeze({
  'tier1-ring': ['hermes', 'ai-ask-cloudflare', 'gemini-api', 'opencode'],
  // W3 build needs real workspace write tools; cline runs with --yolo in build windows.
  // hermes stays at W1 so the virtual W5 guest slot falls back to a tool-capable publisher.
  'k5-pipeline-ring': ['hermes', 'ai-ask-cloudflare', 'cline', 'direct-vercel', 'guest']
})

export const PIPELINE_JOBS = Object.freeze([
  'discover',
  'case-solve',
  'build',
  'review',
  'publish'
])

/** Default quota pool per relay sibling CLI. */
export const DEFAULT_SIBLING_POOL = Object.freeze({
  hermes: 'nous-hermes',
  'ai-ask-cloudflare': 'cloudflare-direct',
  'direct-vercel': 'vercel-direct',
  'direct-graphn': 'graphn-ai',
  'gemini-api': 'gemini-api',
  'ai-ask-gemini': 'gemini-api',
  'ai-ask-openrouter': 'openrouter-opencode',
  'ai-ask-groq': 'groq-opencode',
  'ai-ask-nvidia': 'nvidia-opencode',
  opencode: 'opencode-opencode',
  'opencode-google': 'opencode-console-google',
  'opencode-nvidia': 'nvidia-opencode',
  'opencode-openrouter': 'openrouter-opencode',
  'opencode-groq': 'groq-opencode',
  'opencode-vercel': 'opencode-vercel-ai-gateway',
  agy: 'gemini-agy',
  // #317 audit: these roster siblings had no default-pool mapping, so relay
  // windows on them recorded pool:null and escaped quota accounting entirely.
  'agy-argon': 'gemini-agy', // consolidated into gemini-agy 2026-11-29
  'agy-claude-gpt': 'claude-agy',
  colab: 'colab-remote',
  kaggle: 'kaggle-remote',
  copilot: 'github-copilot',
  local: 'local-llama-cpp',
  guest: 'github-copilot',
  cline: 'cline-free',
  vibe: 'mistral-vibe',
  codex: 'openai-codex'
})

/** All 6 OpenCode quota pools (in rotation order). */
export const OPENCODE_POOLS = Object.freeze([
  'opencode-opencode',
  'opencode-console-google',
  'nvidia-opencode',
  'openrouter-opencode',
  'groq-opencode',
  'opencode-vercel-ai-gateway'
])

/**
 * Per-pool policy. `cap5h` mirrors DEFAULT_FIVE_HOUR_CAPS; `limitKnown: false` means
 * the provider's own daily limit is not surfaced by our tooling (no artificial cap).
 */
export const POOL_POLICY = Object.freeze({
  'github-copilot': { limitKnown: true },
  'gemini-agy': { limitKnown: true },
  'claude-agy': { limitKnown: true },
  'cloudflare-direct': { limitKnown: false },
  'vercel-direct': { limitKnown: false },
  'graphn-ai': { limitKnown: false },
  'gemini-api': { limitKnown: true },
  // opencode-opencode is the OpenCode daily free pool (100/day, UTC reset).
  'opencode-opencode': { limitKnown: true },
  'opencode-console-google': { limitKnown: true },
  'nvidia-opencode': { limitKnown: false },
  'openrouter-opencode': { limitKnown: false },
  'groq-opencode': { limitKnown: false },
  'opencode-vercel-ai-gateway': { limitKnown: false },
  'nous-hermes': { limitKnown: false },
  'local-llama-cpp': { limitKnown: false },
  // Added in #205 after live headless validation (sibling-validation matrix, 2026-11-24):
  // each CLI's own provider quota is not surfaced by our tooling, so no artificial cap.
  'cline-free': { limitKnown: false },
  'mistral-vibe': { limitKnown: true },
  'openai-codex': { limitKnown: false },
  // #317 audit: remote-GPU roster pools had no policy entry at all — every
  // loadPoolBudgets projection silently omitted them. Cost is bounded by the
  // cold-start rule (minBatchTasks/minPromptTokens), not a call cap.
  'colab-remote': { limitKnown: false },
  'kaggle-remote': { limitKnown: false }
})

/**
 * Load provider-reported remaining percentages and reset timestamps directly from the
 * workspace SQLite database (`apps/api/data/workspace.sqlite`) via `createModelBudget`
 * and `buildQuotaReport`. Never makes network or LLM calls.
 */
export function readLiveSqliteQuota({ databasePath = null, env = process.env } = {}) {
  try {
    const dbPath = databasePath || resolveDatabasePath({ explicitPath: null, rootDir: ROOT_DIR, env })
    const db = createDatabase(dbPath)
    const models = createModelRegistry({ env })
    const budget = createModelBudget({
      env,
      repository: db,
      profiles: modelQuotaProfiles(models)
    })
    const report = buildQuotaReport(budget, env)
    try { db.close?.() } catch {}

    const quota = {}
    const nowMs = Date.now()
    const normalizeProviderWindows = (entry) => {
      const windows = [entry?.weekly, entry?.session5h, entry?.daily].filter(Boolean)
      const pctValues = windows
        .map((window) => Number(window.remainingPct))
        .filter((value) => Number.isFinite(value))
      const exhaustedWindows = windows.filter((window) => Number(window.remainingPct) <= 0)
      const resetFor = (window) => {
        if (typeof window.resetAt === 'string' && Number.isFinite(Date.parse(window.resetAt))) return window.resetAt
        const seconds = Number(window.resetsInSeconds)
        return Number.isFinite(seconds) && seconds > 0
          ? new Date(nowMs + seconds * 1000).toISOString()
          : null
      }
      const allResets = windows.map(resetFor).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))
      const exhaustedResets = exhaustedWindows.map(resetFor).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))
      return {
        remainingPct: pctValues.length ? Math.min(...pctValues) : 100,
        weeklyRemainingPct: Number(entry?.weekly?.remainingPct ?? 100),
        sessionRemainingPct: Number(entry?.session5h?.remainingPct ?? 100),
        resetAt: exhaustedResets.length
          ? exhaustedResets[exhaustedResets.length - 1]
          : (allResets[0] || null),
        cooldownUntil: entry?.cooldownUntil || null
      }
    }
    const mapTargetToPool = (target) => {
      const t = String(target || '')
      if (t.includes('claude')) return 'claude-agy'
      if (t.includes('argon')) return 'gemini-agy'
      if (t.startsWith('agy@') || t === 'agy') {
        const rest = t.slice(3).replace(/^@/, '')
        return (!rest || rest.includes('gemini')) ? 'gemini-agy' : null
      }
      if (t.startsWith('gemini-api-paid')) return null // paid tier has no ring budget pool (visible exclusion)
      if (t.startsWith('gemini-api')) return 'gemini-api'
      if (t.includes('console-google')) return 'opencode-console-google'
      if (t.startsWith('opencode')) return 'opencode-opencode'
      if (t.startsWith('colab')) return 'colab-remote'
      if (t.startsWith('kaggle')) return 'kaggle-remote'
      return null
    }

    for (const p of report.agyPools || []) {
      const pool = mapTargetToPool(p.target)
      if (!pool) continue
      quota[pool] = normalizeProviderWindows(p)
    }

    // Gemini API models share one key pool. Keep the pool available while at
    // least one configured free model has remaining provider quota.
    const geminiModels = (report.geminiApiModels || []).filter((entry) => entry.configured || entry.daily)
    if (geminiModels.length) {
      const modelStates = geminiModels.map((entry) => normalizeProviderWindows(entry))
      const availableModels = modelStates.filter((entry) => entry.remainingPct > 0)
      if (availableModels.length) {
        quota['gemini-api'] = {
          ...availableModels.sort((a, b) => b.remainingPct - a.remainingPct)[0],
          remainingPct: Math.max(...availableModels.map((entry) => entry.remainingPct)),
          sessionRemainingPct: 100,
          resetAt: null
        }
      } else {
        const resets = modelStates.map((entry) => entry.resetAt).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))
        quota['gemini-api'] = {
          remainingPct: 0, weeklyRemainingPct: 100, sessionRemainingPct: 100,
          resetAt: resets[0] || null, cooldownUntil: null
        }
      }
    }

    for (const entry of report.otherBackends || []) {
      const pool = mapTargetToPool(entry.target)
      if (!pool || quota[pool]) continue
      quota[pool] = normalizeProviderWindows(entry)
    }

    if (report.opencodeGoogle && !quota['opencode-console-google']) {
      quota['opencode-console-google'] = normalizeProviderWindows(report.opencodeGoogle)
    }
    return { ok: true, source: 'sqlite', databasePath: dbPath, quota, conservePools: [] }
  } catch (err) {
    return { ok: false, source: 'fallback', error: err.message, quota: {}, conservePools: [] }
  }
}

export function resolveRing(siblings, preset = null) {
  if (preset) {
    const list = RING_PRESETS[preset]
    if (!list) throw new Error(`unknown_ring_preset:${preset}`)
    return [...list]
  }
  const raw = Array.isArray(siblings) ? siblings : String(siblings ?? '').split(',')
  return raw.flatMap((s) => String(s).split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean)
}

export function poolForSibling(sibling) {
  return DEFAULT_SIBLING_POOL[sibling] || null
}

/**
 * Build per-pool budgets. Pure given injected inputs:
 *   countCalls(pool) -> number   (5h ledger count; failures included by the caller)
 *   quota[pool] -> { remainingPct, resetAt, cooldownUntil, weeklyRemainingPct, sessionRemainingPct }
 * Legacy weeklyRemainingPct remains accepted as a compatibility observation.
 */
export function loadPoolBudgets({
  policies = POOL_POLICY,
  countCalls = null,
  quota = {},
  conservePools = [],
  nowMs = Date.now()
} = {}) {
  const budgets = {}
  for (const [pool, policy] of Object.entries(policies)) {
    const callsInWindow = countCalls ? Number(countCalls(pool) || 0) : 0
    const observed = quota[pool] || {}
    const remainingPct = Number(observed.remainingPct ?? observed.weeklyRemainingPct ?? 100)
    const sessionRemainingPct = Number(observed.sessionRemainingPct ?? 100)
    const exhausted = remainingPct <= 0 || sessionRemainingPct <= 0
    const coolingDown = Boolean(observed.cooldownUntil && Date.parse(observed.cooldownUntil) > nowMs)
    const quotaAdmitted = !exhausted && !coolingDown
    // Conserve classification is deliberately retired (see tests): budgets
    // never mark conserve; conservePools param kept for caller compatibility.
    const conserve = false
    const eligible = quotaAdmitted
    budgets[pool] = {
      pool,
      cap: null,
      callsInWindow,
      limitKnown: policy.limitKnown !== false,
      weeklyRemainingPct: remainingPct,
      remainingPct,
      sessionRemainingPct,
      resetAt: observed.resetAt || null,
      cooldownUntil: observed.cooldownUntil || null,
      nextEligibleAt: coolingDown ? observed.cooldownUntil : (exhausted ? (observed.resetAt || null) : null),
      conserve,
      dailyBudgetPct: policy.dailyBudgetPct ?? null,
      reservePct: policy.reservePct ?? null,
      admitted: quotaAdmitted,
      quotaAdmitted,
      eligible,
      reason: exhausted
        ? 'provider_quota_exhausted'
        : coolingDown
          ? 'provider_cooldown_active'
          : 'admitted'
    }
  }
  return budgets
}

/** SWARM-BACKOFF-RING-001: unified all-entity roster with per-role capabilities. */
export const ENTITY_ROSTER = Object.freeze({
  hermes: { pool: 'nous-hermes', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'ai-ask-cloudflare': { pool: 'cloudflare-direct', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'direct-vercel': { pool: 'vercel-direct', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'direct-graphn': { pool: 'graphn-ai', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'gemini-api': { pool: 'gemini-api', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'ai-ask-gemini': { pool: 'gemini-api', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true, fallbackOnly: true },
  'ai-ask-openrouter': { pool: 'openrouter-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true, fallbackOnly: true },
  'ai-ask-groq': { pool: 'groq-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true, fallbackOnly: true },
  'ai-ask-nvidia': { pool: 'nvidia-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true, fallbackOnly: true },
  cline: { pool: 'cline-free', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  vibe: { pool: 'mistral-vibe', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  codex: { pool: 'openai-codex', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  opencode: { pool: 'opencode-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  // #317 audit: this sibling's dedicated rotation pool (was vercel-ai-gateway,
  // aliasing it with direct-vercel and hiding its separate quota).
  'opencode-vercel': { pool: 'opencode-vercel-ai-gateway', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'opencode-google': { pool: 'opencode-console-google', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'opencode-nvidia': { pool: 'nvidia-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'opencode-openrouter': { pool: 'openrouter-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  'opencode-groq': { pool: 'groq-opencode', roles: ['discover', 'case-solve', 'build', 'review', 'publish'], canEdit: true },
  agy: { pool: 'gemini-agy', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  'agy-argon': { pool: 'gemini-agy', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  'agy-claude-gpt': { pool: 'claude-agy', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  copilot: { pool: 'github-copilot', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  local: { pool: 'local-llama-cpp', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  colab: { pool: 'colab-remote', roles: ['discover', 'case-solve', 'review'], canEdit: false },
  kaggle: { pool: 'kaggle-remote', roles: ['discover', 'case-solve', 'review'], canEdit: false },
})

export const ALL_ENTITIES = Object.freeze(Object.keys(ENTITY_ROSTER))
export const FILE_EDITING_ENTITIES = Object.freeze(ALL_ENTITIES.filter((e) => ENTITY_ROSTER[e].canEdit))
export const BACKOFF_BASE_MS = 60_000
export const BACKOFF_MAX_MS = 8 * 60_000
export const BACKOFF_CAP_COUNT = 4
export function entityBackoffDelayMs(backoffCount = 0) {
  const count = Number(backoffCount || 0)
  if (!Number.isFinite(count) || count <= 0) return 0
  const delay = BACKOFF_BASE_MS * Math.pow(2, count - 1)
  return Math.min(delay, BACKOFF_MAX_MS)
}
export function createBackoffState() { return {} }
export function recordEntityFailure(backoffState, entity, { error = null, nowMs = Date.now() } = {}) {
  const prev = backoffState[entity] || { backoffCount: 0, lastError: null, lastFailureAtMs: null, nextEligibleAtMs: 0 }
  const count = Number(prev.backoffCount || 0) + 1
  const delay = entityBackoffDelayMs(count)
  backoffState[entity] = { backoffCount: count, lastError: error ?? null, lastFailureAtMs: nowMs, nextEligibleAtMs: nowMs + delay }
  return backoffState[entity]
}
export function recordEntitySuccess(backoffState, entity) {
  backoffState[entity] = { backoffCount: 0, lastError: null, lastFailureAtMs: null, nextEligibleAtMs: 0 }
  return backoffState[entity]
}
export function isEntityInBackoff(backoffState, entity, nowMs = Date.now()) {
  const st = backoffState[entity]
  if (!st) return false
  return Number(st.nextEligibleAtMs || 0) > nowMs
}
export function filterEligibleEntities(backoffState, entities, nowMs = Date.now()) {
  const eligible = []
  const backedOff = []
  for (const entity of entities) {
    if (isEntityInBackoff(backoffState, entity, nowMs)) backedOff.push(entity)
    else eligible.push(entity)
  }
  return { eligible, backedOff }
}
export function allEntitiesInBackoff(backoffState, entities, nowMs = Date.now()) {
  let earliest = null
  let earliestEntity = null
  for (const entity of entities) {
    const st = backoffState[entity]
    if (!st) return { allInBackoff: false }
    const next = Number(st.nextEligibleAtMs || 0)
    if (next <= nowMs) return { allInBackoff: false }
    if (earliest === null || next < earliest) { earliest = next; earliestEntity = entity }
  }
  return { allInBackoff: true, earliestNextEligibleAtMs: earliest, earliestEntity }
}
export function filterEntitiesByJob(entities, job = null) {
  if (!job || job === 'discover' || job === 'case-solve' || job === 'review' || job === 'publish') return [...entities]
  if (job === 'build') return entities.filter((e) => ENTITY_ROSTER[e]?.canEdit === true)
  return [...entities]
}
export function guestFallbackCandidates({ list, round = 1 } = {}) {
  const ring = Array.isArray(list) ? list : resolveRing(list)
  const special = Math.max(1, Math.floor(Number(round) || 1)) % 2 === 0
    ? ['agy', 'copilot']
    : ['copilot', 'agy']
  const candidates = [...special]
  const pos = ring.indexOf('guest')
  if (pos >= 0) {
    for (let step = 1; step < ring.length; step += 1) {
      const candidate = ring[(pos + step) % ring.length]
      if (candidate !== 'guest' && !candidates.includes(candidate)) candidates.push(candidate)
    }
  }
  for (const candidate of Object.keys(ENTITY_ROSTER)) {
    if (candidate !== 'guest' && !candidates.includes(candidate)) candidates.push(candidate)
  }
  return candidates
}

/**
 * Choose the sibling for one window.
 * Deterministic: walks the ring from the roster position, substituting the next
 * admitted sibling when the preferred pool is unavailable or cooling down.
 */
export function selectSlot({
  ring,
  windowIndex = 0,
  round = null,
  budgets = {},
  modelMap = {},
  allowConserve = false,
  maxConserveWindows = 1,
  conserveWindowsUsed = 0,
  lastPool = null,
  backoff = {},
  nowMs = null,
  job = null,
} = {}) {
  const list = Array.isArray(ring) ? ring : resolveRing(ring)
  if (!list.length) throw new Error('ring_empty')
  const now = nowMs ?? Date.now()
  const lastPoolIndex = lastPool ? list.findIndex((sibling) => poolForSibling(sibling) === lastPool) : -1
  let startIndex = lastPoolIndex >= 0 ? (lastPoolIndex + 1) % list.length : ((windowIndex % list.length) + list.length) % list.length
  while (lastPoolIndex >= 0 && startIndex !== lastPoolIndex && poolForSibling(list[startIndex]) === lastPool) startIndex = (startIndex + 1) % list.length
  const orderedRing = list.slice(startIndex).concat(list.slice(0, startIndex))
  const preferred = orderedRing[0]
  const currentRound = round ?? (Math.floor(windowIndex / list.length) + 1)
  let conserveUsed = Number(conserveWindowsUsed) || 0
  const rotationCandidates = preferred === 'guest'
    ? guestFallbackCandidates({ list, round: currentRound })
    : orderedRing
  const hasOtherAvailablePool = Boolean(lastPool) && rotationCandidates.some((candidate) => {
    if (job === 'build' && ENTITY_ROSTER[candidate]?.canEdit !== true) return false
    if (isEntityInBackoff(backoff, candidate, now)) return false
    const candidatePool = poolForSibling(candidate)
    return candidatePool && candidatePool !== lastPool && (budgets[candidatePool]?.admitted !== false)
  })

  // Per-role capability filtering: W3 build restricted to file-editing entities.
  const capable = filterEntitiesByJob(list, job)
  const capableSet = new Set(capable)

  // Fail-closed: every job-capable entity in the ring is in backoff → report earliest nextEligibleAtMs.
  const allBackoff = allEntitiesInBackoff(backoff, capable, now)
  if (allBackoff.allInBackoff) {
    return {
      sibling: null,
      pool: null,
      model: null,
      substitutedFor: null,
      conserve: false,
      conserveWindowsUsed: conserveUsed,
      admitted: false,
      reason: 'all_entities_in_backoff',
      earliestNextEligibleAtMs: allBackoff.earliestNextEligibleAtMs,
      earliestEntity: allBackoff.earliestEntity,
    }
  }

  // Resolve the virtual `guest` slot (`W5` in `k5-pipeline-ring`) by walking
  // the complete pool roster in round-robin order. Quota-period labels do not
  // create cadence tiers; actual admission, role capability and backoff decide.
  if (preferred === 'guest') {
    let guestCandidates = guestFallbackCandidates({ list, round: currentRound })
    if (lastPool && hasOtherAvailablePool) {
      const lastIdx = guestCandidates.findIndex((candidate) => poolForSibling(candidate) === lastPool)
      if (lastIdx >= 0) { const next = (lastIdx + 1) % guestCandidates.length; guestCandidates = guestCandidates.slice(next).concat(guestCandidates.slice(0, next)) }
      guestCandidates = guestCandidates.filter((candidate) => poolForSibling(candidate) !== lastPool)
    }
    const seenGuestPools = new Set()
    for (const candidate of guestCandidates) {
      const candidatePool = poolForSibling(candidate)
      if (candidatePool && seenGuestPools.has(candidatePool)) continue
      if (job === 'build' && ENTITY_ROSTER[candidate]?.canEdit !== true) continue
      if (isEntityInBackoff(backoff, candidate, now)) continue
      const pool = poolForSibling(candidate)
      if (hasOtherAvailablePool && pool === lastPool) continue
      const budget = budgets[pool] || {
        pool, cap: null, callsInWindow: 0, limitKnown: false, weeklyRemainingPct: 100,
        conserve: false, dailyBudgetPct: null, reservePct: null, admitted: true, reason: 'unknown_pool'
      }
      if (!budget.admitted) continue
      if (candidatePool) seenGuestPools.add(candidatePool)
      return {
        sibling: candidate,
        pool,
        model: modelMap[candidate] || modelMap.guest || null,
        substitutedFor: candidate === 'copilot' ? null : 'guest',
        conserve: Boolean(budget.conserve),
        conserveWindowsUsed: conserveUsed + (budget.conserve ? 1 : 0),
        admitted: true,
        reason: `guest_slot_r${currentRound}:${candidate}`
      }
    }
  }

  const seenPools = new Set()
  for (const sibling of orderedRing) {
    if (!capableSet.has(sibling)) continue
    if (ENTITY_ROSTER[sibling]?.fallbackOnly === true) continue
    const pool = poolForSibling(sibling)
    if (hasOtherAvailablePool && pool === lastPool) continue
    if (pool && seenPools.has(pool)) continue
    if (isEntityInBackoff(backoff, sibling, now)) continue
    const budget = budgets[pool] || {
      pool, cap: null, callsInWindow: 0, limitKnown: false, weeklyRemainingPct: 100,
      conserve: false, dailyBudgetPct: null, reservePct: null, admitted: true, reason: 'unknown_pool'
    }
    if (!budget.admitted) continue
    if (pool) seenPools.add(pool)
    return {
      sibling,
      pool,
      model: modelMap[sibling] || null,
      substitutedFor: sibling === preferred ? null : preferred,
      conserve: Boolean(budget.conserve),
      conserveWindowsUsed: conserveUsed + (budget.conserve ? 1 : 0),
      admitted: true,
      reason: sibling === preferred ? 'roster' : `substitute_for:${preferred}`
    }
  }

  const resetTimes = capable
    .map((entity) => budgets[poolForSibling(entity)]?.nextEligibleAt || budgets[poolForSibling(entity)]?.resetAt || null)
    .filter((value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > now)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
  const nextEligibleAt = resetTimes[0] || null
  return {
    sibling: preferred,
    pool: poolForSibling(preferred),
    model: modelMap[preferred] || null,
    substitutedFor: null,
    conserve: false,
    conserveWindowsUsed: conserveUsed,
    admitted: false,
    reason: nextEligibleAt ? 'no_available_pool_until_reset' : 'no_admitted_pool',
    nextEligibleAt
  }
}

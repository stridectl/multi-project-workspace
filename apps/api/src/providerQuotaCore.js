// Objective: Pure provider-quota algebra - provider keys, quota scopes, billing ranks, model descriptions and roster ordering.
// Requirements: Zero host I/O. Models, resource maps and budgets are values; the adapter owns discovery and environment reads.
// Relevant Files: apps/api/src/providerQuota.js (adapter), apps/api/src/providerQuotaCore.js
// Important Context: Extracted from the user file providerQuota.js without behavior change.
import { isConsoleGoogleScope } from './modelBudget.js'
import {
  agyQuotaPoolForScope,
  resolveBillingCategoryForScope
} from './toolchain/dispatch/model-scope-core.js'

export const BILLING_RANK = new Map([
  ['free', 0],
  ['subscription', 1],
  ['payg', 2]
])

// Each serverless slot and Ollama endpoint may be a different account, so the
// provider name alone is not enough to merge them. Named backends (local,
// colab, kaggle, opencode, ...) share their provider quota domain, while
// Antigravity (`agy`) models map into 3 shared weekly quota pools.

export function modelProviderKey(model) {
  if (!model || typeof model.provider !== 'string' || !model.provider.trim()) return ''
  const provider = model.provider.trim()
  if (provider === 'agy') {
    const scope = model.scope || quotaScopeForModel(model)
    if (scope) {
      const pool = agyQuotaPoolForScope(scope)
      return pool ? `agy:${pool}` : `agy:${scope}`
    }
  }
  if (provider === 'opencode') {
    const scope = model.scope || quotaScopeForModel(model)
    if (isConsoleGoogleScope(scope)) return 'opencode:console-google'
  }
  if (provider === 'gemini-api') {
    return 'gemini-api:gcp-project'
  }
  if (provider === 'gemini-api-paid') {
    return 'gemini-api-paid:gcp-project'
  }
  if (model.scope) {
    return `${provider}:${model.scope}`
  }
  if ((provider === 'serverless' || provider === 'ollama') && model.id) {
    return `${provider}:${model.id}`
  }
  return provider
}

export function quotaScopeForModel(model) {
  if (!model) return undefined
  const scope = model.cli?.model || model.apiModel
  return typeof scope === 'string' && scope.trim() ? scope.trim() : undefined
}

export function resolveAgentModel(models = [], modelSpec, backendSpec = '', options = {}) {
  if (!modelSpec || typeof modelSpec !== 'string') return undefined
  const trimmedModel = modelSpec.trim()
  if (!trimmedModel) return undefined
  const trimmedBackend = typeof backendSpec === 'string' ? backendSpec.trim() : ''
  const byId = new Map(
    (Array.isArray(models) ? models : [])
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => [entry.id, entry])
  )

  let base
  let scope = ''
  if (byId.has(trimmedModel)) {
    base = byId.get(trimmedModel)
    if (trimmedBackend && trimmedBackend !== base.backend) {
      scope = trimmedBackend
    }
  } else if (trimmedModel.includes('@')) {
    const atIndex = trimmedModel.indexOf('@')
    const baseId = trimmedModel.slice(0, atIndex).trim()
    scope = trimmedModel.slice(atIndex + 1).trim()
    base = byId.get(baseId)
  }

  if (!base) return undefined
  const billingSource = options?.billingCategories ?? base.billingOverrides
  const effectiveScope = scope || quotaScopeForModel(base) || ''
  const resolvedBilling = billingSource
    ? resolveBillingCategoryForScope(billingSource, base.id, effectiveScope, base.billingCategory)
    : base.billingCategory

  if (!scope) {
    if (resolvedBilling && resolvedBilling !== base.billingCategory) {
      return { ...base, billingCategory: resolvedBilling }
    }
    return base
  }
  return {
    ...base,
    id: `${base.id}@${scope}`,
    baseId: base.id,
    scope,
    ...(resolvedBilling ? { billingCategory: resolvedBilling } : {}),
    ...(base.cli ? { cli: { ...base.cli, model: scope } } : { apiModel: scope })
  }
}

export function groupModelsByProvider(models = []) {
  const groups = new Map()
  for (const model of models) {
    const key = modelProviderKey(model)
    if (!key) continue
    let group = groups.get(key)
    if (!group) {
      group = {
        provider: model.provider,
        groupKey: key,
        models: []
      }
      groups.set(key, group)
    }
    group.models.push(model)
  }
  return [...groups.values()]
}

export function billingRank(model) {
  if (!model?.billingCategory) return 0
  return BILLING_RANK.has(model.billingCategory)
    ? BILLING_RANK.get(model.billingCategory)
    : 3
}

export function normalizeResourceMap(resourceStatus) {
  if (!resourceStatus || typeof resourceStatus.then === 'function') return null
  if (typeof resourceStatus === 'function') {
    return { lookup: resourceStatus }
  }
  if (resourceStatus instanceof Map) {
    return { map: resourceStatus }
  }
  if (Array.isArray(resourceStatus)) {
    const map = new Map()
    for (const entry of resourceStatus) {
      if (entry && typeof entry.id === 'string') {
        map.set(entry.id, entry)
      }
    }
    return { map }
  }
  if (typeof resourceStatus === 'object') {
    if (Array.isArray(resourceStatus.models)) {
      const map = new Map()
      for (const entry of resourceStatus.models) {
        if (entry && typeof entry.id === 'string') {
          map.set(entry.id, {
            ...entry,
            ...(entry.retryAfter === undefined && Number.isFinite(resourceStatus.retryAfter)
              ? { retryAfter: resourceStatus.retryAfter }
              : {})
          })
        }
      }
      return { map }
    }
    const map = new Map()
    for (const [id, entry] of Object.entries(resourceStatus)) {
      if (entry && typeof entry === 'object') {
        map.set(id, entry)
      }
    }
    return { map }
  }
  return null
}

function resolveResourceEntry(resourceMap, model) {
  if (!resourceMap || !model) return null
  if (typeof resourceMap.lookup === 'function') {
    return resourceMap.lookup(model) ?? null
  }
  if (!resourceMap.map) return null
  return (model.id ? resourceMap.map.get(model.id) : null)
    ?? (model.baseId ? resourceMap.map.get(model.baseId) : null)
    ?? null
}

function isResourceBlocked(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.available === false) return true
  if (Array.isArray(entry.busyReasons) && entry.busyReasons.length > 0) return true
  return entry.state === 'busy' || entry.state === 'unavailable'
}

function ratioFor(modelBudget, model) {
  const targetId = model?.baseId ?? model?.id
  const scope = quotaScopeForModel(model)
  if (modelBudget && typeof modelBudget.headroom === 'function') {
    const result = modelBudget.headroom(targetId, scope)
    const ratio = Number.isFinite(result?.ratio) ? result.ratio : (result?.ok === false ? 0 : 1)
    const sessionWindow = result?.sessionWindow ?? result?.budget?.sessionWindow
    const harvestableSession = Boolean(result?.harvestableSession || result?.budget?.harvestableSession)
    return {
      ok: result?.ok !== false,
      ratio,
      pacedHeadroom: Number.isFinite(result?.pacedHeadroom) ? result.pacedHeadroom : ratio,
      ...(result?.pacing ? { pacing: result.pacing } : {}),
      ...(sessionWindow ? { sessionWindow } : {}),
      harvestableSession,
      configured: Boolean(result?.configured || !model?.remote),
      observedRequests: Number(result?.observedRequests ?? 0),
      retryAfter: result?.retryAfter,
      budget: result?.budget
    }
  }
  if (modelBudget && typeof modelBudget.check === 'function') {
    const result = modelBudget.check(targetId, scope)
    const ratio = result?.ok === false ? 0 : 1
    return {
      ok: result?.ok !== false,
      ratio,
      pacedHeadroom: ratio,
      harvestableSession: false,
      configured: !model?.remote,
      observedRequests: 0,
      retryAfter: result?.retryAfter,
      budget: result?.budget
    }
  }
  return {
    ok: true,
    ratio: 1,
    pacedHeadroom: 1,
    harvestableSession: false,
    configured: !model?.remote,
    observedRequests: 0
  }
}

export function describeModel(model, modelBudget, resourceMap = null) {
  const quota = ratioFor(modelBudget, model)
  const scope = quotaScopeForModel(model)
  const res = resolveResourceEntry(resourceMap, model)
  const resourceBlocked = isResourceBlocked(res)
  const retryAfterValues = [quota.retryAfter, res?.retryAfter].filter(
    (value) => Number.isFinite(value) && value > 0
  )
  const retryAfter = retryAfterValues.length > 0 ? Math.max(...retryAfterValues) : undefined
  const ok = quota.ok && !resourceBlocked
  const headroom = resourceBlocked ? 0 : quota.ratio
  const pacedHeadroom = resourceBlocked ? 0 : (quota.pacedHeadroom ?? headroom)
  const agyPool = model.provider === 'agy' && scope ? agyQuotaPoolForScope(scope) : null
  const escalationOnly = Boolean(model.escalationOnly || model.provider === 'gemini-api-paid')
  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    backend: model.backend,
    billingCategory: model.billingCategory,
    ...(scope ? { scope } : {}),
    ...(agyPool ? { agyPool } : {}),
    ...(escalationOnly ? { escalationOnly: true } : {}),
    autoSelect: model.autoSelect ?? true,
    ...(model.execution ? { execution: model.execution } : {}),
    priority: model.priority,
    remote: model.remote === true,
    configured: Boolean(quota.configured || !model.remote),
    observedRequests: Number(quota.observedRequests ?? 0),
    ok,
    headroom,
    pacedHeadroom,
    ...(quota.sessionWindow ? { sessionWindow: quota.sessionWindow } : {}),
    ...(resourceBlocked
      ? {
        resourceBlocked: true,
        busyReasons: Array.isArray(res.busyReasons) ? res.busyReasons : [],
        reason: res.busyReasons?.[0] || res.error || 'Local resource gate is busy or unavailable.'
      }
      : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {})
  }
}

export function compareModels(a, b) {
  if (a.ok !== b.ok) return a.ok ? -1 : 1
  const billing = billingRank(a) - billingRank(b)
  if (billing !== 0) return billing
  if (a.headroom !== b.headroom) return b.headroom - a.headroom
  return (b.priority ?? 0) - (a.priority ?? 0)
}

export function compareRosterCandidates(a, b) {
  if (a.ok !== b.ok) return a.ok ? -1 : 1
  const billing = billingRank(a) - billingRank(b)
  if (billing !== 0) return billing

  const aAuto = a.autoSelect !== false && a.execution !== 'batch'
  const bAuto = b.autoSelect !== false && b.execution !== 'batch'
  if (aAuto !== bAuto) return aAuto ? -1 : 1

  const aConfigured = Boolean(a.configured)
  const bConfigured = Boolean(b.configured)
  if (aConfigured !== bConfigured) return aConfigured ? -1 : 1

  const aRemote = a.remote === true && a.limitKind !== 'resource'
  const bRemote = b.remote === true && b.limitKind !== 'resource'
  if (aRemote !== bRemote) return aRemote ? -1 : 1

  // All non-exhausted quota pools participate equally; headroom is health
  // evidence, not a monthly/weekly utilization tier or burn-order override.
  if (a.headroom !== b.headroom) return b.headroom - a.headroom

  const aObserved = Number(a.observedRequests ?? 0)
  const bObserved = Number(b.observedRequests ?? 0)
  if (aObserved !== bObserved) return aObserved - bObserved

  if (a.headroom !== b.headroom) return b.headroom - a.headroom

  return (b.priority ?? 0) - (a.priority ?? 0)
}

/**
 * Return one entry per provider quota domain with the preferred model, the
 * best normalized headroom, and the earliest wait when the provider is
 * blocked. No limiter values are derived here; modelBudget owns the ledger.
 */

export function modelSupportsLocalTools(model) {
  if (!model) return false
  if (typeof model.supportsLocalTools === 'boolean') return model.supportsLocalTools
  return model.backend === 'agy-cli' || model.backend === 'opencode-cli'
}

export function sliceRequiresLocalTools(text) {
  const clean = String(text ?? '')
  if (!clean.trim()) return false
  return /\b(?:verify|audit|run|inspect|edit|patch|test|check)\b/i.test(clean)
    || /(?:^|\s)\.?\/workspace\b/.test(clean)
    || /\b(?:apps|scripts|docs|notebooks)\/[\w.-]+/.test(clean)
}

// Objective: Turn the flat model roster and quota ledger into provider-level headroom and a deterministic multi-agent dispatch plan.
// Requirements: Never call a model; group models that share a provider quota domain; treat billing category as ordering metadata, never as permission; keep serverless/Ollama slots separate unless they are the same provider; prefer the healthiest, freest model in every plan.
// Decisions: Grouping is pure and data-driven because vendor names and quotas live in the registry; a blocked provider is still reported so the parent can wait instead of probing every backend; the plan is advisory and quota checks remain authoritative at assign time.
// Relevant Files: apps/api/src/providerQuota.js, apps/api/src/modelRegistry.js, apps/api/src/modelBudget.js, apps/api/src/agentBus.js, apps/api/src/routes/models.js
// Important Context: User file. The zero-token half of provider-aware routing.

import { isConsoleGoogleScope } from './modelBudget.js'
import {
  compareModels,
  compareRosterCandidates,
  describeModel,
  groupModelsByProvider,
  modelProviderKey,
  modelSupportsLocalTools,
  normalizeResourceMap,
  quotaScopeForModel,
  resolveAgentModel,
} from './providerQuotaCore.js'

export {
  BILLING_RANK,
  billingRank,
  compareRosterCandidates,
  groupModelsByProvider,
  modelProviderKey,
  modelSupportsLocalTools,
  quotaScopeForModel,
  resolveAgentModel,
  sliceRequiresLocalTools,
} from './providerQuotaCore.js'
import { createSwarmModelAuthorization } from './swarmAuthorization.js'
import {
  agyQuotaPoolForScope,
  isProOnlyGeminiModel,
  resolveBillingCategoryForScope
} from './toolchain/dispatch/model-scope-core.js'

export function providerSnapshots({ models = [], modelBudget, resourceStatus } = {}) {
  const resourceMap = normalizeResourceMap(resourceStatus)
  return groupModelsByProvider(models).map((group) => {
    const entries = group.models.map((model) => describeModel(model, modelBudget, resourceMap))
    const ranked = [...entries].sort(compareModels)
    const preferred = ranked[0]
    const available = entries.filter((entry) => entry.ok)
    const waits = entries
      .filter((entry) => !entry.ok && Number.isFinite(entry.retryAfter))
      .map((entry) => entry.retryAfter)
    return {
      provider: group.provider,
      groupKey: group.groupKey,
      billingCategories: [...new Set(entries.map((entry) => entry.billingCategory).filter(Boolean))],
      billingCategory: preferred?.billingCategory,
      ok: available.length > 0,
      headroom: available.length > 0
        ? Math.max(...available.map((entry) => entry.headroom))
        : 0,
      ...(available.length === 0 && waits.length > 0
        ? { retryAfter: Math.min(...waits) }
        : {}),
      modelCount: entries.length,
      availableCount: available.length,
      preferredModel: preferred?.id,
      models: ranked
    }
  })
}

/**
 * Build a zero-token plan for a set of agent specs. Each agent keeps the model
 * it was created with (prompt caches are per model), so the plan reports which
 * provider that pin will spend and whether it is currently safe to assign.
 * `parallelLimit` is the number of active assignments allowed per provider.
 */
export function planAgentDispatch({
  models = [],
  modelBudget,
  agents = [],
  parallelLimit = 1,
  activeAssignments = [],
  resourceStatus
} = {}) {
  const resourceMap = normalizeResourceMap(resourceStatus)
  const activeByAgent = new Map()
  for (const assignment of activeAssignments) {
    const agentId = assignment.toAgentId ?? assignment.to_agent_id
    if (!agentId) continue
    activeByAgent.set(agentId, (activeByAgent.get(agentId) ?? 0) + 1)
  }

  const planned = agents.map((agent) => {
    const model = resolveAgentModel(models, agent.model, agent.backend)
    if (!model) {
      return {
        name: agent.name,
        role: agent.role,
        model: agent.model,
        resolved: false,
        ok: true,
        reason: 'Model is not in the local registry; quota is unknown to the control plane.'
      }
    }
    const groupKey = modelProviderKey(model)
    const described = describeModel(model, modelBudget, resourceMap)
    return {
      name: agent.name,
      role: agent.role,
      model: agent.model,
      provider: model.provider,
      groupKey,
      ...(model.limitKind ? { limitKind: model.limitKind } : {}),
      ...(described.scope ? { scope: described.scope } : {}),
      resolved: true,
      ok: described.ok,
      headroom: described.headroom,
      ...(described.resourceBlocked
        ? {
          resourceBlocked: true,
          busyReasons: described.busyReasons,
          reason: described.reason
        }
        : {}),
      ...(described.retryAfter !== undefined ? { retryAfter: described.retryAfter } : {}),
      activeAssignments: activeByAgent.get(agent.id) ?? 0
    }
  })

  const groups = new Map()
  for (const entry of planned) {
    if (!entry.groupKey) continue
    let group = groups.get(entry.groupKey)
    if (!group) {
      group = {
        provider: entry.provider,
        groupKey: entry.groupKey,
        agents: [],
        activeAssignments: 0
      }
      groups.set(entry.groupKey, group)
    }
    group.agents.push(entry.name)
    group.activeAssignments += entry.activeAssignments
  }

  const providers = [...groups.values()].map((group) => {
    const entries = planned.filter((entry) => entry.groupKey === group.groupKey)
    const blocked = entries.find((entry) => entry.ok === false)
    const atLimit = group.activeAssignments >= parallelLimit
    return {
      provider: group.provider,
      groupKey: group.groupKey,
      agents: group.agents,
      activeAssignments: group.activeAssignments,
      parallelLimit,
      ok: !blocked && !atLimit,
      ...(blocked
        ? {
          reason: blocked.resourceBlocked
            ? (blocked.reason || 'local resource gate is busy or unavailable')
            : 'provider quota is exhausted or cooling down',
          ...(blocked.retryAfter !== undefined ? { retryAfter: blocked.retryAfter } : {})
        }
        : atLimit
          ? { reason: `provider already has ${parallelLimit} active assignment(s)` }
          : {}),
      headroom: Math.max(...entries.map((entry) => entry.headroom ?? 0))
    }
  })

  return {
    ok: providers.every((provider) => provider.ok) &&
      planned.every((entry) => entry.ok),
    parallelLimit,
    agents: planned,
    providers
  }
}

function toRosterCandidate(candidate, modelBudget, resourceMap = null) {
  const described = describeModel(candidate, modelBudget, resourceMap)
  return {
    ...described,
    modelSpec: candidate.id,
    groupKey: modelProviderKey(candidate),
    fitsTpm: fitsPromptTpmLimit(candidate, 1000),
    ...(candidate.limitKind ? { limitKind: candidate.limitKind } : {})
  }
}

function toAgentEntry(role, name, candidate) {
  return {
    role,
    name,
    model: candidate.modelSpec ?? candidate.id,
    ...(candidate.backend ? { backend: candidate.backend } : {}),
    provider: candidate.provider,
    groupKey: candidate.groupKey,
    ...(candidate.limitKind ? { limitKind: candidate.limitKind } : {}),
    ...(candidate.scope ? { scope: candidate.scope } : {}),
    ...(candidate.billingCategory ? { billingCategory: candidate.billingCategory } : {}),
    ok: candidate.ok !== false,
    headroom: Number.isFinite(candidate.headroom) ? candidate.headroom : 1
  }
}

/**
 * Distribute swarm workers across distinct quota domains so parallel turns
 * do not collide on a single provider slot or quota bucket. The coordinator
 * (`parent`) runs deterministically with zero LLM calls.
 */
export function buildSwarmRoster({
  models = [],
  modelBudget,
  resourceStatus,
  workerCount = 2,
  includeReviewer = true,
  preferredModels = [],
  opencodeModels = [],
  agyModels = [],
  geminiApiModels = [],
  geminiApiPaidModels = [],
  allowPaidEscalation = false,
  requiresLocalTools = false,
  reviewerModel = null,
  modelAllowlist = null,
  localOnly = false
} = {}) {
  if (reviewerModel !== null && (typeof reviewerModel !== 'string' || !reviewerModel.trim())) {
    throw new Error('--reviewer-model requires a non-empty model ID.')
  }
  const resourceMap = normalizeResourceMap(resourceStatus)
  const authorization = modelAllowlist !== null || localOnly
    ? createSwarmModelAuthorization({ models, requestedModels: modelAllowlist, localOnly })
    : null
  const count = Math.max(1, Math.min(6, Math.floor(Number(workerCount) || 2)))
  const rawPool = []
  const seenBaseScope = new Set()

  const addRawCandidate = (candidate) => {
    if (!candidate) return
    const scope = quotaScopeForModel(candidate) ?? ''
    if (candidate.provider === 'gemini-api' && isProOnlyGeminiModel(scope)) return
    const baseId = candidate.baseId ?? candidate.id
    const key = `${baseId}\0${scope}`
    if (seenBaseScope.has(key)) return
    seenBaseScope.add(key)
    rawPool.push(candidate)
  }

  for (const scope of Array.isArray(opencodeModels) ? opencodeModels : []) {
    if (typeof scope !== 'string' || !scope.trim()) continue
    const trimmed = scope.trim()
    addRawCandidate(resolveAgentModel(models, trimmed.includes('@') ? trimmed : `opencode@${trimmed}`))
  }

  for (const scope of Array.isArray(agyModels) ? agyModels : []) {
    if (typeof scope !== 'string' || !scope.trim()) continue
    const trimmed = scope.trim()
    addRawCandidate(resolveAgentModel(models, trimmed.includes('@') ? trimmed : `agy@${trimmed}`))
  }

  for (const scope of Array.isArray(geminiApiModels) ? geminiApiModels : []) {
    if (typeof scope !== 'string' || !scope.trim()) continue
    const trimmed = scope.trim()
    if (isProOnlyGeminiModel(trimmed)) continue
    addRawCandidate(resolveAgentModel(models, trimmed.includes('@') ? trimmed : `gemini-api@${trimmed}`))
  }

  for (const scope of Array.isArray(geminiApiPaidModels) ? geminiApiPaidModels : []) {
    if (typeof scope !== 'string' || !scope.trim()) continue
    const trimmed = scope.trim()
    addRawCandidate(resolveAgentModel(models, trimmed.includes('@') ? trimmed : `gemini-api-paid@${trimmed}`))
  }

  for (const model of Array.isArray(models) ? models : []) {
    if (!model || model.callable === false) continue
    if ((model.escalationOnly || model.provider === 'gemini-api-paid') && !allowPaidEscalation) continue
    if ((model.escalationOnly || model.provider === 'gemini-api-paid') && Array.isArray(model.cli?.models)) {
      for (const scope of model.cli.models) {
        if (typeof scope !== 'string' || !scope.trim()) continue
        const trimmed = scope.trim()
        addRawCandidate(resolveAgentModel(models, trimmed.includes('@') ? trimmed : `${model.id}@${trimmed}`))
      }
    }
    addRawCandidate(model)
  }

  const rankedPool = rawPool
    .map((candidate) => toRosterCandidate(candidate, modelBudget, resourceMap))
    .sort(compareRosterCandidates)

  const preferredPool = []
  for (const spec of Array.isArray(preferredModels) ? preferredModels : []) {
    if (typeof spec !== 'string' || !spec.trim()) continue
    const trimmed = spec.trim()
    const resolved = resolveAgentModel(models, trimmed)
    if (resolved) {
      preferredPool.push(toRosterCandidate(resolved, modelBudget, resourceMap))
    } else {
      preferredPool.push({
        id: trimmed,
        modelSpec: trimmed,
        label: trimmed,
        provider: 'custom',
        groupKey: `custom:${trimmed}`,
        billingCategory: 'free',
        ok: true,
        headroom: 1
      })
    }
  }
  for (const scope of Array.isArray(geminiApiPaidModels) ? geminiApiPaidModels : []) {
    if (typeof scope !== 'string' || !scope.trim()) continue
    const trimmed = scope.trim()
    const resolved = resolveAgentModel(models, trimmed.includes('@') ? trimmed : `gemini-api-paid@${trimmed}`)
    if (resolved) {
      preferredPool.push(toRosterCandidate(resolved, modelBudget, resourceMap))
    }
  }

  const selectionPool = []
  const seenSpecs = new Set()
  const candidatePool = authorization?.constrained
    ? authorization.allowedModels.map((model) => toRosterCandidate(model, modelBudget, resourceMap))
    : [...preferredPool, ...rankedPool]
  for (const entry of candidatePool) {
    if (seenSpecs.has(entry.modelSpec)) continue
    if (!authorization?.constrained && preferredModels.length === 0 && entry.fitsTpm === false) continue
    seenSpecs.add(entry.modelSpec)
    selectionPool.push(entry)
  }
  if (requiresLocalTools && preferredModels.length === 0 && !authorization?.constrained) {
    selectionPool.sort((a, b) => Number(modelSupportsLocalTools(b)) - Number(modelSupportsLocalTools(a)))
  }

  const pickedWorkers = []
  const usedDomains = new Set()
  const usedWorkerSpecs = new Set()

  // Pass 1: distinct quota domains with headroom.
  for (const entry of selectionPool) {
    if (pickedWorkers.length >= count) break
    if (!entry.ok || usedDomains.has(entry.groupKey)) continue
    pickedWorkers.push(entry)
    usedDomains.add(entry.groupKey)
    usedWorkerSpecs.add(entry.modelSpec)
  }

  // Pass 2: remaining healthy models even if a domain is shared.
  for (const entry of selectionPool) {
    if (pickedWorkers.length >= count) break
    if (!entry.ok || usedWorkerSpecs.has(entry.modelSpec)) continue
    pickedWorkers.push(entry)
    usedDomains.add(entry.groupKey)
    usedWorkerSpecs.add(entry.modelSpec)
  }

  // Pass 3: cycle healthy models, then any candidate when capacity is tight.
  const healthyPool = selectionPool.filter((entry) => entry.ok)
  const fallbackPool = healthyPool.length > 0 ? healthyPool : selectionPool
  let cycleIndex = 0
  while (pickedWorkers.length < count && fallbackPool.length > 0) {
    const entry = fallbackPool[cycleIndex % fallbackPool.length]
    pickedWorkers.push(entry)
    usedDomains.add(entry.groupKey)
    cycleIndex += 1
  }

  const workers = pickedWorkers.map((candidate, index) =>
    toAgentEntry('worker', `worker-${index + 1}`, candidate)
  )

  let reviewer = null
  let resolvedReviewer = null
  if (typeof reviewerModel === 'string' && reviewerModel.trim()) {
    const trimmedReviewer = reviewerModel.trim()
    resolvedReviewer = resolveAgentModel(models, trimmedReviewer)
    if (!resolvedReviewer) throw new Error(`Unknown reviewer model: ${trimmedReviewer}`)
    if (authorization?.constrained && !authorization.allows(resolvedReviewer)) {
      throw new Error(`Reviewer model ${trimmedReviewer} is outside the active swarm model allowlist.`)
    }
  }
  if (includeReviewer !== false) {
    if (resolvedReviewer) {
      reviewer = toAgentEntry('reviewer', 'reviewer', toRosterCandidate(resolvedReviewer, modelBudget, resourceMap))
    } else if (selectionPool.length > 0) {
      const isNonLocal = (entry) => entry.provider !== 'local'
      const reviewerCandidate = selectionPool.find(
        (entry) => entry.ok && isNonLocal(entry) && !usedDomains.has(entry.groupKey)
      )
        ?? (authorization?.constrained ? undefined : rankedPool.find((entry) => entry.ok && isNonLocal(entry) && !usedDomains.has(entry.groupKey)))
        ?? selectionPool.find((entry) => entry.ok && isNonLocal(entry))
        ?? (authorization?.constrained ? undefined : rankedPool.find((entry) => entry.ok))
        ?? selectionPool[0]
      reviewer = toAgentEntry('reviewer', 'reviewer', reviewerCandidate)
    }
  }

  const parentCandidate = authorization?.constrained
    ? (selectionPool.find((entry) => entry.ok) ?? selectionPool[0])
    : (rankedPool.find((entry) => entry.id === 'local-0.5b')
      ?? rankedPool.find((entry) => entry.id === 'local-1.5b')
      ?? rankedPool[0]
      ?? selectionPool[0])
    ?? {
      id: 'deterministic',
      modelSpec: 'deterministic',
      provider: 'local',
      groupKey: 'local',
      limitKind: 'resource',
      billingCategory: 'free',
      ok: true,
      headroom: 1
    }
  if (authorization?.constrained && selectionPool.length === 0) {
    throw new Error('Active swarm model allowlist has no usable candidates; refusing to broaden selection.')
  }
  const parent = toAgentEntry('parent', 'parent', parentCandidate)

  return {
    parent,
    reviewer,
    workers,
    agents: [parent, ...(reviewer ? [reviewer] : []), ...workers],
    authorization: authorization ? {
      constrained: true,
      explicit: authorization.explicit,
      localOnly: authorization.localOnly,
      allowedModelIds: [...authorization.allowedModelIds]
    } : { constrained: false, explicit: false, localOnly: false, allowedModelIds: null }
  }
}

const KNOWN_MODEL_TPM_LIMITS = Object.freeze({
  'console-groq/openai/gpt-oss-safeguard-20b': 2000,
  'openai/gpt-oss-safeguard-20b': 2000,
  'console-groq/meta-llama/llama-3.1-8b-instant': 6000,
  'meta-llama/llama-3.1-8b-instant': 6000,
  'console-groq/openai/gpt-oss-120b': 8000,
  'console-groq/openai/gpt-oss-20b': 8000,
  'console-groq/qwen/qwen3.8-27b': 8000,
  'openai/gpt-oss-120b': 8000,
  'openai/gpt-oss-20b': 8000,
  'qwen/qwen3.8-27b': 8000
})

export function estimatePromptTokensForMessages(messages = []) {
  let totalChars = 0
  for (const message of messages) {
    if (typeof message?.content === 'string') {
      totalChars += message.content.length
    }
  }
  return totalChars > 0 ? Math.ceil(totalChars / 3.5) : 0
}

export function knownModelTpmLimit(model) {
  if (!model) return null
  if (Array.isArray(model.limits)) {
    const tpm = model.limits.find((limit) => limit?.unit === 'tokens' && limit?.window === 'minute' && Number.isFinite(limit.limit))
    if (tpm) return tpm.limit
  }
  const candidates = [model.cli?.model, model.id].filter((v) => typeof v === 'string' && v.trim())
  for (const key of candidates) {
    const normalized = key.trim().toLowerCase()
    if (Object.hasOwn(KNOWN_MODEL_TPM_LIMITS, normalized)) {
      return KNOWN_MODEL_TPM_LIMITS[normalized]
    }
  }
  return null
}

export function fitsPromptTpmLimit(
  model,
  estimatedPromptTokens,
  { headroomRatio = 1.15, opencodeOverheadTokens = 8500 } = {}
) {
  if (!Number.isFinite(estimatedPromptTokens) || estimatedPromptTokens <= 0) return true
  const tpmLimit = knownModelTpmLimit(model)
  if (!Number.isFinite(tpmLimit) || tpmLimit <= 0) return true
  const overhead = (model?.backend === 'opencode-cli' || model?.provider === 'opencode')
    ? opencodeOverheadTokens
    : 0
  return (estimatedPromptTokens + overhead) * headroomRatio <= tpmLimit
}

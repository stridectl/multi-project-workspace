/**
 * Pure model scope and billing algebra (MPW-MODEL-SCOPE-CORE-001).
 *
 * Zero host I/O. The model registry re-exports these; providerQuota and
 * modelBudget import them directly so their graphs stay host-free.
 */

export const BILLING_CATEGORIES = Object.freeze(['free', 'payg', 'subscription'])

export const BILLING_CATEGORY_LABELS = Object.freeze({
  free: 'free',
  payg: 'pay-as-you-go',
  subscription: 'monthly subscription'
})

const BILLING_ALIASES = new Map([
  ['free', 'free'],
  ['free-tier', 'free'],
  ['freetier', 'free'],
  ['payg', 'payg'],
  ['pay-as-you-go', 'payg'],
  ['payasyougo', 'payg'],
  ['metered', 'payg'],
  ['subscription', 'subscription'],
  ['monthly', 'subscription'],
  ['monthly-subscription', 'subscription'],
  ['plan', 'subscription']
])

export function normalizeBillingCategory(value, label = 'billing') {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new Error(`${label} must be one of free, payg, or subscription.`)
  }
  const key = value.trim().toLowerCase().replace(/[\s_]+/g, '-')
  const category = BILLING_ALIASES.get(key)
  if (!category) {
    throw new Error(`${label} must be one of free, payg, or subscription.`)
  }
  return category
}

export function parseBillingCategories(env = {}) {
  const raw = env.AI_BILLING_CATEGORIES
  if (raw === undefined || raw === '') return new Map()

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('AI_BILLING_CATEGORIES must be valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI_BILLING_CATEGORIES must be a JSON object keyed by model id.')
  }

  const categories = new Map()
  for (const [id, value] of Object.entries(parsed)) {
    categories.set(id, normalizeBillingCategory(value, `AI_BILLING_CATEGORIES.${id}`))
  }
  return categories
}

export function coerceBillingCategories(billingCategories) {
  if (!billingCategories) return new Map()
  if (billingCategories instanceof Map) return billingCategories
  if (typeof billingCategories === 'string') {
    return parseBillingCategories({ AI_BILLING_CATEGORIES: billingCategories })
  }
  if (typeof billingCategories === 'object' && !Array.isArray(billingCategories)) {
    const categories = new Map()
    for (const [key, value] of Object.entries(billingCategories)) {
      const normalized = normalizeBillingCategory(value, `AI_BILLING_CATEGORIES.${key}`)
      if (normalized) categories.set(key, normalized)
    }
    return categories
  }
  return new Map()
}

export function findScopedBillingMatch(categories, id, scope) {
  if (!categories || categories.size === 0) return undefined
  const scopeText = typeof scope === 'string' ? scope.trim() : ''
  const slash = scopeText.indexOf('/')
  const provider = slash > 0 ? scopeText.slice(0, slash) : ''
  const agyPool = id === 'agy' ? agyQuotaPoolForScope(scopeText) : null
  const candidates = [
    id && scopeText ? `${id}@${scopeText}` : null,
    scopeText || null,
    id && agyPool ? `${id}@${agyPool}` : null,
    id && provider ? `${id}@${provider}` : null,
    provider || null,
    id || null
  ].filter(Boolean)
  for (const key of candidates) {
    if (categories.has(key)) return categories.get(key)
  }
  return undefined
}

export function resolveBillingCategoryForScope(billingCategories, id, scope, fallback = 'free') {
  const categories = coerceBillingCategories(billingCategories)
  const matched = findScopedBillingMatch(categories, id, scope)
  if (matched) return matched
  if (fallback === undefined || fallback === null || fallback === '') return undefined
  return normalizeBillingCategory(fallback, 'billing') ?? fallback
}

export function isProOnlyGeminiModel(scope) {
  const normalized = String(scope ?? '').trim().toLowerCase()
  return normalized.includes('gemini-4-argon')
}

export function agyQuotaPoolForScope(scope) {
  let normalized = String(scope ?? '').trim().toLowerCase()
  if (!normalized) return null
  if (normalized.startsWith('agy@')) normalized = normalized.slice(4).trim()
  if (normalized.startsWith('agy:')) normalized = normalized.slice(4).trim()
  if (!normalized) return null
  // Accept provider-prefixed scopes (`google/gemini-...`, `anthropic/claude-...`,
  // `openai/gpt-...`) as well as bare Antigravity model names.
  if (normalized.includes('/')) {
    normalized = normalized.slice(normalized.lastIndexOf('/') + 1).trim()
    if (!normalized) return null
  }

  if (
    normalized === 'gemini-4-argon'
    || normalized.startsWith('gemini-4-argon')
    || normalized.includes('argon')
  ) {
    // Argon shares the gemini weekly/5h pool (consolidated 2026-11-29).
    return 'gemini'
  }
  if (
    normalized === 'claude-gpt'
    || normalized.startsWith('claude')
    || normalized.startsWith('gpt')
    || /^(o1|o3|o4)(-|$)/.test(normalized)
    || normalized.startsWith('anthropic')
    || normalized.startsWith('openai')
  ) {
    return 'claude-gpt'
  }
  if (normalized === 'gemini' || normalized.startsWith('gemini')) {
    return 'gemini'
  }
  return null
}

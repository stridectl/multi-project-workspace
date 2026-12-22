
import {
  AGY_POOL_DEFAULT_MODELS,
  AGY_QUOTA_POOLS,
  EXTERNAL_MODEL_DEFINITIONS,
  GEMINI_API_FREE_TIER_MODELS,
  LOCAL_MODEL_DEFINITIONS,
  OPENCODE_PROVIDERS,
  SERVERLESS_MODEL_DEFINITION
} from './toolchain/dispatch/model-definitions-core.js'

export {
  AGY_POOL_DEFAULT_MODELS,
  AGY_QUOTA_POOLS,
  EXTERNAL_MODEL_DEFINITIONS,
  GEMINI_API_FREE_TIER_MODELS,
  LOCAL_MODEL_DEFINITIONS,
  OPENCODE_PROVIDERS,
  SERVERLESS_MODEL_DEFINITION
};

import {
  BILLING_CATEGORIES,
  BILLING_CATEGORY_LABELS,
  agyQuotaPoolForScope,
  coerceBillingCategories,
  findScopedBillingMatch,
  isProOnlyGeminiModel,
  normalizeBillingCategory,
  parseBillingCategories,
  resolveBillingCategoryForScope
} from './toolchain/dispatch/model-scope-core.js'

export {
  BILLING_CATEGORIES,
  BILLING_CATEGORY_LABELS,
  agyQuotaPoolForScope,
  isProOnlyGeminiModel,
  normalizeBillingCategory,
  parseBillingCategories,
  resolveBillingCategoryForScope
};

// Machine-local scratch space shared with scripts/env.mjs and scripts/paths.py.

/**
 * Local model definitions. Each local model runs as its own llama.cpp server,
 * so both can be available at the same time when memory and CPU limits allow.
 */

const SERVERLESS_SLOTS_ENV = 'SERVERLESS_AI_SLOTS'
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Billing is metadata about how a provider charges, not permission to skip
 * quota. Every model still enforces its configured or observed rate/reset
 * limiters; a free, metered, or subscription category only changes the label.
 */


export function resolveBillingCategory({ env, categories, id, scope, definition, explicit, label }) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    return normalizeBillingCategory(explicit, label)
  }
  const matched = findScopedBillingMatch(categories, id, scope)
  if (matched) return matched
  const configured = definition.billingEnv ? env[definition.billingEnv] : undefined
  if (configured !== undefined && configured !== '') {
    return normalizeBillingCategory(configured, definition.billingEnv)
  }
  return definition.billingCategory
}

/**
 * A provider-agnostic OpenAI-compatible slot. The provider slug and endpoint
 * stay in environment variables so no vendor-specific branch enters the code.
 * It is registered only when SERVERLESS_AI_URL is set. Additional slots can be
 * declared as JSON in SERVERLESS_AI_SLOTS; the legacy variables keep working.
 */


/**
 * Antigravity (`agy`) separates its weekly usage into 2 distinct quota pools
 * (Gemini 4 Argon was consolidated into `gemini` on 2026-11-29):
 *   1. `gemini`         - standard Gemini 3.x / 2.5 Flash & Pro / Hydrogen models
 *   2. `claude-gpt`     - Claude Sonnet/Opus and GPT/O-series models
 */




/**
 * Web models call the Colab/Kaggle CLIs by default. Setting an HTTP URL opts
 * the model into a faster live endpoint instead; the CLI backend is skipped.
 */

export function readNumber(env, key, fallback) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number.`)
  }
  return parsed
}

export function readText(env, key, fallback) {
  const value = env[key]
  return value === undefined || value === '' ? fallback : value
}

// #474 X11: OPENCODE_AI_API_KEY is canonical; OPENCODE_API_KEY is the
// contract-declared alias (scripts/env-name-aliases.v4.json). Canonical wins;
// an unset/empty canonical falls through to the alias.
const OPENCODE_API_KEY_ALIAS = 'OPENCODE_API_KEY'

export function readDefinitionApiKey(env, definition) {
  if (!definition?.apiKeyEnv) return undefined
  const canonical = env[definition.apiKeyEnv]
  if (canonical) return canonical
  if (definition.apiKeyEnv === 'OPENCODE_AI_API_KEY') {
    return env[OPENCODE_API_KEY_ALIAS] || undefined
  }
  return canonical
}

export function readBoolean(env, key, fallback) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase())
}

export function readList(env, key, fallback = []) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function trimUrl(url) {
  return url.replace(/\/+$/, '')
}

export function resolvePort(definition, env, url) {
  const explicitPort = definition.portEnv
    ? readNumber(env, definition.portEnv, undefined)
    : undefined
  if (explicitPort !== undefined) return explicitPort
  if (url) {
    try {
      const parsedPort = Number(new URL(url).port)
      if (Number.isInteger(parsedPort) && parsedPort > 0) return parsedPort
    } catch {
      // A malformed URL surfaces through the API's reachability check.
    }
  }
  return definition.defaultPort
}

function readPath(env, key, fallback) {
  const value = readText(env, key, fallback)
  return value.startsWith('/') ? value : `/${value}`
}

export function readUrl(env, key) {
  const value = env[key]
  if (value === undefined || value === '') return undefined
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${key} must be a valid http(s) URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${key} must be a valid http(s) URL.`)
  }
  return trimUrl(value)
}


function readSlotUrl(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a valid http(s) URL.`)
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${label} must be a valid http(s) URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must be a valid http(s) URL.`)
  }
  return trimUrl(value.trim())
}

function readSlotNumber(value, label, fallback) {
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative number.`)
  }
  return parsed
}

function readSlotBoolean(value, label, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    return !['0', 'false', 'no', 'off'].includes(value.toLowerCase())
  }
  throw new Error(`${label} must be a boolean.`)
}

function readSlotPath(value, label, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a path string.`)
  }
  return value.startsWith('/') ? value : `/${value}`
}

function readSlotText(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string.`)
  }
  const text = value.trim()
  return text === '' ? undefined : text
}

function buildServerlessModel(definition, config) {
  return {
    id: config.id,
    label: config.label,
    provider: definition.provider,
    execution: definition.execution,
    backend: definition.backend,
    callable: true,
    remote: true,
    limitKind: definition.limitKind ?? 'provider_model',
    priority: config.priority,
    billingCategory: config.billingCategory,
    url: config.url,
    // An explicitly configured serverless endpoint is still opt-in: a missing
    // model does not silently spend a third-party quota.
    autoSelect: config.autoSelect,
    timeoutMs: config.timeoutMs,
    minAvailableMemoryMb: 0,
    // Existing local/HTTP models keep JSON mode by default; a new provider
    // opts in explicitly because not every API supports response_format.
    supportsJsonMode: config.supportsJsonMode,
    chatPath: config.chatPath,
    healthPath: config.healthPath,
    notes: config.notes ?? definition.notes,
    ...(config.apiModel ? { apiModel: config.apiModel } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.apiKeyEnv ? { apiKeyEnv: config.apiKeyEnv } : {}),
    ...(config.quotaLimits ? { quotaLimits: config.quotaLimits } : {})
  }
}

/**
 * Lightning AI experiment model (#469): env-gated remote-GPU lane beside
 * Colab/Kaggle. Registers ONLY when LIGHTNING_AI_URL is set explicitly
 * (typesafe opt-in; a stale key/model alone never registers it). Executes
 * through the generic HTTP backend like the llama.cpp locals.
 */
export function createLightningModel(env, billingCategories) {
  const url = readUrl(env, 'LIGHTNING_AI_URL')
  if (!url) return null
  const base = trimUrl(url)
  const chatUrl = base.endsWith('/chat') ? base : `${base}/chat`
  return {
    id: 'lightning',
    label: 'Lightning AI (remote GPU)',
    provider: 'lightning',
    execution: 'live',
    backend: 'http',
    callable: true,
    remote: true,
    limitKind: 'provider_model',
    priority: 6,
    billingCategory: resolveBillingCategory({
      env,
      categories: billingCategories,
      id: 'lightning',
      definition: { billingEnv: 'LIGHTNING_AI_BILLING', billingCategory: 'payg' },
      label: 'LIGHTNING_AI_BILLING'
    }),
    autoSelect: readBoolean(env, 'LIGHTNING_AI_AUTO_SELECT', false),
    timeoutMs: readNumber(env, 'LIGHTNING_AI_TIMEOUT_MS', 120000),
    minAvailableMemoryMb: 0,
    url: base,
    chatUrl,
    apiKey: env.LIGHTNING_AI_API_KEY || env.LIGHTNING_AI_TOKEN,
    apiModel: readText(env, 'LIGHTNING_AI_MODEL', ''),
    notes: 'Experimental Lightning AI endpoint; set LIGHTNING_AI_URL to register.'
  }
}

export function hasExplicitGeminiApiPaidConfig(env = {}) {
  const enabledFlag = String(env.GEMINI_API_PAID_ENABLED ?? '').trim().toLowerCase()
  if (['0', 'false', 'no', 'off'].includes(enabledFlag)) return false
  return Boolean(
    env.GEMINI_API_PAID_ENABLED
    || env.GEMINI_API_PAID_USER_PROJECT
    || env.GEMINI_API_PAID_CONFIG_HOME
    || env.GEMINI_API_PAID_MODEL
    || env.GEMINI_API_PAID_MAX_USD
    || env.GEMINI_API_PAID_PREPAY_BALANCE_USD
    || env.GEMINI_API_PAID_MAX_TOKENS
    || env.GEMINI_API_PAID_MAX_REQUESTS_PER_DAY
    || env.GEMINI_API_PAID_COMMAND
  )
}

export function createGeminiApiPaidModel(env, billingCategories) {
  if (!hasExplicitGeminiApiPaidConfig(env)) return null

  const url = readUrl(env, 'GEMINI_API_PAID_URL')
  const userProject = readText(env, 'GEMINI_API_PAID_USER_PROJECT', '')
  const configHome = readText(env, 'GEMINI_API_PAID_CONFIG_HOME', '')
  const noKeyring = readBoolean(env, 'GEMINI_API_PAID_NO_KEYRING', Boolean(configHome))
  const model = readText(env, 'GEMINI_API_PAID_MODEL', 'gemini-4-argon')
  const models = readList(env, 'GEMINI_API_PAID_MODELS', ['gemini-4-argon', ...GEMINI_API_FREE_TIER_MODELS])
  const timeoutMs = readNumber(env, 'GEMINI_API_PAID_TIMEOUT_MS', 180000)

  return {
    id: 'gemini-api-paid',
    label: 'Gemini API CLI (Prepay Tier-1)',
    provider: 'gemini-api-paid',
    execution: 'live',
    backend: url ? 'http' : 'gemini-api-cli',
    callable: true,
    remote: true,
    limitKind: 'provider_model',
    priority: 2,
    billingCategory: resolveBillingCategory({
      env,
      categories: billingCategories,
      id: 'gemini-api-paid',
      scope: model,
      definition: { billingEnv: 'GEMINI_API_PAID_BILLING', billingCategory: 'payg' },
      label: 'GEMINI_API_PAID_BILLING'
    }),
    autoSelect: readBoolean(env, 'GEMINI_API_PAID_AUTO_SELECT', Boolean(url)),
    escalationOnly: readBoolean(env, 'GEMINI_API_PAID_ESCALATION_ONLY', true),
    allowProModels: true,
    timeoutMs,
    minAvailableMemoryMb: 0,
    ...(url ? { url } : {}),
    cli: {
      command: readText(env, 'GEMINI_API_PAID_COMMAND', readText(env, 'GEMINI_API_COMMAND', 'gemini-api')),
      userProject,
      configHome,
      noKeyring,
      probeArgs: [
        'whoami',
        ...(noKeyring ? ['--no-keyring'] : []),
        ...(userProject ? ['--user-project', userProject] : [])
      ],
      model,
      models,
      allowProModels: true,
      previousInteractionId: readText(env, 'GEMINI_API_PAID_INTERACTION_ID', ''),
      auditDir: readText(env, 'GEMINI_API_PAID_AUDIT_DIR', ''),
      timeoutMs
    },
    notes: 'Opt-in Prepay Tier-1 Gemini API CLI profile; escalation-only with hard local spend cap.'
  }
}

export function createServerlessModel(env, billingCategories) {
  const definition = SERVERLESS_MODEL_DEFINITION
  const url = readUrl(env, definition.urlEnv)
  if (!url) return null

  return buildServerlessModel(definition, {
    id: definition.id,
    label: definition.label,
    priority: definition.priority,
    billingCategory: resolveBillingCategory({
      env,
      categories: billingCategories,
      id: definition.id,
      definition,
      label: definition.billingEnv
    }),
    url,
    apiModel: readText(env, definition.apiModelEnv, ''),
    apiKey: env[definition.apiKeyEnv],
    apiKeyEnv: definition.apiKeyEnv,
    timeoutMs: readNumber(env, definition.timeoutEnv, definition.defaultTimeoutMs),
    autoSelect: readBoolean(env, definition.autoSelectEnv, false),
    supportsJsonMode: readBoolean(env, definition.jsonModeEnv, false),
    chatPath: readPath(env, definition.chatPathEnv, '/v1/chat/completions'),
    healthPath: readPath(env, definition.healthPathEnv, '/v1/models')
  })
}

export function createServerlessSlots(env, billingCategories) {
  const raw = env[SERVERLESS_SLOTS_ENV]
  if (raw === undefined || raw === '') return []

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${SERVERLESS_SLOTS_ENV} must be valid JSON.`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${SERVERLESS_SLOTS_ENV} must be a JSON array of slot objects.`)
  }

  const seen = new Set()
  return parsed.map((entry, index) => {
    const at = `${SERVERLESS_SLOTS_ENV}[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${at} must be an object.`)
    }

    const id = readSlotText(entry.id, `${at}.id`)
    if (!id) {
      throw new Error(`${at} needs a non-empty string id.`)
    }
    if (!MODEL_ID_PATTERN.test(id)) {
      throw new Error(`${at}.id "${id}" may contain only letters, numbers, dot, underscore, and dash.`)
    }
    if (seen.has(id)) {
      throw new Error(`${at} duplicates the serverless slot id "${id}".`)
    }
    seen.add(id)

    const apiKeyEnv = readSlotText(entry.apiKeyEnv, `${at}.apiKeyEnv`)
    const apiKey = apiKeyEnv ? env[apiKeyEnv] : entry.apiKey
    if (apiKey !== undefined && typeof apiKey !== 'string') {
      throw new Error(`${at}.apiKey must be a string.`)
    }
    if (entry.limits !== undefined && !Array.isArray(entry.limits)) {
      throw new Error(`${at}.limits must be an array of quota limiters.`)
    }

    return buildServerlessModel(SERVERLESS_MODEL_DEFINITION, {
      id,
      label: readSlotText(entry.label, `${at}.label`) ?? `Serverless ${id}`,
      priority: readSlotNumber(entry.priority, `${at}.priority`, SERVERLESS_MODEL_DEFINITION.priority),
      billingCategory: resolveBillingCategory({
        env,
        categories: billingCategories,
        id,
        definition: SERVERLESS_MODEL_DEFINITION,
        explicit: entry.billing ?? entry.billingCategory,
        label: `${at}.billing`
      }),
      url: readSlotUrl(entry.url, `${at}.url`),
      apiModel: readSlotText(entry.apiModel, `${at}.apiModel`),
      apiKey: apiKey || undefined,
      apiKeyEnv,
      notes: 'OpenAI-compatible endpoint configured by SERVERLESS_AI_SLOTS.',
      timeoutMs: readSlotNumber(
        entry.timeoutMs,
        `${at}.timeoutMs`,
        SERVERLESS_MODEL_DEFINITION.defaultTimeoutMs
      ),
      autoSelect: readSlotBoolean(entry.autoSelect, `${at}.autoSelect`, false),
      supportsJsonMode: readSlotBoolean(
        entry.supportsJsonMode,
        `${at}.supportsJsonMode`,
        false
      ),
      chatPath: readSlotPath(
        entry.chatPath,
        `${at}.chatPath`,
        '/v1/chat/completions'
      ),
      healthPath: readSlotPath(entry.healthPath, `${at}.healthPath`, '/v1/models'),
      quotaLimits: entry.limits
    })
  })
}

/**
 * Build the registry consumed by the API and the workspace launcher.
 * `localAiUrl` is kept for compatibility with older callers and tests that
 * only configured a single local endpoint.
 */

/**
 * Collect per-slot quota limiters from the registry. The budget receives these
 * as explicit profiles, so a slot can carry its own quota shape without a
 * second environment variable keyed by id.
 */
export function modelQuotaProfiles(models) {
  return Object.fromEntries(
    models
      .filter((model) => Array.isArray(model.quotaLimits) && model.quotaLimits.length > 0)
      .map((model) => [model.id, model.quotaLimits])
  )
}

/**
 * Resolve which local model servers the launcher should start. The result is
 * pure data so it can be tested without spawning llama-server.
 */

export function publicModelDefinition(model) {
  return {
    id: model.id,
    label: model.label,
    provider: model.provider,
    execution: model.execution,
    backend: model.backend,
    supportsLocalTools: model.supportsLocalTools ?? (model.backend === 'agy-cli' || model.backend === 'opencode-cli'),
    callable: model.callable,
    autoSelect: model.autoSelect ?? true,
    ...(model.escalationOnly ? { escalationOnly: true } : {}),
    priority: model.priority,
    ...(model.limitKind ? { limitKind: model.limitKind } : {}),
    ...(model.billingCategory
      ? {
        billingCategory: model.billingCategory,
        billingLabel: BILLING_CATEGORY_LABELS[model.billingCategory] ?? model.billingCategory
      }
      : {}),
    ...(model.minAvailableMemoryMb !== undefined
      ? { minAvailableMemoryMb: model.minAvailableMemoryMb }
      : {}),
    ...(model.notes ? { notes: model.notes } : {})
  }
}

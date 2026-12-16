import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolvePythonCommand } from './executables.js'

// Machine-local scratch space shared with scripts/env.mjs and scripts/paths.py.
export function workspaceTempDir(env = process.env) {
  const configured = env.WORKSPACE_TMP_DIR
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), 'opencode')
}

/**
 * Local model definitions. Each local model runs as its own llama.cpp server,
 * so both can be available at the same time when memory and CPU limits allow.
 */
export const LOCAL_MODEL_DEFINITIONS = Object.freeze([
  {
    id: 'local-0.5b',
    label: 'Qwen2.5-Coder 0.5B (local)',
    provider: 'local',
    execution: 'live',
    backend: 'http',
    callable: true,
    remote: false,
    resourceGated: true,
    limitKind: 'resource',
    // Archived-not-deleted (#469): explicit selection only, never auto-picked
    // for the parallel workstream (local 3B measured ~15s via aider/pi).
    autoSelect: false,
    launchKey: '0.5b',
    priority: 10,
    billingCategory: 'free',
    defaultPort: 8080,
    portEnv: 'LOCAL_AI_0_5B_PORT',
    urlEnv: 'LOCAL_AI_0_5B_URL',
    fallbackUrlEnv: 'LOCAL_AI_URL',
    modelFileEnv: 'LOCAL_AI_0_5B_MODEL',
    defaultModelFile: 'Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf',
    defaultMinAvailableMemoryMb: 1024,
    minMemoryEnv: 'LOCAL_AI_MIN_AVAILABLE_MEMORY_MB',
    timeoutEnv: 'LOCAL_AI_TIMEOUT_MS',
    defaultTimeoutMs: 120000
  },
  {
    id: 'local-1.5b',
    label: 'Qwen2.5-Coder 1.5B (local)',
    provider: 'local',
    execution: 'live',
    backend: 'http',
    callable: true,
    remote: false,
    resourceGated: true,
    limitKind: 'resource',
    autoSelect: false,
    launchKey: '1.5b',
    priority: 20,
    billingCategory: 'free',
    defaultPort: 8081,
    portEnv: 'LOCAL_AI_1_5B_PORT',
    urlEnv: 'LOCAL_AI_1_5B_URL',
    modelFileEnv: 'LOCAL_AI_1_5B_MODEL',
    defaultModelFile: 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf',
    defaultMinAvailableMemoryMb: 1792,
    minMemoryEnv: 'LOCAL_AI_1_5B_MIN_AVAILABLE_MEMORY_MB',
    timeoutEnv: 'LOCAL_AI_TIMEOUT_MS',
    defaultTimeoutMs: 120000
  }
])

const SERVERLESS_SLOTS_ENV = 'SERVERLESS_AI_SLOTS'
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Billing is metadata about how a provider charges, not permission to skip
 * quota. Every model still enforces its configured or observed rate/reset
 * limiters; a free, metered, or subscription category only changes the label.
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

function coerceBillingCategories(billingCategories) {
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

function findScopedBillingMatch(categories, id, scope) {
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

function resolveBillingCategory({ env, categories, id, scope, definition, explicit, label }) {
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
export const SERVERLESS_MODEL_DEFINITION = Object.freeze({
  id: 'serverless',
  label: 'Serverless API model',
  provider: 'serverless',
  execution: 'live',
  backend: 'http',
  callable: true,
  remote: true,
  limitKind: 'provider_model',
  priority: 9,
  urlEnv: 'SERVERLESS_AI_URL',
  apiKeyEnv: 'SERVERLESS_AI_API_KEY',
  apiModelEnv: 'SERVERLESS_AI_MODEL',
  billingEnv: 'SERVERLESS_AI_BILLING',
  billingCategory: 'payg',
  timeoutEnv: 'SERVERLESS_AI_TIMEOUT_MS',
  autoSelectEnv: 'SERVERLESS_AI_AUTO_SELECT',
  jsonModeEnv: 'SERVERLESS_AI_SUPPORTS_JSON_MODE',
  chatPathEnv: 'SERVERLESS_AI_CHAT_PATH',
  healthPathEnv: 'SERVERLESS_AI_HEALTH_PATH',
  defaultTimeoutMs: 60000,
  minAvailableMemoryMb: 0,
  notes: 'OpenAI-compatible endpoint configured by SERVERLESS_AI_URL; set SERVERLESS_AI_MODEL to the provider model slug.'
})

export const OPENCODE_PROVIDERS = Object.freeze([
  'console-google',
  'console-groq',
  'console-nvidia',
  'console-openrouter',
  'opencode'
])

/**
 * Antigravity (`agy`) separates its weekly usage into 2 distinct quota pools
 * (Gemini 4 Argon was consolidated into `gemini` on 2026-11-29):
 *   1. `gemini`         - standard Gemini 3.x / 2.5 Flash & Pro / Hydrogen models
 *   2. `claude-gpt`     - Claude Sonnet/Opus and GPT/O-series models
 */
export const AGY_QUOTA_POOLS = Object.freeze(['gemini', 'claude-gpt'])

export const AGY_POOL_DEFAULT_MODELS = Object.freeze({
  gemini: 'gemini-4-neon-medium',
  'claude-gpt': 'claude-sonnet-5-5-medium'
})

export const GEMINI_API_FREE_TIER_MODELS = Object.freeze([
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-3.5-flash-lite',
  'gemma-4-31b-it'
])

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

/**
 * Web models call the Colab/Kaggle CLIs by default. Setting an HTTP URL opts
 * the model into a faster live endpoint instead; the CLI backend is skipped.
 */
export const EXTERNAL_MODEL_DEFINITIONS = Object.freeze([
  // Archived-not-deleted remote pair (#471, llama pattern #469): retained for
  // explicit selection; autoSelect stays explicit env/URL opt-in only.
  {
    id: 'colab-3b',
    label: 'Qwen2.5-Coder 3B (Colab)',
    provider: 'colab',
    execution: 'live',
    backend: 'colab-cli',
    callable: true,
    remote: true,
    limitKind: 'compute_utilization',
    priority: 8,
    billingEnv: 'COLAB_AI_BILLING',
    billingCategory: 'free',
    urlEnv: 'COLAB_AI_URL',
    apiKeyEnv: 'COLAB_AI_API_KEY',
    timeoutEnv: 'COLAB_AI_TIMEOUT_MS',
    autoSelectEnv: 'COLAB_AI_AUTO_SELECT',
    defaultTimeoutMs: 900000,
    minAvailableMemoryMb: 0,
    notes: 'Calls a reusable Colab session through the colab CLI; set COLAB_AI_URL for a faster HTTP endpoint.'
  },
  {
    id: 'kaggle-3b',
    label: 'Qwen2.5-Coder 3B (Kaggle)',
    provider: 'kaggle',
    execution: 'batch',
    backend: 'kaggle-cli',
    callable: true,
    remote: true,
    limitKind: 'compute_utilization',
    priority: 7,
    billingEnv: 'KAGGLE_AI_BILLING',
    billingCategory: 'free',
    urlEnv: 'KAGGLE_AI_URL',
    apiKeyEnv: 'KAGGLE_AI_API_KEY',
    timeoutEnv: 'KAGGLE_AI_TIMEOUT_MS',
    autoSelectEnv: 'KAGGLE_AI_AUTO_SELECT',
    defaultTimeoutMs: 3600000,
    minAvailableMemoryMb: 0,
    notes: 'Submits a private Kaggle notebook through the kaggle CLI; set KAGGLE_AI_URL for a faster HTTP endpoint.'
  },
  {
    id: 'opencode',
    label: 'OpenCode headless',
    provider: 'opencode',
    execution: 'live',
    backend: 'opencode-cli',
    callable: true,
    remote: true,
    limitKind: 'provider_model',
    priority: 6,
    billingEnv: 'OPENCODE_AI_BILLING',
    billingCategory: 'free',
    urlEnv: 'OPENCODE_AI_URL',
    apiKeyEnv: 'OPENCODE_AI_API_KEY',
    timeoutEnv: 'OPENCODE_AI_TIMEOUT_MS',
    autoSelectEnv: 'OPENCODE_AI_AUTO_SELECT',
    defaultTimeoutMs: 300000,
    minAvailableMemoryMb: 0,
    notes: 'Runs OpenCode in headless mode across the 4+1 providers; set OPENCODE_AI_MODEL to choose a provider/model.'
  },
  {
    id: 'agy',
    label: 'Antigravity headless',
    provider: 'agy',
    execution: 'live',
    backend: 'agy-cli',
    callable: true,
    remote: true,
    limitKind: 'provider_model',
    priority: 5,
    billingEnv: 'AGY_AI_BILLING',
    billingCategory: 'free',
    urlEnv: 'AGY_AI_URL',
    apiKeyEnv: 'AGY_AI_API_KEY',
    timeoutEnv: 'AGY_AI_TIMEOUT_MS',
    autoSelectEnv: 'AGY_AI_AUTO_SELECT',
    defaultTimeoutMs: 300000,
    minAvailableMemoryMb: 0,
    notes: 'Antigravity CLI (`agy --print --output-format json`); set AGY_AI_URL to use an HTTP tunnel instead.'
  },
  {
    id: 'gemini-api',
    label: 'Gemini API CLI',
    provider: 'gemini-api',
    execution: 'live',
    backend: 'gemini-api-cli',
    callable: true,
    remote: true,
    limitKind: 'provider_model',
    priority: 4,
    billingEnv: 'GEMINI_API_BILLING',
    billingCategory: 'free',
    urlEnv: 'GEMINI_API_URL',
    timeoutEnv: 'GEMINI_API_TIMEOUT_MS',
    autoSelectEnv: 'GEMINI_API_AUTO_SELECT',
    defaultTimeoutMs: 180000,
    minAvailableMemoryMb: 0,
    notes: 'Google GenAI CLI (`gemini-api generate --stream=false --output-format json`); uses system keyring credential.'
  }
])

function readNumber(env, key, fallback) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${key} must be a non-negative number.`)
  }
  return parsed
}

function readText(env, key, fallback) {
  const value = env[key]
  return value === undefined || value === '' ? fallback : value
}

// #474 X11: OPENCODE_AI_API_KEY is canonical; OPENCODE_API_KEY is the
// contract-declared alias (scripts/env-name-aliases.v4.json). Canonical wins;
// an unset/empty canonical falls through to the alias.
const OPENCODE_API_KEY_ALIAS = 'OPENCODE_API_KEY'

function readDefinitionApiKey(env, definition) {
  if (!definition?.apiKeyEnv) return undefined
  const canonical = env[definition.apiKeyEnv]
  if (canonical) return canonical
  if (definition.apiKeyEnv === 'OPENCODE_AI_API_KEY') {
    return env[OPENCODE_API_KEY_ALIAS] || undefined
  }
  return canonical
}

function readBoolean(env, key, fallback) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase())
}

function readList(env, key, fallback = []) {
  const value = env[key]
  if (value === undefined || value === '') return fallback
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function trimUrl(url) {
  return url.replace(/\/+$/, '')
}

function resolvePort(definition, env, url) {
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

function readUrl(env, key) {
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

function createCliConfig(env) {
  const colabGpus = readList(
    env,
    'COLAB_AI_GPUS',
    [readText(env, 'COLAB_AI_GPU', 'T4')]
  )
  return {
    colab: {
      command: 'colab',
      probeArgs: ['sessions'],
      session: readText(env, 'COLAB_AI_SESSION', 'workspace-qwen'),
      auditDir: readText(env, 'COLAB_AI_AUDIT_DIR', ''),
      // `gpu` stays for compatibility; `gpus` is the ordered fallback list.
      gpu: colabGpus[0] ?? 'T4',
      gpus: colabGpus.length > 0 ? colabGpus : ['T4'],
      newRetries: readNumber(env, 'COLAB_AI_NEW_RETRIES', 1),
      retryBackoffMs: readNumber(env, 'COLAB_AI_RETRY_BACKOFF_MS', 15000),
      // The bundled server loads a 4-bit model onto `cuda:0`; a CPU runtime
      // cannot serve it, so the allocation is verified before bootstrap.
      requireGpu: readBoolean(env, 'COLAB_AI_REQUIRE_GPU', true),
      gpuProbeTimeoutMs: readNumber(env, 'COLAB_AI_GPU_PROBE_TIMEOUT_MS', 30000),
      port: readNumber(env, 'COLAB_AI_PORT', 8765),
      modelId: readText(env, 'COLAB_AI_MODEL', 'Qwen/Qwen2.5-Coder-3B-Instruct'),
      bootstrapTimeoutMs: readNumber(env, 'COLAB_AI_BOOTSTRAP_TIMEOUT_MS', 1800000)
    },
    kaggle: {
      command: 'kaggle',
      probeArgs: ['config', 'view'],
      python: readText(env, 'KAGGLE_AI_PYTHON', resolvePythonCommand({ env })),
      pollIntervalSeconds: readNumber(env, 'KAGGLE_AI_POLL_INTERVAL_SECONDS', 30),
      cancelFallback: readText(env, 'KAGGLE_AI_CANCEL_FALLBACK', 'none'),
      // In-flight kernels are recorded here so a re-queued run resumes polling
      // or downloads the completed output instead of submitting a new kernel.
      manifestDir: readText(
        env,
        'KAGGLE_AI_MANIFEST_DIR',
        path.join(workspaceTempDir(env), 'workspace-kaggle-runs')
      )
    },
    opencode: (() => {
      const model = readText(env, 'OPENCODE_AI_MODEL', 'console-groq/openai/gpt-oss-120b')
      const slash = model.indexOf('/')
      return {
        command: 'opencode',
        probeArgs: ['--version'],
        model,
        agent: readText(env, 'OPENCODE_AI_AGENT', ''),
        session: readText(env, 'OPENCODE_AI_SESSION', ''),
        provider: slash > 0 ? model.slice(0, slash) : '',
        providers: OPENCODE_PROVIDERS,
        auditDir: readText(env, 'OPENCODE_AI_AUDIT_DIR', ''),
        timeoutMs: readNumber(env, 'OPENCODE_AI_TIMEOUT_MS', 300000)
      }
    })(),
    agy: {
      command: 'agy',
      probeArgs: ['--version'],
      model: readText(env, 'AGY_AI_MODEL', 'gemini-3.8-flash-medium'),
      agent: readText(env, 'AGY_AI_AGENT', ''),
      effort: readText(env, 'AGY_AI_EFFORT', ''),
      conversation: readText(env, 'AGY_AI_CONVERSATION', ''),
      auditDir: readText(env, 'AGY_AI_AUDIT_DIR', ''),
      timeoutMs: readNumber(env, 'AGY_AI_TIMEOUT_MS', 300000)
    },
    geminiApi: {
      command: readText(env, 'GEMINI_API_COMMAND', 'gemini-api'),
      probeArgs: ['whoami'],
      model: readText(env, 'GEMINI_API_MODEL', 'gemini-3.8-flash'),
      models: readList(env, 'GEMINI_API_MODELS', [...GEMINI_API_FREE_TIER_MODELS]),
      previousInteractionId: readText(env, 'GEMINI_API_INTERACTION_ID', ''),
      auditDir: readText(env, 'GEMINI_API_AUDIT_DIR', ''),
      timeoutMs: readNumber(env, 'GEMINI_API_TIMEOUT_MS', 180000)
    }
  }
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
function createLightningModel(env, billingCategories) {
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

function createGeminiApiPaidModel(env, billingCategories) {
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

function createServerlessModel(env, billingCategories) {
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

function createServerlessSlots(env, billingCategories) {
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
export function createModelRegistry({ env = process.env, localAiUrl } = {}) {
  const cli = createCliConfig(env)
  const billingCategories = parseBillingCategories(env)
  const localModels = LOCAL_MODEL_DEFINITIONS.map((definition) => {
    const explicitPort = readNumber(env, definition.portEnv, undefined)
    const assumedPort = explicitPort ?? definition.defaultPort
    const explicitUrl = definition.urlEnv ? env[definition.urlEnv] : undefined
    const fallbackUrl = definition.fallbackUrlEnv ? env[definition.fallbackUrlEnv] : undefined
    const compatibilityUrl = definition.id === 'local-0.5b' ? localAiUrl : undefined
    const rawUrl = explicitUrl || compatibilityUrl || fallbackUrl || `http://127.0.0.1:${assumedPort}`
    const url = trimUrl(rawUrl)

    return {
      ...definition,
      execution: 'live',
      backend: 'http',
      callable: true,
      autoSelect: definition.autoSelect ?? true,
      billingCategory: resolveBillingCategory({
        env,
        categories: billingCategories,
        id: definition.id,
        definition,
        label: `AI_BILLING_CATEGORIES.${definition.id}`
      }),
      port: resolvePort(definition, env, url),
      url,
      timeoutMs: readNumber(env, definition.timeoutEnv, definition.defaultTimeoutMs),
      minAvailableMemoryMb: readNumber(
        env,
        definition.minMemoryEnv,
        definition.defaultMinAvailableMemoryMb
      )
    }
  })

  const billingOverrides = billingCategories.size > 0
    ? Object.fromEntries(billingCategories.entries())
    : null

  const externalModels = EXTERNAL_MODEL_DEFINITIONS.map((definition) => {
    const url = readUrl(env, definition.urlEnv)
    const apiKey = readDefinitionApiKey(env, definition)
    const backend = url ? 'http' : definition.backend
    const defaultScope = definition.backend === 'opencode-cli'
      ? cli.opencode.model
      : definition.backend === 'agy-cli'
        ? cli.agy.model
        : definition.backend === 'gemini-api-cli'
          ? cli.geminiApi.model
          : definition.backend === 'colab-cli'
            ? cli.colab.modelId
            : ''
    const model = {
      ...definition,
      execution: url ? 'live' : definition.execution,
      backend,
      callable: true,
      billingCategory: resolveBillingCategory({
        env,
        categories: billingCategories,
        id: definition.id,
        scope: defaultScope,
        definition,
        label: definition.billingEnv
      }),
      // CLI-backed models opt out of implicit selection so a request without
      // a model does not unexpectedly spend Colab/Kaggle quota. A configured
      // HTTP endpoint is treated like any other live endpoint.
      autoSelect: readBoolean(env, definition.autoSelectEnv, Boolean(url)),
      timeoutMs: readNumber(env, definition.timeoutEnv, definition.defaultTimeoutMs),
      minAvailableMemoryMb: definition.minAvailableMemoryMb ?? 0,
      ...(url ? { url } : {}),
      ...(apiKey ? { apiKey } : {})
    }

    if (backend === 'colab-cli') model.cli = cli.colab
    if (backend === 'kaggle-cli') model.cli = cli.kaggle
    if (backend === 'opencode-cli') model.cli = cli.opencode
    if (backend === 'agy-cli') {
      model.cli = cli.agy
      const hasWeeklyAgyEnv = Boolean(
        env.AGY_AI_MAX_REQUESTS_PER_WEEK
        || env.AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK
        || env.AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK
        || env.AGY_AI_ARGON_MAX_REQUESTS_PER_WEEK
      )
      model.quotaPools = AGY_QUOTA_POOLS
      model.quotaWindow = hasWeeklyAgyEnv || !env.AGY_AI_MAX_REQUESTS_PER_DAY ? 'week' : 'day'
    }
    if (backend === 'gemini-api-cli') {
      model.cli = cli.geminiApi
    }
    return model
  })

  const legacyServerless = createServerlessModel(env, billingCategories)
  const serverlessModels = [
    ...(legacyServerless ? [legacyServerless] : []),
    ...createServerlessSlots(env, billingCategories)
  ]
  const geminiApiPaidModel = createGeminiApiPaidModel(env, billingCategories)
  const lightningModel = createLightningModel(env, billingCategories)
  const models = [
    ...localModels,
    ...serverlessModels,
    ...(lightningModel ? [lightningModel] : []),
    ...externalModels,
    ...(geminiApiPaidModel ? [geminiApiPaidModel] : [])
  ]

  const seen = new Set()
  for (const model of models) {
    if (seen.has(model.id)) {
      throw new Error(`Model id "${model.id}" is registered more than once.`)
    }
    seen.add(model.id)
    if (billingOverrides) {
      model.billingOverrides = billingOverrides
    }
  }
  return models
}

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
export function planLocalModelLaunches({
  env = process.env,
  requested = 'all',
  homeDir = os.homedir(),
  availableMemoryMb = Infinity,
  fileExists = existsSync
} = {}) {
  const selected = requested === 'all'
    ? LOCAL_MODEL_DEFINITIONS
    : LOCAL_MODEL_DEFINITIONS.filter((definition) => definition.launchKey === requested)

  if (selected.length === 0) {
    throw new Error(`Unknown local model "${requested}". Use all, 0.5b, or 1.5b.`)
  }

  let reservedMemoryMb = 0
  const modelDir = readText(
    env,
    'LOCAL_AI_MODEL_DIR',
    path.join(homeDir, '.local', 'share', 'llama.cpp', 'models')
  )
  return selected.map((definition) => {
    const configuredUrl = (definition.urlEnv && env[definition.urlEnv])
      || (definition.fallbackUrlEnv && env[definition.fallbackUrlEnv])
    const port = resolvePort(definition, env, configuredUrl)
    const modelPath = readText(
      env,
      definition.modelFileEnv,
      path.join(modelDir, definition.defaultModelFile)
    )
    const minAvailableMemoryMb = readNumber(
      env,
      definition.minMemoryEnv,
      definition.defaultMinAvailableMemoryMb
    )
    const exists = fileExists(modelPath)
    const fits = availableMemoryMb - reservedMemoryMb >= minAvailableMemoryMb
    if (exists && fits) reservedMemoryMb += minAvailableMemoryMb

    return {
      ...definition,
      port,
      modelPath,
      minAvailableMemoryMb,
      exists,
      fits
    }
  })
}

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

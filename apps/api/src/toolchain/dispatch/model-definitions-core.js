/**
 * Pure model definition data (MPW-MODEL-DEFINITIONS-CORE-001).
 *
 * Static frozen tables only; the model registry owns env/path resolution.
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

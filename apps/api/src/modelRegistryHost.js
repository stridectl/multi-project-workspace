/**
 * Host adapter for the model registry (MPW-MODEL-REGISTRY-PORT-001).
 *
 * Owns env/path/process defaults; modelRegistry.js keeps the pure tables.
 */
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { resolvePythonCommand } from './executables.js'
import {
  createGeminiApiPaidModel,
  createLightningModel,
  createServerlessModel,
  createServerlessSlots,
  modelQuotaProfiles,
  readBoolean,
  readDefinitionApiKey,
  readNumber,
  readText,
  readUrl,
  resolveBillingCategory,
  resolvePort,
  trimUrl,
  readList,
  LOCAL_MODEL_DEFINITIONS,
  OPENCODE_PROVIDERS,
  EXTERNAL_MODEL_DEFINITIONS,
  parseBillingCategories,
  AGY_QUOTA_POOLS,
  GEMINI_API_FREE_TIER_MODELS
} from './modelRegistry.js'

export function workspaceTempDir(env = process.env) {
  const configured = env.WORKSPACE_TMP_DIR
  return configured ? path.resolve(configured) : path.join(os.tmpdir(), 'opencode')
}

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

export function createCliConfig(env) {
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

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  checkAgySyncCalibration,
  checkQuotaConfiguration,
  checkServerlessConfiguration,
  describeQuotaLimiter,
  runDoctorChecks
} from '../../../scripts/ai-doctor-checks.mjs'
import { createDatabase } from '../src/database.js'
import { resolveQuotaProfiles } from '../src/modelBudget.js'
import { createModelBudget } from '../src/modelBudgetAdapter.js'
import { modelQuotaProfiles } from '../src/modelRegistry.js'
import { createModelRegistry } from '../src/modelRegistryHost.js'

test('quota diagnostics report configured slot windows and missing limits', () => {
  const models = [
    {
      id: 'slot-a',
      label: 'Slot A',
      remote: true,
      quotaLimits: [
        { unit: 'requests', limit: 30, window: 'minute', reset: 'rolling' },
        { unit: 'tokens', limit: 6000, window: 'minute', reset: 'rolling' },
        { unit: 'requests', limit: 100, window: 'session', reset: 'fixed', hours: 5 }
      ]
    },
    { id: 'slot-b', label: 'Slot B', remote: true },
    { id: 'local', label: 'Local model', remote: false }
  ]

  const checks = checkQuotaConfiguration(models, { env: {} })

  assert.equal(checks.length, 2)
  assert.equal(checks[0].level, 'ok')
  assert.match(checks[0].message, /30 requests per rolling minute/)
  assert.match(checks[0].message, /6000 tokens per rolling minute/)
  assert.match(checks[0].message, /100 requests per 5h session/)
  assert.equal(checks[1].level, 'warn')
  assert.match(checks[1].message, /Slot B has no quota profile or daily request limit/)
})

test('quota diagnostics read legacy daily limits for every remote model', () => {
  const models = [
    { id: 'serverless', label: 'Serverless', remote: true },
    { id: 'colab-3b', label: 'Colab', remote: true },
    { id: 'kaggle-3b', label: 'Kaggle', remote: true }
  ]

  const checks = checkQuotaConfiguration(models, {
    env: {
      SERVERLESS_AI_MAX_REQUESTS_PER_DAY: '20',
      COLAB_AI_MAX_REQUESTS_PER_DAY: '10',
      KAGGLE_AI_MAX_REQUESTS_PER_DAY: '5'
    }
  })

  assert.deepEqual(checks.map((check) => check.level), ['ok', 'ok', 'ok'])
  assert.match(checks[0].message, /20 requests per fixed day \(UTC\)/)
  assert.match(checks[1].message, /10 requests per fixed day \(UTC\)/)
  assert.match(checks[2].message, /5 requests per fixed day \(UTC\)/)
})

test('quota diagnostics honor AI_QUOTA_PROFILES and describe pools', () => {
  const models = [{ id: 'slot-a', label: 'Slot A', remote: true }]
  const checks = checkQuotaConfiguration(models, {
    env: {
      AI_QUOTA_PROFILES: JSON.stringify({
        'slot-a': [{
          unit: 'tokens',
          limit: 1000,
          window: 'week',
          reset: 'fixed',
          timezone: 'America/New_York'
        }]
      })
    }
  })

  assert.equal(checks[0].level, 'ok')
  assert.match(checks[0].message, /1000 tokens per fixed week \(America\/New_York\)/)
  assert.equal(
    describeQuotaLimiter({ unit: 'compute_seconds', limit: 10, reset: 'pool' }),
    '10 compute seconds in a depleting pool'
  )
})

test('quota diagnostics name billing without treating it as unlimited', () => {
  const checks = checkQuotaConfiguration([
    {
      id: 'slot-a',
      label: 'Slot A',
      remote: true,
      billingCategory: 'subscription',
      quotaLimits: [{ unit: 'requests', limit: 5, window: 'minute', reset: 'rolling' }]
    },
    {
      id: 'slot-b',
      label: 'Slot B',
      remote: true,
      billingCategory: 'payg'
    }
  ], { env: {} })

  assert.equal(checks[0].level, 'ok')
  assert.match(checks[0].message, /5 requests per rolling minute/)
  assert.match(checks[0].message, /Billing: subscription; quotas still apply/)
  assert.equal(checks[1].level, 'warn')
  assert.match(checks[1].message, /Billing: payg; quotas still apply/)
})

test('quota diagnostics report invalid profiles as errors', () => {
  const checks = checkQuotaConfiguration([
    {
      id: 'slot-a',
      label: 'Slot A',
      remote: true,
      quotaLimits: [{ unit: 'nonsense', limit: 1 }]
    }
  ], { env: {} })

  assert.equal(checks.length, 1)
  assert.equal(checks[0].level, 'error')
  assert.equal(checks[0].area, 'quota')
  assert.match(checks[0].message, /unknown unit/)
})

test('serverless diagnostics flag incomplete slots and report wire shape', () => {
  const models = [
    {
      id: 'serverless',
      label: 'Serverless',
      provider: 'serverless',
      apiKeyEnv: 'SERVERLESS_AI_API_KEY',
      chatPath: '/v1/chat/completions',
      healthPath: '/v1/models',
      supportsJsonMode: false,
      autoSelect: false
    },
    {
      id: 'slot-a',
      label: 'Slot A',
      provider: 'serverless',
      apiModel: 'provider/model-a',
      apiKey: 'secret',
      apiKeyEnv: 'SLOT_A_KEY',
      chatPath: '/chat/completions',
      healthPath: '/models',
      supportsJsonMode: true,
      autoSelect: true
    },
    { id: 'local', label: 'Local model', provider: 'local' }
  ]

  const checks = checkServerlessConfiguration(models)
  const warnings = checks.filter((check) => check.level === 'warn')
  const oks = checks.filter((check) => check.level === 'ok')

  assert.equal(checks.length, 4)
  assert.equal(warnings.length, 2)
  assert.match(warnings[0].message, /no apiModel configured/)
  assert.match(warnings[1].message, /SERVERLESS_AI_API_KEY is not set/)
  assert.equal(oks.length, 2)
  assert.match(
    oks[0].message,
    /chat \/v1\/chat\/completions, health \/v1\/models, JSON mode prompt-enforced.*auto-select off/
  )
  assert.match(
    oks[1].message,
    /chat \/chat\/completions, health \/models, JSON mode enabled, auto-select on/
  )
})

test('serverless diagnostics warn when no key source is configured', () => {
  const checks = checkServerlessConfiguration([{
    id: 'slot-a',
    label: 'Slot A',
    provider: 'serverless',
    apiModel: 'provider/model-a',
    chatPath: '/v1/chat/completions',
    healthPath: '/v1/models',
    supportsJsonMode: false,
    autoSelect: false
  }])

  assert.equal(checks[0].level, 'warn')
  assert.match(checks[0].message, /no API key or apiKeyEnv configured/)
})

test('offline doctor runs configuration checks without probing anything', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-'))
  try {
    const probed = []
    const modelClient = {
      probe: async (model) => {
        probed.push(model.id)
        throw new Error('probe must not run in offline mode')
      }
    }

    const { checks } = await runDoctorChecks({
      env: {},
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient,
      offline: true
    })

    assert.equal(probed.length, 0)
    const areas = checks.map((check) => check.area)
    assert.ok(areas.includes('node'))
    assert.ok(areas.includes('database'))
    assert.ok(areas.includes('quota'))
    const marker = checks.find((check) => check.area === 'probing')
    assert.ok(marker, 'offline run must mark probing as skipped')
    assert.equal(marker.level, 'info')
    assert.match(marker.message, /skipped/)
    for (const area of areas) {
      assert.ok(
        !/^(local-|colab|kaggle|serverless|opencode|agy|gemini-api|ollama)/.test(area),
        `offline run reported a probe result for ${area}`
      )
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('default doctor still probes every registered model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-'))
  try {
    const probed = []
    const modelClient = {
      probe: async (model) => {
        probed.push(model.id)
        return { ok: true }
      }
    }

    const { checks } = await runDoctorChecks({
      env: {},
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient
    })

    assert.ok(probed.length > 0)
    const reachable = checks.filter((check) => /is reachable/.test(check.message))
    assert.equal(reachable.length, probed.length)
    assert.ok(!checks.some((check) => check.area === 'probing'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('doctor reports a CPU Colab runtime as an unavailable live lane', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-'))
  try {
    const probed = []
    const modelClient = {
      probe: async (model) => {
        probed.push(model.id)
        if (model.backend === 'colab-cli') {
          return {
            ok: true,
            sessionState: 'present',
            accelerator: { hardware: 'CPU', variant: 'DEFAULT', gpu: false }
          }
        }
        return { ok: true }
      }
    }

    const { checks } = await runDoctorChecks({
      env: {},
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient
    })

    const colab = checks.find((check) => check.area === 'colab-3b')
    assert.ok(colab)
    assert.equal(colab.level, 'warn')
    assert.match(colab.message, /CPU \(DEFAULT\)/)
    assert.match(colab.message, /cannot start until Colab grants a GPU/)

    const eligible = checks.filter(
      (check) => check.area === 'lanes' && check.level === 'info'
    )
    assert.equal(eligible.length, 1)
    assert.match(eligible[0].message, /kaggle-3b \(batch\)/)
    assert.doesNotMatch(eligible[0].message, /colab-3b/)

    const blocked = checks.filter(
      (check) => check.area === 'lanes' && check.level === 'warn'
    )
    assert.equal(blocked.length, 1)
    assert.match(blocked[0].message, /colab-3b \(needs a GPU\)/)
    assert.ok(probed.includes('colab-3b'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('doctor reports a GPU Colab runtime as an eligible lane', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-'))
  try {
    const modelClient = {
      probe: async (model) => {
        if (model.backend === 'colab-cli') {
          return {
            ok: true,
            sessionState: 'present',
            accelerator: { hardware: 'T4', variant: 'GPU', gpu: true }
          }
        }
        return { ok: true }
      }
    }

    const { checks } = await runDoctorChecks({
      env: {},
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient
    })

    const colab = checks.find((check) => check.area === 'colab-3b')
    assert.equal(colab.level, 'ok')
    assert.match(colab.message, /T4/)
    const eligible = checks.find(
      (check) => check.area === 'lanes' && check.level === 'info'
    )
    assert.match(eligible.message, /colab-3b \(live\)/)
    assert.ok(
      !checks.some((check) => check.area === 'lanes' && check.level === 'warn')
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('doctor skips probing serverless slots without credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-'))
  try {
    const probed = []
    const modelClient = {
      probe: async (model) => {
        probed.push(model.id)
        return { ok: true }
      }
    }

    const { checks } = await runDoctorChecks({
      env: {
        SERVERLESS_AI_SLOTS: JSON.stringify([{
          id: 'keyless',
          label: 'Keyless slot',
          url: 'https://example.invalid/openai',
          apiModel: 'provider/model',
          apiKeyEnv: 'KEYLESS_SLOT_KEY'
        }])
      },
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient
    })

    assert.ok(!probed.includes('keyless'), 'a slot without a key must not be probed')
    const skipped = checks.find((check) => check.area === 'keyless')
    assert.ok(skipped, 'the skipped slot must be reported')
    assert.equal(skipped.level, 'info')
    assert.match(skipped.message, /KEYLESS_SLOT_KEY is not set/)
    assert.ok(!checks.some((check) => check.area === 'keyless' && check.level === 'error'))
    assert.ok(checks.some(
      (check) => check.area === 'serverless' && /no API key/.test(check.message)
    ))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the doctor CLI skips probing in offline mode', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-cli-'))
  try {
    const doctorPath = fileURLToPath(new URL('../../../scripts/ai-doctor.mjs', import.meta.url))
    const output = await new Promise((resolvePromise, reject) => {
      execFile(
        process.execPath,
        [doctorPath, '--offline', '--json'],
        {
          cwd: process.cwd(),
          env: { ...process.env, HOME: directory, PATH: directory, DATABASE_PATH: join(directory, 'doctor.sqlite') }
        },
        (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}: ${stderr}`))
          else resolvePromise(stdout)
        }
      )
    })

    const parsed = JSON.parse(output)
    assert.equal(parsed.probing, 'skipped')
    assert.equal(parsed.summary.errors, 0)
    assert.ok(parsed.checks.some((check) => check.area === 'probing'))
    for (const check of parsed.checks) {
      assert.ok(
        !/reachable|unavailable|was not probed/.test(check.message),
        `offline CLI reported a probe result for ${check.area}`
      )
    }
    assert.ok(!parsed.checks.some(
      (check) => /^(local-|colab-|kaggle-|groq$|opencode$|agy$|gemini-api$)/.test(check.area)
    ))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('doctor reports gemini-api keyring failure and America/Los_Angeles quota configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-doctor-gemini-api-'))
  try {
    const modelClient = {
      probe: async (model) => {
        if (model.backend === 'gemini-api-cli') {
          return {
            ok: false,
            error: 'The gemini-api CLI does not have a [keyring] API key configured (run `gemini-api configure`).'
          }
        }
        return { ok: true }
      }
    }

    const { checks } = await runDoctorChecks({
      env: {
        GEMINI_API_MAX_REQUESTS_PER_DAY: '50',
        GEMINI_API_TIMEZONE: 'America/Los_Angeles'
      },
      databasePath: join(directory, 'doctor.sqlite'),
      modelClient
    })

    const quotaCheck = checks.find((check) => check.area === 'quota' && /Gemini API CLI/.test(check.message))
    assert.ok(quotaCheck)
    assert.equal(quotaCheck.level, 'ok')
    assert.match(quotaCheck.message, /50 requests per fixed day \(America\/Los_Angeles\)/)

    const probeCheck = checks.find((check) => check.area === 'gemini-api')
    assert.ok(probeCheck)
    assert.equal(probeCheck.level, 'error')
    assert.match(probeCheck.message, /\[keyring\]/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('describeQuotaLimiter formats usd_micros depleting spend pools in USD', () => {
  assert.equal(
    describeQuotaLimiter({ unit: 'usd_micros', limit: 4_000_000, reset: 'pool' }),
    '$4.00 USD in a depleting pool'
  )
})

test('doctor flags repo-internal or loose-permission GEMINI_API_PAID_CONFIG_HOME and accepts 0700/0600 external config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-doctor-paid-home-'))
  try {
    const insideRepo = await runDoctorChecks({
      offline: true,
      databasePath: join(dir, 'doctor.sqlite'),
      env: {
        GEMINI_API_PAID_CONFIG_HOME: '.gemini-paid-secret',
        GEMINI_API_PAID_PREPAY_BALANCE_USD: '5'
      }
    })
    const repoError = insideRepo.checks.find(
      (check) => check.area === 'safety' && check.level === 'error'
    )
    assert.ok(repoError)
    assert.match(repoError.message, /inside the workspace repository/)

    const paidHome = join(dir, 'paid-home')
    const configDir = join(paidHome, '.config', 'gemini-api')
    const configFile = join(configDir, 'config.yaml')
    await mkdir(configDir, { recursive: true })
    await writeFile(configFile, 'api-key: dummy\n')
    await chmod(paidHome, 0o755)
    await chmod(configFile, 0o644)

    const loose = await runDoctorChecks({
      offline: true,
      databasePath: join(dir, 'doctor.sqlite'),
      env: {
        GEMINI_API_PAID_CONFIG_HOME: paidHome,
        GEMINI_API_PAID_PREPAY_BALANCE_USD: '5'
      }
    })
    const warnings = loose.checks.filter((check) => check.area === 'safety' && check.level === 'warn')
    assert.equal(warnings.length, 2)
    assert.match(warnings[0].message, /chmod 700/)
    assert.match(warnings[1].message, /chmod 600/)

    await chmod(paidHome, 0o700)
    await chmod(configFile, 0o600)
    const tight = await runDoctorChecks({
      offline: true,
      databasePath: join(dir, 'doctor.sqlite'),
      env: {
        GEMINI_API_PAID_CONFIG_HOME: paidHome,
        GEMINI_API_PAID_PREPAY_BALANCE_USD: '5'
      }
    })
    const tightSafety = tight.checks.filter((check) => check.area === 'safety')
    assert.equal(tightSafety.some((check) => check.level === 'error' || check.level === 'warn'), false)
    assert.ok(tightSafety.some((check) => check.level === 'ok' && /private permissions/.test(check.message)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('doctor warns when a synced AGY 5h or weekly window has expired and passes when current', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doctor-sync-audit-'))
  try {
    const binDir = join(dir, 'bin')
    await mkdir(binDir)
    const agyCommand = join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(agyCommand, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n')
    if (process.platform !== 'win32') await chmod(agyCommand, 0o755)

    const dbPath = join(dir, 'doctor.sqlite')
    const agyEnv = {
      PATH: binDir,
      AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '100',
      AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '500'
    }
    const models = createModelRegistry({ env: agyEnv })
    const profiles = resolveQuotaProfiles({ env: agyEnv, profiles: modelQuotaProfiles(models) })
    let clockMs = Date.parse('2026-11-14T12:00:00Z')
    const db = createDatabase(dbPath)
    try {
      const budget = createModelBudget({ repository: db, profiles, now: () => clockMs })
      budget.syncPoolState('agy', {
        scope: 'gemini-3.8-flash-medium',
        weeklyRemainingPercent: 80,
        weeklyResetSeconds: 150 * 3600,
        sessionRemainingPercent: 60,
        sessionResetSeconds: 15 * 60
      })
    } finally {
      db.close()
    }

    const freshChecks = checkAgySyncCalibration(models, {
      env: agyEnv,
      databasePath: dbPath,
      now: () => clockMs + 5 * 60_000
    })
    assert.equal(freshChecks.length, 1)
    assert.equal(freshChecks[0].level, 'ok')
    assert.match(freshChecks[0].message, /AGY quota calibration is current/)

    const expiredChecks = checkAgySyncCalibration(models, {
      env: agyEnv,
      databasePath: dbPath,
      now: () => clockMs + 20 * 60_000
    })
    assert.equal(expiredChecks.length, 1)
    assert.equal(expiredChecks[0].level, 'warn')
    assert.equal(expiredChecks[0].area, 'quota')
    assert.match(expiredChecks[0].message, /agy@gemini: synced 5h window reset timer elapsed/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

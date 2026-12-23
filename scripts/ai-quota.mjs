#!/usr/bin/env node
// Objective: Inspect live dual-window (5-hour session + weekly) AI quota headroom and calibrate SQLite quota ledgers from authoritative account usage.
// Requirements: Support status, recommend, and sync subcommands; parse duration strings like 163h 15m or 15m; persist calibrated buckets without making network/model calls; support --json and --database.
// Decisions: Delegate quota state calculations and persistence to createModelBudget and syncPoolState so CLI reporting matches runtime routing; compute role recommendations dynamically from elapsed week vs remaining capacity and harvestable 5-hour session windows.
// Relevant Files: scripts/ai-quota.mjs, scripts/workspace-cli.mjs, apps/api/src/modelBudget.js, apps/api/src/modelRegistry.js, apps/api/src/providerQuota.js, .env.example
// Important Context: User file. Implements ./workspace ai quota [status|sync|recommend].
// Work State: Completed: Initial implementation of 5-hour + weekly quota inspection and calibration CLI; Active: None; Blocked: None; Next Move: Maintain as needed.
import { resolve } from 'node:path'
import {
  formatDuration,
  parseDurationSeconds,
  parsePercent,
  summarizePool,
} from './ai-quota-core.mjs'

export {
  formatDuration,
  parseDurationSeconds,
  parsePercent,
  summarizePool,
} from './ai-quota-core.mjs'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'
import { collectSyncAuditWarnings } from '../apps/api/src/modelBudget.js'
import { createModelBudget } from '../apps/api/src/modelBudgetAdapter.js'
import { AGY_POOL_DEFAULT_MODELS, AGY_QUOTA_POOLS, GEMINI_API_FREE_TIER_MODELS, hasExplicitGeminiApiPaidConfig, modelQuotaProfiles } from '../apps/api/src/modelRegistry.js'
import { createModelRegistry } from '../apps/api/src/modelRegistryHost.js'
import { loadWorkspaceEnv, resolveDatabasePath, ROOT_DIR } from './env.mjs'

loadWorkspaceEnv()

const VALUE_OPTIONS = new Set([
  '--database',
  '--gemini-weekly',
  '--gemini-weekly-reset',
  '--gemini-5h',
  '--gemini-5h-reset',
  '--claude-gpt-weekly',
  '--claude-gpt-weekly-reset',
  '--claude-gpt-5h',
  '--claude-gpt-5h-reset',
  '--argon-weekly',
  '--argon-weekly-reset',
  '--argon-5h',
  '--argon-5h-reset',
  '--paid-usd-spent',
  '--paid-tokens-used'
])

const FLAG_OPTIONS = new Set(['--reset-paid-pool', '--json', '--help', '-h'])

export function parseCliArgs(argv) {
  const options = {}
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (FLAG_OPTIONS.has(token)) {
      options[token] = true
      continue
    }
    const eqIndex = token.indexOf('=')
    if (eqIndex > 0) {
      const flag = token.slice(0, eqIndex)
      if (VALUE_OPTIONS.has(flag)) {
        options[flag] = token.slice(eqIndex + 1)
        continue
      }
    }
    if (VALUE_OPTIONS.has(token)) {
      if (index + 1 >= argv.length) throw new Error(`Option ${token} requires a value.`)
      options[token] = argv[index + 1]
      index += 1
      continue
    }
    if (token.startsWith('-')) throw new Error(`Unknown option: ${token}`)
    positionals.push(token)
  }
  return { options, positionals }
}

function usageText() {
  return [
    'Usage:',
    '  ./workspace ai quota status [--database PATH] [--json]',
    '  ./workspace ai quota audit [--database PATH] [--json]',
    '  ./workspace ai quota recommend [--database PATH] [--json]',
    '  ./workspace ai quota sync [pool options] [--database PATH] [--json]',
    '',
    'Sync options (durations accept formats like "15m", "163h 15m", "138h36m"):',
    '  --gemini-weekly <0-100>       --gemini-weekly-reset <duration>',
    '  --gemini-5h <0-100>           --gemini-5h-reset <duration>',
    '  --claude-gpt-weekly <0-100>   --claude-gpt-weekly-reset <duration>',
    '  --claude-gpt-5h <0-100>       --claude-gpt-5h-reset <duration>',
    '  --argon-weekly <0-100>        --argon-weekly-reset <duration>   (deprecated: alias of --gemini-*)',
    '  --argon-5h <0-100>            --argon-5h-reset <duration>',
    '  --reset-paid-pool             Reset gemini-api-paid prepay USD/token pool counters to 0',
    '  --paid-usd-spent <usd>        Set cumulative gemini-api-paid USD spend in SQLite',
    '  --paid-tokens-used <count>    Set cumulative gemini-api-paid token spend in SQLite'
  ].join('\n')
}

export function hasExplicitConsoleGoogleConfig(env = process.env) {
  return Boolean(
    env.OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY
    || env.OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_MINUTE
    || env.OPENCODE_AI_GOOGLE_MAX_TOKENS_PER_MINUTE
    || String(env.OPENCODE_AI_MODEL ?? '').startsWith('console-google/')
    || String(env.AI_QUOTA_PROFILES ?? '').includes('console-google')
  )
}

export function buildQuotaReport(budget, env = process.env) {
  const agyPools = [
    summarizePool(budget, 'agy', AGY_POOL_DEFAULT_MODELS.gemini, 'AGY Gemini (Hydrogen / 3.8 Flash / Argon)'),
    summarizePool(budget, 'agy', AGY_POOL_DEFAULT_MODELS['claude-gpt'], 'AGY Claude & GPT-OSS')
  ]
  const configuredGeminiModels = typeof env.GEMINI_API_MODELS === 'string' && env.GEMINI_API_MODELS.trim()
    ? env.GEMINI_API_MODELS.split(',').map((entry) => entry.trim()).filter(Boolean)
    : [...GEMINI_API_FREE_TIER_MODELS]
  const geminiApiModels = configuredGeminiModels.map((scope) =>
    summarizePool(budget, 'gemini-api', scope, `gemini-api@${scope}`)
  )
  const showConsoleGoogle = hasExplicitConsoleGoogleConfig(env)
  const opencodeGoogle = showConsoleGoogle
    ? (budget.snapshot('opencode', 'console-google/gemini-3.8-flash') ?? null)
    : null
  const showGeminiApiPaid = hasExplicitGeminiApiPaidConfig(env)
  const activeGeminiApiPaidModel = env.GEMINI_API_PAID_MODEL?.trim() || 'gemini-4-argon'
  const geminiApiPaid = showGeminiApiPaid
    ? summarizePool(
      budget,
      'gemini-api-paid',
      activeGeminiApiPaidModel,
      `Gemini API Paid Prepay (escalation-only, active=${activeGeminiApiPaidModel})`
    )
    : null
  const activeGeminiApiModel = env.GEMINI_API_MODEL?.trim() || configuredGeminiModels[0] || 'gemini-3.8-flash'
  const otherBackends = [
    summarizePool(budget, 'opencode', undefined, 'OpenCode headless (4+1 daily/RPM pools)'),
    summarizePool(budget, 'gemini-api', activeGeminiApiModel, `Gemini API CLI (keyring, active=${activeGeminiApiModel}, PT reset)`),
    ...(showConsoleGoogle
      ? [summarizePool(budget, 'opencode', 'console-google/gemini-3.8-flash', 'OpenCode console-google (GCP project API key, PT reset)')]
      : []),
    summarizePool(budget, 'colab-3b', undefined, 'Colab 3B (12h GPU session + daily)'),
    summarizePool(budget, 'kaggle-3b', undefined, 'Kaggle 3B (weekly batch compute)')
  ].filter((entry) => entry.configured)

  const agyWorkerCandidates = agyPools
    .map((entry, index) => ({
      pool: AGY_QUOTA_POOLS[index],
      defaultModel: AGY_POOL_DEFAULT_MODELS[AGY_QUOTA_POOLS[index]],
      entry
    }))
    .filter(({ entry }) => entry.ok && !entry.aheadOfPace)
    .sort((a, b) => Number(b.entry.harvestableSession) - Number(a.entry.harvestableSession))

  const recommendedAgyArgs = agyWorkerCandidates.map(({ defaultModel }) => defaultModel)
  const healthyGeminiApi = geminiApiModels.filter((entry) => entry.configured && entry.ok)
  const agyArg = recommendedAgyArgs.length > 0
    ? `--agy-models ${recommendedAgyArgs.join(',')}`
    : ''
  const geminiApiArg = healthyGeminiApi.length > 0
    ? `--gemini-api-models ${healthyGeminiApi.map((entry) => entry.target.replace(/^gemini-api@/, '')).join(',')}`
    : ''
  const suggestedSwarmCommand = (agyArg || geminiApiArg)
    ? `./workspace ai swarm run "<objective>" ${[agyArg, geminiApiArg].filter(Boolean).join(' ')}`
    : './workspace ai swarm run "<objective>" --opencode-models opencode/deepseek-v4.1-flash-free,opencode/glm-5.3-flash-free'

  const agyTargets = AGY_QUOTA_POOLS.map((pool, index) => ({
    id: 'agy',
    scope: AGY_POOL_DEFAULT_MODELS[pool],
    target: agyPools[index]?.target ?? `agy@${pool}`,
    label: agyPools[index]?.label ?? pool
  }))
  const driftAudit = collectSyncAuditWarnings(budget, agyTargets, {
    includeUncalibrated: true,
    formatAge: formatDuration
  })

  return {
    agyPools,
    geminiApiModels,
    ...(geminiApiPaid ? { geminiApiPaid } : {}),
    otherBackends,
    opencodeGoogle,
    driftAudit,
    strategy: {
      workerPrimary: agyPools.find((entry) => entry.target.includes('gemini-3.8') || entry.target.includes('hydrogen'))?.ok
        ? AGY_POOL_DEFAULT_MODELS.gemini
        : (healthyGeminiApi[0]?.target ?? 'opencode/deepseek-v4.1-flash-free'),
      reviewerPrimary: agyPools.find((entry) => entry.target.includes('claude'))?.ok
        ? AGY_POOL_DEFAULT_MODELS['claude-gpt']
        : null,
      conservePools: agyPools.filter((entry) => entry.aheadOfPace).map((entry) => entry.target),
      suggestedSwarmCommand
    }
  }
}

function printQuotaReport(report) {
  console.log('Antigravity (agy) Dual-Window Quota Status:')
  for (const pool of report.agyPools) {
    const statusTag = !pool.ok
      ? 'BLOCKED'
      : pool.aheadOfPace
        ? 'CONSERVE'
        : pool.behindPace
          ? 'HARVEST'
          : 'ON PACE'
    console.log(`\n  [${statusTag}] ${pool.label}`)
    if (!pool.configured) {
      console.log('    Not configured in .env (set AGY_AI_*_MAX_REQUESTS_PER_WEEK / _PER_5H).')
    }
    if (pool.weekly) {
      console.log(
        `    Weekly:  ${pool.weekly.remainingPct}% remaining (${pool.weekly.limit - pool.weekly.used}/${pool.weekly.limit} left, ` +
        `week elapsed=${pool.weekly.elapsedPct}%, resets in ${pool.weekly.resetsIn})`
      )
    }
    if (pool.session5h) {
      console.log(
        `    5-Hour:  ${pool.session5h.remainingPct}% remaining (${pool.session5h.limit - pool.session5h.used}/${pool.session5h.limit} left, ` +
        `refreshes in ${pool.session5h.resetsIn})`
      )
    }
    if (pool.syncAudit) {
      const age = pool.syncAudit.syncAgeSeconds !== undefined
        ? `${formatDuration(pool.syncAudit.syncAgeSeconds)} ago`
        : 'previously'
      const state = (pool.syncAudit.syncedWeekResetExpired || pool.syncAudit.syncedSessionResetExpired)
        ? 'EXPIRED RESET — run `./workspace ai quota sync`'
        : pool.syncAudit.staleCalibration
          ? 'STALE (>24h) — consider `./workspace ai quota sync`'
          : 'fresh'
      console.log(`    Calibration: synced ${age} (${state})`)
    }
    console.log(`    Strategy: ${pool.roleAdvice}`)
  }

  const configuredGeminiApi = (report.geminiApiModels ?? []).filter((entry) => entry.configured || entry.daily)
  if (configuredGeminiApi.length > 0) {
    console.log('\nGemini API CLI (gemini-api:gcp-project, keyring-backed, Midnight PT Reset):')
    for (const entry of configuredGeminiApi) {
      const tag = entry.ok ? 'READY' : 'BLOCKED'
      if (entry.daily) {
        const suffix = entry.daily.resetsIn ? `, resets in ${entry.daily.resetsIn}` : ''
        console.log(
          `  [${tag}] ${entry.target}: daily=${entry.daily.remainingPct}% ` +
          `(${entry.daily.limit - entry.daily.used}/${entry.daily.limit}${suffix})`
        )
      } else {
        console.log(`  [${tag}] ${entry.target}: ${entry.roleAdvice}`)
      }
    }
  }

  const paid = report.geminiApiPaid
  if (paid && (paid.configured || paid.usdPool || paid.tokenPool || paid.daily)) {
    const tag = paid.ok ? 'ESCALATION ONLY' : 'BLOCKED'
    const parts = []
    if (paid.usdPool) {
      parts.push(`USD spent=$${paid.usdPool.usedUsd.toFixed(2)}/$${paid.usdPool.limitUsd.toFixed(2)}`)
    }
    if (paid.tokenPool) {
      parts.push(`tokens used=${paid.tokenPool.used}/${paid.tokenPool.limit}`)
    }
    if (paid.daily) {
      const suffix = paid.daily.resetsIn ? `, resets in ${paid.daily.resetsIn}` : ''
      parts.push(
        `daily=${paid.daily.remainingPct}% (${paid.daily.limit - paid.daily.used}/${paid.daily.limit}${suffix})`
      )
    }
    console.log('\nGemini API Paid CLI (gemini-api-paid:gcp-project, Escalation-Only Prepay Firewall):')
    console.log(`  [${tag}] ${paid.target}: ${parts.join(', ') || paid.roleAdvice}`)
  }

  if (report.otherBackends.length > 0) {
    console.log('\nOther Configured Backends:')
    for (const entry of report.otherBackends) {
      const parts = []
      if (entry.session5h) parts.push(`session=${entry.session5h.remainingPct}%`)
      if (entry.daily) {
        const suffix = entry.daily.resetsIn ? `, resets in ${entry.daily.resetsIn}` : ''
        parts.push(`daily=${entry.daily.remainingPct}% (${entry.daily.limit - entry.daily.used}/${entry.daily.limit}${suffix})`)
      }
      if (entry.weekly) parts.push(`weekly=${entry.weekly.remainingPct}%`)
      console.log(`  - ${entry.label}: ${parts.join(', ') || 'ready'}`)
    }
  }

  console.log('\nRecommended Swarm Dispatch:')
  console.log(`  ${report.strategy.suggestedSwarmCommand}`)
  printDriftAudit(report)
}

function printDriftAudit(report) {
  const audit = report.driftAudit
  if (!audit) return
  console.log('\nQuota Drift & Reset Audit:')
  if (!audit.needsSync) {
    console.log('  [OK] All configured AGY weekly/5h calibrations are current.')
    return
  }
  for (const warning of audit.warnings) {
    console.log(`  [SYNC NEEDED] ${warning}`)
  }
}

function main() {
  const argv = process.argv.slice(2)
  const subcommand = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status'
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv
  const { options } = parseCliArgs(rest)

  if (options['--help'] || options['-h']) {
    console.log(usageText())
    return
  }

  if (!['status', 'audit', 'sync', 'recommend'].includes(subcommand)) {
    throw new Error(`Unknown ai quota subcommand "${subcommand}". Use status, audit, sync, or recommend.`)
  }

  const dbPath = resolveDatabasePath({ explicitPath: options['--database'], rootDir: ROOT_DIR })
  const database = createDatabase(dbPath)
  try {
    const models = createModelRegistry({ env: process.env })
    const budget = createModelBudget({
      env: process.env,
      repository: database,
      profiles: modelQuotaProfiles(models)
    })

    if (subcommand === 'sync') {
      for (const suffix of ['weekly', 'weekly-reset', '5h', '5h-reset']) {
        const old = options[`--argon-${suffix}`]
        if (old !== undefined) {
          console.error('--argon-* is deprecated: Argon shares the gemini pool; use --gemini-*')
          if (options[`--gemini-${suffix}`] === undefined) options[`--gemini-${suffix}`] = old
        }
      }
      const syncSpecs = [
        {
          scope: AGY_POOL_DEFAULT_MODELS.gemini,
          weeklyRemainingPercent: parsePercent(options['--gemini-weekly'], '--gemini-weekly'),
          weeklyResetSeconds: parseDurationSeconds(options['--gemini-weekly-reset']),
          sessionRemainingPercent: parsePercent(options['--gemini-5h'], '--gemini-5h'),
          sessionResetSeconds: parseDurationSeconds(options['--gemini-5h-reset'])
        },
        {
          scope: AGY_POOL_DEFAULT_MODELS['claude-gpt'],
          weeklyRemainingPercent: parsePercent(options['--claude-gpt-weekly'], '--claude-gpt-weekly'),
          weeklyResetSeconds: parseDurationSeconds(options['--claude-gpt-weekly-reset']),
          sessionRemainingPercent: parsePercent(options['--claude-gpt-5h'], '--claude-gpt-5h'),
          sessionResetSeconds: parseDurationSeconds(options['--claude-gpt-5h-reset'])
        }
      ]
      for (const spec of syncSpecs) {
        const hasValues = spec.weeklyRemainingPercent !== undefined
          || spec.weeklyResetSeconds !== undefined
          || spec.sessionRemainingPercent !== undefined
          || spec.sessionResetSeconds !== undefined
        if (!hasValues) continue
        budget.syncPoolState('agy', spec)
      }

      const syncPaidPool = options['--reset-paid-pool']
        || options['--paid-usd-spent'] !== undefined
        || options['--paid-tokens-used'] !== undefined
      if (syncPaidPool) {
        const parseNonNegative = (raw, flag) => {
          if (raw === undefined) return undefined
          const num = Number(raw)
          if (!Number.isFinite(num) || num < 0) {
            throw new Error(`${flag} must be a non-negative number.`)
          }
          return num
        }
        budget.syncPoolState('gemini-api-paid', {
          scope: process.env.GEMINI_API_PAID_MODEL?.trim() || 'gemini-4-argon',
          resetPool: Boolean(options['--reset-paid-pool']),
          poolUsdSpent: parseNonNegative(options['--paid-usd-spent'], '--paid-usd-spent'),
          poolTokensUsed: parseNonNegative(options['--paid-tokens-used'], '--paid-tokens-used')
        })
      }
    }

    const report = buildQuotaReport(budget)
    if (subcommand === 'audit') {
      if (options['--json']) {
        console.log(JSON.stringify({ driftAudit: report.driftAudit, strategy: report.strategy }, null, 2))
      } else {
        printDriftAudit(report)
        console.log('\nRecommended Swarm Dispatch:')
        console.log(`  ${report.strategy.suggestedSwarmCommand}`)
      }
      return
    }
    if (options['--json']) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      printQuotaReport(report)
    }
  } finally {
    database.close()
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

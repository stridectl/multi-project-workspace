// Objective: Pure AI-quota algebra - duration/percent parsing, duration formatting and per-pool summaries.
// Requirements: Zero host I/O. Raw strings, budgets and ids are values; the adapter owns the database and printing.
// Relevant Files: scripts/ai-quota.mjs (adapter), scripts/ai-quota-core.mjs
// Important Context: Extracted from the user file ai-quota.mjs without behavior change.

export function parseDurationSeconds(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const text = String(raw).trim().toLowerCase()
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text))

  let totalSeconds = 0
  let matched = false
  const regex = /(\d+(?:\.\d+)?)\s*(d|h|m|s)/g
  let match
  while ((match = regex.exec(text)) !== null) {
    matched = true
    const value = Number(match[1])
    const unit = match[2]
    if (unit === 'd') totalSeconds += value * 86400
    else if (unit === 'h') totalSeconds += value * 3600
    else if (unit === 'm') totalSeconds += value * 60
    else if (unit === 's') totalSeconds += value
  }
  if (!matched) {
    throw new Error(`Invalid duration "${raw}". Use formats like "15m", "163h 15m", or "900s".`)
  }
  return Math.round(totalSeconds)
}

export function parsePercent(raw, flag) {
  if (raw === undefined) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error(`${flag} must be a percentage between 0 and 100.`)
  }
  return num
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'ready'
  const rounded = Math.round(seconds)
  const hours = Math.floor(rounded / 3600)
  const minutes = Math.floor((rounded % 3600) / 60)
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return `${rounded}s`
}

export function summarizePool(budget, id, scope, label) {
  const hr = budget.headroom(id, scope)
  const snap = hr.budget ?? {}
  const limiters = snap.limiters ?? []
  const retryAfter = hr.retryAfter
  const weekLimiter = limiters.find((entry) => entry.window === 'week' && entry.unit === 'requests')
    ?? limiters.find((entry) => entry.window === 'week')
  const sessionLimiter = limiters.find((entry) => entry.window === 'session' && entry.unit === 'requests')
    ?? limiters.find((entry) => entry.window === 'session')
  const dayLimiter = limiters.find((entry) => entry.window === 'day' && !entry.observed)
  const usdPoolLimiter = limiters.find((entry) => entry.unit === 'usd_micros')
  const tokenPoolLimiter = limiters.find((entry) => entry.unit === 'tokens' && entry.reset === 'pool')

  const weeklyRemainingPct = weekLimiter && weekLimiter.limit > 0
    ? Number(((weekLimiter.remaining / weekLimiter.limit) * 100).toFixed(2))
    : null
  const sessionRemainingPct = sessionLimiter && sessionLimiter.limit > 0
    ? Number(((sessionLimiter.remaining / sessionLimiter.limit) * 100).toFixed(2))
    : null
  const dailyRemainingPct = dayLimiter && dayLimiter.limit > 0
    ? Number(((dayLimiter.remaining / dayLimiter.limit) * 100).toFixed(2))
    : null

  const aheadOfPace = Boolean(hr.pacing?.aheadOfPace)
  const elapsedPct = hr.pacing ? Number((hr.pacing.elapsedFraction * 100).toFixed(1)) : null
  const behindPace = Boolean(
    hr.pacing && weeklyRemainingPct !== null && (100 - weeklyRemainingPct) + 10 < elapsedPct
  )
  const harvestableSession = Boolean(hr.harvestableSession)

  let roleAdvice = 'Available'
  if (!hr.ok) {
    roleAdvice = `Blocked (${formatDuration(hr.retryAfter)})`
  } else if (id === 'agy') {
    if (aheadOfPace) {
      roleAdvice = 'CONSERVE — ahead of weekly pace; reserve for complex blockers'
    } else if (scope === 'claude-gpt' && (behindPace || harvestableSession)) {
      roleAdvice = 'PRIMARY REVIEWER & COMPLEX CODING — harvest idle 5h + weekly surplus'
    } else if (scope === 'gemini' && harvestableSession) {
      roleAdvice = 'PRIMARY SWARM WORKERS — burn 5h window before next refill'
    } else if (harvestableSession) {
      roleAdvice = 'HARVEST 5H WINDOW — renewable capacity available'
    } else {
      roleAdvice = 'ON PACE — steady background worker usage'
    }
  }

  return {
    target: scope ? `${id}@${scope}` : id,
    label,
    ok: hr.ok,
    configured: hr.configured,
    aheadOfPace,
    behindPace,
    harvestableSession,
    pacedHeadroom: Number((hr.pacedHeadroom ?? 1).toFixed(3)),
    ...(hr.syncAudit ? { syncAudit: hr.syncAudit } : {}),
    ...(weekLimiter
      ? {
        weekly: {
          remainingPct: weeklyRemainingPct,
          used: weekLimiter.used,
          limit: weekLimiter.limit,
          elapsedPct,
          resetsIn: formatDuration(hr.pacing?.resetsInSeconds ?? weekLimiter.resetsInSeconds),
          resetsInSeconds: hr.pacing?.resetsInSeconds ?? weekLimiter.resetsInSeconds
        }
      }
      : {}),
    ...(sessionLimiter
      ? {
        session5h: {
          remainingPct: sessionRemainingPct,
          used: sessionLimiter.used,
          limit: sessionLimiter.limit,
          resetsIn: formatDuration(hr.sessionWindow?.resetsInSeconds ?? sessionLimiter.resetsInSeconds),
          resetsInSeconds: hr.sessionWindow?.resetsInSeconds ?? sessionLimiter.resetsInSeconds
        }
      }
      : {}),
    ...(dayLimiter
      ? {
        daily: {
          remainingPct: dailyRemainingPct,
          used: dayLimiter.used,
          limit: dayLimiter.limit,
          ...(dayLimiter.resetsInSeconds > 0
            ? {
              resetsIn: formatDuration(dayLimiter.resetsInSeconds),
              resetsInSeconds: dayLimiter.resetsInSeconds
            }
            : {})
        }
      }
      : {}),
    ...(usdPoolLimiter
      ? {
        usdPool: {
          usedUsd: usdPoolLimiter.usedUsd ?? Number((usdPoolLimiter.used / 1_000_000).toFixed(6)),
          limitUsd: usdPoolLimiter.limitUsd ?? Number((usdPoolLimiter.limit / 1_000_000).toFixed(6)),
          remainingUsd: usdPoolLimiter.remainingUsd ?? Number((usdPoolLimiter.remaining / 1_000_000).toFixed(6)),
          remainingPct: usdPoolLimiter.limit > 0
            ? Number(((usdPoolLimiter.remaining / usdPoolLimiter.limit) * 100).toFixed(2))
            : null
        }
      }
      : {}),
    ...(tokenPoolLimiter
      ? {
        tokenPool: {
          used: tokenPoolLimiter.used,
          limit: tokenPoolLimiter.limit,
          remaining: tokenPoolLimiter.remaining,
          remainingPct: tokenPoolLimiter.limit > 0
            ? Number(((tokenPoolLimiter.remaining / tokenPoolLimiter.limit) * 100).toFixed(2))
            : null
        }
      }
      : {}),
    roleAdvice,
    ...(!hr.ok && retryAfter !== undefined && retryAfter !== null ? { retryAfter } : {})
  }
}

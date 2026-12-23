// Objective: Pure AI-doctor check algebra - toolchain, remote-selection and serverless checks plus quota descriptions.
// Requirements: Zero host I/O. Probes, env maps and toolchain scans are values; the adapter owns subprocesses and files.
// Relevant Files: scripts/ai-doctor-checks.mjs (adapter), scripts/ai-doctor-core.mjs
// Important Context: Extracted from the user file ai-doctor-checks.mjs without behavior change.

function hoursLabel(windowMs) {
  const hours = windowMs / 3600000
  return `${Number.isInteger(hours) ? hours : Number(hours.toFixed(2))}h`
}

export function describeError(error) {
  return error?.message || String(error)
}

export function describeQuotaLimiter(limit) {
  if (limit.unit === 'usd_micros') {
    const usd = `$${(limit.limit / 1_000_000).toFixed(2)} USD`
    if (limit.reset === 'pool') {
      return `${usd} in a depleting pool`
    }
    if (limit.window === 'session') {
      return `${usd} per ${hoursLabel(limit.windowMs)} session`
    }
    return `${usd} per ${limit.reset} ${limit.window} (${limit.timezone})`
  }
  const unit = limit.unit === 'compute_seconds' ? 'compute seconds' : limit.unit
  if (limit.reset === 'pool') {
    return `${limit.limit} ${unit} in a depleting pool`
  }
  if (limit.window === 'session') {
    return `${limit.limit} ${unit} per ${hoursLabel(limit.windowMs)} session`
  }
  return `${limit.limit} ${unit} per ${limit.reset} ${limit.window} (${limit.timezone})`
}

/**
 * Report the effective quota profile for each remote model. The same resolver
 * used by the budget is authoritative, so the doctor cannot drift from runtime
 * behavior, and no vendor quota table lives here.
 */

export function checkServerlessConfiguration(models) {
  const checks = []
  for (const model of models.filter((entry) => entry.provider === 'serverless')) {
    if (!model.apiModel) {
      checks.push({
        level: 'warn',
        area: 'serverless',
        message: `${model.label} has no apiModel configured; requests will send the model id "${model.id}" to the endpoint.`
      })
    }

    if (!model.apiKey) {
      checks.push({
        level: 'warn',
        area: 'serverless',
        message: model.apiKeyEnv
          ? `${model.label} has no API key; ${model.apiKeyEnv} is not set.`
          : `${model.label} has no API key or apiKeyEnv configured.`
      })
    }

    const json = model.supportsJsonMode
      ? 'enabled'
      : 'prompt-enforced (not response_format)'
    checks.push({
      level: 'ok',
      area: 'serverless',
      message: `${model.label}: chat ${model.chatPath}, health ${model.healthPath}, JSON mode ${json}, auto-select ${model.autoSelect ? 'on' : 'off'}.`
    })
  }
  return checks
}

export function checkRemoteSelection(models, record) {
  for (const model of models.filter((entry) => entry.remote)) {
    if (model.autoSelect && model.backend.endsWith('-cli')) {
      record(
        'warn',
        'selection',
        `${model.label} is CLI-backed but eligible for automatic selection; requests without a model can spend quota.`
      )
    }
  }
}

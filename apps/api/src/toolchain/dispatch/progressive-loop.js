/**
 * #296 — Progressive Improvement Loop (Discover -> Decide -> Solve -> Measure -> Improve).
 *
 * Deterministic, $0 evaluator that turns the measurement signals already recorded
 * by the loop (translation-usage ok-rates + relay telemetry failure classes) into
 * concrete, deduplicated improvement recommendations:
 *   - `adapterFixes`: adapters whose ok-rate fell below the threshold (or that
 *     failed at all) — the next candidate for a targeted code/lesson fix.
 *   - `lessons`: advisory lesson rows (deduplicated against a provided ledger)
 *     so gradual improvement persists across sessions.
 *   - `pruneCandidates`: healthy adapters (ok-rate 1.0, sufficient volume) whose
 *     hot context is safe to prune (feeds `contextBudget`).
 *
 * Never writes on its own — the CLI/nightly caller decides `--apply`.
 */
export const PROGRESSIVE_LOOP_SCHEMA = 'progressive-loop/v1'

export const DEFAULT_IMPROVE_THRESHOLDS = Object.freeze({
  minOkRate: 0.8,
  minVolumeForPrune: 3,
  maxLessonsPerRun: 5
})

/**
 * #310: actionable remediation per known relay failure class. Attached to relay
 * fix rows (and historical rows) so the improve output says what to DO about a
 * class, not just that it exists. Additive metadata only — schema stays v1.
 */
export const FAILURE_CLASS_REMEDIATION = Object.freeze({
  stall_killed: 'run with --stall-kill-sec <n> and #300 progress-aware watchdog; check whether the sibling hangs before first output',
  legacy_exit_failure: 'pre-#278 report without stderr evidence — re-run the sibling once so classifyFailure can bucket the real cause',
  legacy_cli_outcome_failed: 'pre-#278 CLI_OUTCOME_FAILED row without stderr evidence — re-run once to capture a real failure class',
  rpm_throttled: 'reduce concurrent windows or shift to an uncongested pool; do not retry immediately',
  auth_failure: 'rotate/refresh the sibling API key; verify quota status before dispatch',
  model_unavailable: 'mark only the exact model unavailable; do not infer a shared quota reset or retry it; require fresh provider/model health before dispatch',
  transient: 'retry the same window after a short backoff; no code change expected',
  real_failure: 'inspect stderrTail in the relay report; fix the sibling command or task prompt',
  cli_outcome_failed: 'inspect stderrTail in the relay report; fix the sibling command or task prompt',
  unclassified: 'attempt carried no evidence — verify stderr piping (#278) in the emitting path'
})

function remediationFor(failureClass) {
  return FAILURE_CLASS_REMEDIATION[failureClass] || 'unknown failure class — inspect the relay report directly'
}

function normalizeAdapters(adapters) {
  return (Array.isArray(adapters) ? adapters : [])
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      kind: String(a.kind || 'unknown'),
      adapter: String(a.adapter || a.sibling || 'unknown'),
      total: Number(a.total) || 0,
      ok: Number(a.ok) || 0,
      okRate: Number(a.okRate ?? (a.total ? a.ok / a.total : 0))
    }))
}

/**
 * Core evaluation. Inputs:
 *  - usageAdapters: rows from `translationUsageStats().adapters`
 *  - telemetryFailureClasses: rows like [{ failureClass, count }]
 *  - existingLessons: string keys already recorded (dedup)
 */
export function evaluateProgressiveLoop({
  usageAdapters = [],
  telemetryFailureClasses = [],
  historicalFailureClasses = null,
  existingLessons = [],
  thresholds = DEFAULT_IMPROVE_THRESHOLDS
} = {}) {
  const t = { ...DEFAULT_IMPROVE_THRESHOLDS, ...(thresholds || {}) }
  const rows = normalizeAdapters(usageAdapters)

  const adapterFixes = rows
    .filter((a) => a.okRate < t.minOkRate)
    .sort((a, b) => a.okRate - b.okRate)
    .map((a) => ({
      kind: a.kind,
      adapter: a.adapter,
      okRate: a.okRate,
      total: a.total,
      reason: a.total === 0 ? 'no_usage' : `ok_rate_below_${t.minOkRate}`
    }))

  for (const [failureClass, count] of Object.entries(telemetryFailureClasses)) {
    if (count > 0) {
      adapterFixes.push({
        kind: 'relay',
        adapter: failureClass,
        total: count,
        okRate: 0,
        remediation: remediationFor(failureClass),
        reason: `telemetry_failure_class:${failureClass}`
      })
    }
  }

  // #310: classes that only appear in reports older than the recency window are
  // reported separately (with remediation) but never generate lessons and never
  // flip `healthy` — a stale backfilled count must not look like a live failure.
  const historicalFixes = []
  for (const [failureClass, count] of Object.entries(historicalFailureClasses || {})) {
    if (count > 0) {
      historicalFixes.push({
        kind: 'relay',
        adapter: failureClass,
        total: count,
        okRate: 0,
        historical: true,
        remediation: remediationFor(failureClass),
        reason: `historical_failure_class:${failureClass}`
      })
    }
  }

  const pruneCandidates = rows
    .filter((a) => a.okRate >= 1 && a.total >= t.minVolumeForPrune)
    .map((a) => `${a.kind}:${a.adapter}`)

  const seen = new Set(existingLessons.map((l) => String(l).trim().toLowerCase()))
  const lessons = []
  for (const fix of adapterFixes) {
    const key = `improve:${fix.kind}:${fix.adapter}`
    if (seen.has(key)) continue
    seen.add(key)
    lessons.push({
      id: key,
      text: `improve ${fix.kind}/${fix.adapter}: ${fix.reason} (observed ${fix.total}, okRate ${fix.okRate.toFixed(2)})`
    })
    if (lessons.length >= t.maxLessonsPerRun) break
  }

  return {
    schema: PROGRESSIVE_LOOP_SCHEMA,
    evaluatedAt: null, // caller stamps time (keeps this fn deterministic for tests)
    healthy: adapterFixes.length === 0,
    adapterFixes,
    historicalFixes,
    pruneCandidates,
    lessons
  }
}

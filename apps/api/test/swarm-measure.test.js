// SOLVE-003-MEASURE: the Measure phase of the Discover -> Decide -> Measure loop.
// For every resolved case, measure verifies the decision against recorded evidence,
// appends to a durable decision-outcome ledger, and marks the case measured.
// It also aggregates relay attempt telemetry (failureClass from #278) into the
// same report so sibling health is measured alongside decision outcomes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readCase } from '../../../apps/api/src/toolchain/dispatch/case-registry.js'
import { measureResolvedCases, aggregateRelayTelemetry } from '../../../scripts/swarm-measure.mjs'

const MEASURE_CLI = resolve(new URL('../../../scripts/swarm-measure.mjs', import.meta.url).pathname)
const DISCOVER_CLI = resolve(new URL('../../../scripts/swarm-discover.mjs', import.meta.url).pathname)
const CASE_SOLVE_CLI = resolve(new URL('../../../scripts/swarm-case-solve.mjs', import.meta.url).pathname)
const OVERNIGHT_CLI = resolve(new URL('../../../scripts/swarm-overnight.mjs', import.meta.url).pathname)

function seedResolvedCase(dir, { id = 'case-measure-check', score = 55 } = {}) {
  const casesDir = join(dir, 'queue', 'cases')
  mkdirSync(casesDir, { recursive: true })
  mkdirSync(join(dir, 'queue', 'active'), { recursive: true })
  const seed = {
    multi_option_cases: [{
      id,
      title: 'Measured case',
      state: 'open_case',
      priority: 'P3',
      options: [{ id: 'opt-1', label: 'Recommended safe option' }, { id: 'opt-2', label: 'Alternative safe option' }],
      findings: {}
    }]
  }
  writeFileSync(join(dir, 'seed.json'), JSON.stringify(seed))
  const reg = spawnSync(process.execPath, [DISCOVER_CLI, '--mode', 'discover', '--queue-dir', join(dir, 'queue', 'active'), '--case-dir', casesDir, '--seed-json', join(dir, 'seed.json'), '--apply'], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
  assert.equal(reg.status, 0, reg.stderr)
  const solve = spawnSync(process.execPath, [CASE_SOLVE_CLI, '--sandbox', '--apply', '--json'], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
  assert.equal(solve.status, 0, solve.stderr)
  return casesDir
}

test('MEASURE: measures a resolved case into the ledger and marks it measured (apply)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-'))
  try {
    const casesDir = seedResolvedCase(dir)
    const res = await measureResolvedCases(casesDir, { apply: true })
    assert.equal(res.measuredCount, 1)
    assert.equal(res.measured[0].caseId, 'case-measure-check')
    assert.equal(res.measured[0].selectedOption, 'opt-1')
    assert.ok(existsSync(res.ledgerPath), 'ledger must be persisted')
    const row = JSON.parse(readFileSync(res.ledgerPath, 'utf8').trim().split('\n').pop())
    assert.equal(row.caseId, 'case-measure-check')
    assert.equal(row.decision, 'resolved')
    assert.equal(typeof row.measuredAt, 'string')

    // Idempotent: an already-measured case is not measured twice.
    const again = await measureResolvedCases(casesDir, { apply: true })
    assert.equal(again.measuredCount, 0)

    // The case history records the measurement.
    const rec = readCase(casesDir, 'case-measure-check')
    assert.ok((rec.history || []).some((h) => h.event === 'measured_by_swarm'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MEASURE: dry-run measures nothing and persists no ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-dry-'))
  try {
    const casesDir = seedResolvedCase(dir)
    const res = await measureResolvedCases(casesDir, { apply: false })
    assert.equal(res.measuredCount, 1, 'dry-run still reports what would be measured')
    assert.equal(res.ledgerPath, null)
    const rec = readCase(casesDir, 'case-measure-check')
    assert.ok(!(rec.history || []).some((h) => h.event === 'measured_by_swarm'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MEASURE: aggregateRelayTelemetry sums failureClass distribution from relay reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-tel-'))
  try {
    const reportsDir = join(dir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    writeFileSync(join(reportsDir, 'relay-pipeline-a.json'), JSON.stringify({
      windows: [{ attemptedModels: [{ model: 'gemini-3.8-flash', status: 'exit_1', failureClass: 'rpm_throttled' }] }]
    }))
    writeFileSync(join(reportsDir, 'relay-pipeline-b.json'), JSON.stringify({
      windows: [
        { attemptedModels: [{ model: 'gemini-2.5-flash', status: 'exit_1', failureClass: 'real_failure' }] },
        { attemptedModels: [{ model: 'hermes', status: 'ok' }] }
      ]
    }))
    const agg = aggregateRelayTelemetry(reportsDir)
    assert.equal(agg.attemptsTotal, 3)
    assert.equal(agg.failureClasses.rpm_throttled, 1)
    assert.equal(agg.failureClasses.real_failure, 1)
    assert.equal(agg.ok, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MEASURE #298: legacy unclassified rows are backfilled from exit shape and stderr evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-backfill-'))
  try {
    const reportsDir = join(dir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    writeFileSync(join(reportsDir, 'relay-pipeline-legacy.json'), JSON.stringify({
      windows: [{ attemptedModels: [
        { model: null, status: 'exit_2', exitCode: 2, signal: null },
        { model: null, status: 'exit_null', exitCode: null, signal: 'SIGTERM' },
        { model: 'gemini-2.5-flash', status: 'cli_outcome_failed', stderrTail: 'Error 429: resource_exhausted' }
      ] }]
    }))
    const agg = aggregateRelayTelemetry(reportsDir)
    assert.equal(agg.failureClasses.unclassified, undefined, 'nothing stays unclassified')
    assert.equal(agg.failureClasses.legacy_exit_failure, 1)
    assert.equal(agg.failureClasses.stall_killed, 1)
    assert.equal(agg.failureClasses.rpm_throttled, 1)
    assert.equal(agg.failureClassesByToken['gemini-api'], 1, 'throttle attributed to gemini-api token')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MEASURE: swarm measure CLI runs read-only against an isolated state dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-cli-'))
  try {
    seedResolvedCase(dir)
    const res = spawnSync(process.execPath, [MEASURE_CLI, '--json'], { encoding: 'utf8', env: { ...process.env, SWARM_STATE_DIR: dir } })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.measuredCount, 1, 'dry-run reports what would be measured')
    assert.equal(out.ledgerPath, null, 'dry-run persists no ledger')
    const rec = readCase(join(dir, 'queue', 'cases'), 'case-measure-check')
    assert.ok(!(rec.history || []).some((h) => h.event === 'measured_by_swarm'), 'dry-run must not mark measured')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SOLVE-004: measure reopens a resolved case whose decision failed its evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-reopen-'))
  try {
    const casesDir = join(dir, 'queue', 'cases')
    mkdirSync(casesDir, { recursive: true })
    // Resolve a case whose selected option's evidence says it FAILED (ok: false).
    const { writeCase } = await import('../../../apps/api/src/toolchain/dispatch/case-registry.js')
    writeCase(casesDir, {
      id: 'case-failed-decision',
      title: 'Decision that did not hold',
      kind: 'case',
      state: 'resolved',
      priority: 'P3',
      options: [{ id: 'opt-1', label: 'safe option' }, { id: 'opt-2', label: 'another option' }],
      selectedOption: 'opt-1',
      findings: { 'opt-1': { ok: false, score: 0, notes: 'decision_did_not_hold' } },
      history: [{ event: 'auto_resolved_by_swarm', selectedOption: 'opt-1', score: 0, at: '2026-11-28T00:00:00.000Z' }]
    })

    const res = await measureResolvedCases(casesDir, { apply: true })
    assert.equal(res.measuredCount, 1)
    assert.equal(res.measured[0].decision, 'reopen', 'a failed decision is measured as a reopen')
    assert.equal(res.measured[0].evidenceOk, false)

    const rec = readCase(casesDir, 'case-failed-decision')
    assert.equal(rec.state, 'open_case', 'failed decision must reopen the case')
    assert.equal(rec.selectedOption, null, 'reopened case must clear the selection')
    assert.ok((rec.history || []).some((h) => h.event === 'reopened_by_measurement'))
    // The failing finding survives so the next Decide pass uses it as evidence.
    assert.equal(rec.findings['opt-1'].ok, false)

    // Idempotent: the reopened (open) case is not re-measured.
    const again = await measureResolvedCases(casesDir, { apply: true })
    assert.equal(again.measuredCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SOLVE-004: overnight --full-cycle --execute runs decide+measure phases into the report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-fullcycle-'))
  try {
    mkdirSync(join(dir, 'queue', 'active'), { recursive: true })
    mkdirSync(join(dir, 'queue', 'cases'), { recursive: true })
    mkdirSync(join(dir, 'overnight'), { recursive: true })
    const res = spawnSync(process.execPath, [OVERNIGHT_CLI, '--execute', '--max-ticks', '1', '--full-cycle', '--no-auto-discover', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, SWARM_STATE_DIR: dir }
    })
    assert.equal(res.status, 0, `exit ${res.status}: ${res.stderr}`)
    const out = JSON.parse(res.stdout)
    assert.equal(out.fullCycle, true)
    assert.ok(out.fullCyclePhases, 'full-cycle phases must be reported')
    assert.equal(out.fullCyclePhases.caseSolve?.sandboxEnabled, true)
    assert.ok(out.fullCyclePhases.measure, 'measure phase result must be in the report')
    assert.equal(out.fullCyclePhases.measure.mode, 'apply')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W3 (#290): a measured reopen emits a LES-DECISION lesson with option-label tags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-lesson-'))
  try {
    const casesDir = join(dir, 'queue', 'cases')
    const lessonsDir = join(dir, 'lessons')
    mkdirSync(casesDir, { recursive: true })
    const reg = await import('../../../scripts/swarm-registry-seed-helper.mjs').catch(() => null)
    // Seed directly: a resolved case whose selected option's own evidence failed.
    const { writeCase } = await import('../../../apps/api/src/toolchain/dispatch/case-registry.js')
    writeCase(casesDir, {
      id: 'case-lesson-reopen',
      title: 'Lesson reopen check',
      state: 'resolved',
      selectedOption: 'opt-1',
      options: [{ id: 'opt-1', label: 'Route via gemini-api directly' }, { id: 'opt-2', label: 'Route via hermes instead' }],
      findings: { 'opt-1': { optionId: 'opt-1', ok: false, score: 0, notes: 'sandbox: exit 1' } },
      history: [{ event: 'auto_resolved_by_swarm', selectedOption: 'opt-1', at: '2026-11-28T00:00:00.000Z' }]
    })
    const res = await measureResolvedCases(casesDir, { apply: true, lessonsDir })
    assert.equal(res.measuredCount, 1)
    assert.equal(res.measured[0].decision, 'reopen')
    const lessonPath = join(lessonsDir, 'decision-lessons.jsonl')
    assert.ok(existsSync(lessonPath), 'reopen must emit a lesson')
    const lesson = JSON.parse(readFileSync(lessonPath, 'utf8').trim())
    assert.match(lesson.lessonId, /^LES-DECISION-CASE-LESSON-REOPEN-OPT-1/)
    assert.equal(lesson.category, 'decision-reopen')
    assert.equal(lesson.failedOption, 'opt-1')
    assert.ok(lesson.tags.includes('gemini-api'), 'tags include sibling token')
    assert.ok(!lesson.tags.includes('route'), 'generic routing words are stoplisted from tags')
    // The solver can read it back and penalize matching options.
    const { loadDecisionLessons, decisionLessonPenalty } = await import('../../../scripts/swarm-measure.mjs')
    const lessons = loadDecisionLessons(lessonsDir)
    assert.equal(lessons.length, 1)
    assert.equal(decisionLessonPenalty(lessons, 'Route via gemini-api directly'), 15)
    assert.equal(decisionLessonPenalty(lessons, 'Route via hermes instead'), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('MEASURE #309: decided registry cases are measured with their decision rationale as evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-decided-'))
  try {
    const casesDir = join(dir, 'queue', 'cases')
    mkdirSync(casesDir, { recursive: true })
    // A governed-registry case: decided via decide, no sandbox findings.
    const { writeCase } = await import('../../../apps/api/src/toolchain/dispatch/case-registry.js')
    writeCase(casesDir, {
      id: 'CASE-DEC-001',
      title: 'Decided case',
      state: 'decided',
      selectedOption: null,
      findings: {},
      decision: {
        selected_option: 'opt-1',
        decision_rationale: JSON.stringify({ rationale: 'implemented and live-proven on task #151' }),
        decided_by: 'sunilkr',
        decided_at: '2026-11-28T13:16:23.934Z'
      }
    })
    const res = await measureResolvedCases(casesDir, { apply: true, lessonsDir: join(dir, 'lessons') })
    assert.equal(res.measuredCount, 1)
    const row = res.measured[0]
    assert.equal(row.selectedOption, 'opt-1')
    assert.match(row.evidenceSource, /^decision_rationale:/)
    assert.match(row.evidenceSource, /live-proven on task #151/)
    assert.equal(row.decisionAt, '2026-11-28T13:16:23.934Z')
    // Idempotent across re-measure.
    const again = await measureResolvedCases(casesDir, { apply: true, lessonsDir: join(dir, 'lessons') })
    assert.equal(again.measuredCount, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('MEASURE MEAS-C-311: top-level attemptedModels in per-window reports are aggregated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-toplevel-'))
  try {
    const reportsDir = join(dir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    // Shape written by relay flushWindowReport: entry + windowTelemetry merged.
    writeFileSync(join(reportsDir, 'relay-pipeline-w3.json'), JSON.stringify({
      window: 3, status: 'exit_null', signal: 'SIGTERM', hardKilled: true,
      attemptedModels: [{ model: 'cline-3', status: 'exit_null', exitCode: null, signal: 'SIGTERM' }]
    }))
    writeFileSync(join(reportsDir, 'relay-pipeline-w4.json'), JSON.stringify({
      windows: [{ attemptedModels: [{ model: 'hermes', status: 'ok' }] }]
    }))
    const agg = aggregateRelayTelemetry(reportsDir)
    assert.equal(agg.attemptsTotal, 2)
    assert.equal(agg.failureClasses.stall_killed, 1, '#298 backfill applies to top-level attempts')
    assert.equal(agg.ok, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('MEASURE #310: failure classes split into recent vs historical by report mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-recency-'))
  try {
    const reportsDir = join(dir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    // Recent report: a real failure class plus a fresh stall kill.
    writeFileSync(join(reportsDir, 'relay-pipeline-new.json'), JSON.stringify({
      windows: [{ attemptedModels: [
        { model: 'gemini-3.8-flash', status: 'exit_1', failureClass: 'rpm_throttled' },
        { model: null, status: 'exit_null', exitCode: null, signal: 'SIGTERM' }
      ] }]
    }))
    const recent = new Date(Date.now() - 1_000)
    utimesSync(join(reportsDir, 'relay-pipeline-new.json'), recent, recent)
    // Historical report: pre-#278 rows backfilled to legacy classes.
    writeFileSync(join(reportsDir, 'relay-pipeline-old.json'), JSON.stringify({
      windows: [{ attemptedModels: [
        { model: null, status: 'exit_2', exitCode: 2, signal: null },
        { model: null, status: 'exit_null', exitCode: null, signal: 'SIGTERM' }
      ] }]
    }))
    // Age the historical report beyond the default 7-day window.
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    utimesSync(join(reportsDir, 'relay-pipeline-old.json'), old, old)

    const agg = aggregateRelayTelemetry(reportsDir)
    // Totals unchanged (existing consumers keep their semantics).
    assert.equal(agg.failureClasses.rpm_throttled, 1)
    assert.equal(agg.failureClasses.legacy_exit_failure, 1)
    assert.equal(agg.failureClasses.stall_killed, 2)
    // Recency split: fresh rows are recent, stale backfilled rows historical.
    assert.equal(agg.failureClassesRecent.rpm_throttled, 1)
    assert.equal(agg.failureClassesRecent.stall_killed, 1)
    assert.equal(agg.failureClassesHistorical.legacy_exit_failure, 1)
    assert.equal(agg.failureClassesHistorical.stall_killed, 1)
    assert.equal(agg.failureClassesRecent.legacy_exit_failure, undefined)

    // A tight window pushes everything to historical.
    const allOld = aggregateRelayTelemetry(reportsDir, { recentWindowMs: 0 })
    assert.equal(Object.keys(allOld.failureClassesRecent).length, 0)
    assert.equal(allOld.failureClassesHistorical.rpm_throttled, 1)

    // Future-dated reports must never be classified as recent.
    const futureReportsDir = join(dir, 'future-reports')
    mkdirSync(futureReportsDir, { recursive: true })
    const futureReport = join(futureReportsDir, 'relay-pipeline-future.json')
    writeFileSync(futureReport, JSON.stringify({
      windows: [{ attemptedModels: [
        { model: 'future-model', status: 'exit_1', failureClass: 'future_marker' }
      ] }]
    }))
    const future = new Date(Date.now() + 60_000)
    utimesSync(futureReport, future, future)
    const futureAgg = aggregateRelayTelemetry(futureReportsDir, { nowMs: Date.now() })
    assert.equal(futureAgg.failureClassesRecent.future_marker, undefined)
    assert.equal(futureAgg.failureClassesHistorical.future_marker, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('MEASURE #310: evidence-less legacy-shape rows are tracked as backfilled classes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-backfilled-'))
  try {
    const reportsDir = join(dir, 'reports')
    mkdirSync(reportsDir, { recursive: true })
    writeFileSync(join(reportsDir, 'relay-pipeline-mixed.json'), JSON.stringify({
      windows: [{ attemptedModels: [
        // Evidence-less exit shapes -> backfilled advisory classes.
        { model: null, status: 'exit_2', exitCode: 2, signal: null },
        { model: null, status: 'exit_null', exitCode: null, signal: 'SIGTERM' },
        { model: null, status: 'cli_outcome_failed' },
        // Evidence-backed inference (stderr present) -> NOT advisory.
        { model: 'gemini-2.5-flash', status: 'cli_outcome_failed', stderrTail: 'Error 429: resource_exhausted' }
      ] }]
    }))
    const recent = new Date(Date.now() - 1_000)
    utimesSync(join(reportsDir, 'relay-pipeline-mixed.json'), recent, recent)
    const agg = aggregateRelayTelemetry(reportsDir)
    assert.deepEqual(agg.failureClassesBackfilled, { legacy_exit_failure: 1, stall_killed: 1, legacy_cli_outcome_failed: 1 })
    // Evidence-backed rpm_throttled stays out of the backfilled bucket.
    assert.equal(agg.failureClassesBackfilled.rpm_throttled, undefined)
    assert.equal(agg.failureClasses.rpm_throttled, 1)
    assert.equal(agg.failureClasses.rpm_throttled, agg.failureClassesRecent.rpm_throttled)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

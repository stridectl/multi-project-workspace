import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  recordPoolCall,
  countPoolCallsInWindow,
  checkPoolFiveHourAdmission,
  evaluateOvernightGuard,
  evaluateChildExit,
  killSwitchPath,
  FIVE_HOURS_MS
} from '../../src/toolchain/dispatch/overnight-supervisor.js'
import { createTask } from '../../src/toolchain/dispatch/job-queue.js'

const CLI_PATH = fileURLToPath(new URL('../../../../scripts/swarm-overnight.mjs', import.meta.url))

test('persistent 5-hour pool ledger records usage without synthetic pool call caps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-ledger-'))
  try {
    const t0 = 10_000_000_000
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 }).admitted, true)
    recordPoolCall(dir, { quotaPool: 'github-copilot', taskId: 't1', nowMs: t0 })
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 + 1000 }).admitted, true)
    // After 5h + 1s, diagnostic call count expires; admission remains availability-based
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'github-copilot', { nowMs: t0 + FIVE_HOURS_MS + 1000 }).admitted, true)

    for (let i = 0; i < 4; i++) {
      recordPoolCall(dir, { quotaPool: 'agy-gemini', taskId: `a${i}`, nowMs: t0 + i * 1000 })
    }
    assert.strictEqual(countPoolCallsInWindow(dir, 'agy-gemini', { nowMs: t0 + 10_000 }), 4)
    assert.strictEqual(checkPoolFiveHourAdmission(dir, 'agy-gemini', { nowMs: t0 + 10_000 }).admitted, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateOvernightGuard honors kill-switch, maxTicks, maxDurationMs, and circuit breaker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-guard-'))
  try {
    const t0 = 1_000_000
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000 }).continue, true)
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000, ticksCompleted: 5, maxTicks: 5 }).reason, 'max_ticks_reached:5/5')
    assert.match(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 60_000, maxDurationMs: 30_000 }).reason, /max_duration_reached/)
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000, consecutiveFailures: 3, maxConsecutiveFailures: 3 }).reason, 'circuit_breaker_open:3/3')

    writeFileSync(killSwitchPath(dir), 'stop\n', 'utf8')
    assert.strictEqual(evaluateOvernightGuard({ stateDir: dir, startedAtMs: t0, nowMs: t0 + 1000 }).reason, 'kill_switch_present')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight.mjs --dry-run runs bounded ticks and writes atomic overnight-report.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-cli-'))
  try {
    const stateRoot = join(dir, 'root')
    const stateDir = join(dir, 'state')
    const queueDir = join(dir, 'queue')
    createTask(queueDir, { taskId: 't-overnight-1', priority: 'P1', costTier: 'local', jobs: [{ type: 'plan' }] })

    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--state-dir', stateDir, '--queue-dir', queueDir, '--max-ticks', '2', '--dry-run', '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.strictEqual(parsed.ok, true)
    assert.strictEqual(parsed.mode, 'dry-run')
    assert.deepStrictEqual(parsed.paths, {
      stateRoot,
      overnightDir: stateDir,
      queueDir
    })
    assert.strictEqual(parsed.ticksExecuted, 2)
    assert.strictEqual(parsed.stopReason, 'max_ticks_reached:2/2')
    assert.ok(parsed.reportPath.endsWith('overnight-report.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight derives overnight and active-queue defaults from --state-root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-default-paths-'))
  try {
    const stateRoot = join(dir, 'root')
    const queueDir = join(stateRoot, 'queue', 'active')
    createTask(queueDir, { taskId: 't-default-paths', priority: 'P1', costTier: 'local', jobs: [{ type: 'plan' }] })
    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--max-ticks', '1', '--no-lesson-sync', '--no-auto-compact', '--no-self-improve', '--dry-run', '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.paths, {
      stateRoot,
      overnightDir: join(stateRoot, 'overnight'),
      queueDir
    })
    assert.ok(parsed.reportPath.startsWith(join(stateRoot, 'overnight')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight.mjs supports --auto-discover and --lesson-sync in --dry-run mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-discover-'))
  try {
    const stateRoot = join(dir, 'root')
    const stateDir = join(dir, 'state')
    const queueDir = join(dir, 'queue')
    const caseDir = join(dir, 'cases')
    const out = execFileSync(
      process.execPath,
      [CLI_PATH, '--state-root', stateRoot, '--state-dir', stateDir, '--queue-dir', queueDir, '--case-dir', caseDir, '--auto-discover', '--lesson-sync', '--max-ticks', '1', '--dry-run', '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.strictEqual(parsed.ok, true)
    assert.strictEqual(parsed.autoDiscover, true)
    assert.strictEqual(parsed.lessonSyncRan, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateChildExit treats exit-0 children with ok:false or deferred/failed status as failures', () => {
  // exit 0, healthy child JSON
  assert.deepStrictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'done' }) }), { ok: true, childJson: { tick: 'job', status: 'done' } })
  // exit 0 but child reports ok:false
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ ok: false, error: 'x' }) }).ok, false)
  // exit 0 but child reports deferred status
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'deferred' }) }).ok, false)
  // exit 0 but child reports failed status
  assert.strictEqual(evaluateChildExit({ status: 0, stdout: JSON.stringify({ tick: 'job', status: 'failed' }) }).ok, false)
  // non-zero exit stays a failure
  assert.strictEqual(evaluateChildExit({ status: 1, stdout: JSON.stringify({ tick: 'job', status: 'done' }) }).ok, false)
  // unparseable stdout falls back to exit-code-only evaluation
  assert.deepStrictEqual(evaluateChildExit({ status: 0, stdout: 'not json' }), { ok: true, childJson: null })
  assert.strictEqual(evaluateChildExit({ status: 3, stdout: '' }).ok, false)
})

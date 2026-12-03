#!/usr/bin/env node
/**
 * SCHED-C-321 increment 2 (#322): task-plan simulation.
 *
 * Generalizes the case-sandbox idea (#243: options are simulated before a case
 * decides) to single-option task mutations: a task's mutation plan (shell steps
 * + focused test command) runs inside an isolated sandbox built from the repo's
 * tracked files at HEAD (`git archive`), and returns the same objective
 * `{ ok, score, latencyMs, sandboxType, notes }` shape the case ladder consumes.
 *
 * A plan that fails or times out scores 0 — the scheduler (increment 3) then
 * declines to admit it, or the operator sees the failure before the real tree
 * is touched. Fail-closed: a plan that cannot even be materialized scores 0
 * with a note, never an exception.
 *
 * No mutation ever touches the real working tree: the sandbox is a throwaway
 * `git archive` extraction, removed after the run.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TASK_PLAN_SANDBOX_TYPE = 'task-plan-archive'

/** Materialize a throwaway copy of the repo's tracked files at HEAD. */
export function materializeSandbox(repoDir) {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'task-plan-sandbox-'))
  execFileSync('bash', ['-c', `git -c safe.directory="$1" -C "$1" archive HEAD | tar -x -C "$2"`, 'task-plan-sandbox', repoDir, sandboxDir], { timeout: 60000 })
  return sandboxDir
}

/**
 * Run one task mutation plan in a fresh sandbox.
 * @param {object} opts
 * @param {string[]} opts.steps      shell lines to run, in order (mutation plan)
 * @param {string}   opts.testCmd    focused verification command (must exit 0)
 * @param {string}   opts.repoDir    repo whose tracked files seed the sandbox
 * @param {number}   [opts.timeoutMs] per-step timeout (default 120000)
 * @param {boolean}  [opts.keepSandbox] keep the sandbox dir for debugging
 * @returns {{ ok: boolean, score: number, latencyMs: number, sandboxType: string, notes: string, sandboxDir?: string }}
 */
export function simulateTaskPlan({ steps = [], testCmd, repoDir, timeoutMs = 120000, keepSandbox = false } = {}) {
  const startMs = Date.now()
  const fail = (notes) => ({ ok: false, score: 0, latencyMs: Date.now() - startMs, sandboxType: TASK_PLAN_SANDBOX_TYPE, notes })
  if (!repoDir || !existsSync(repoDir)) return fail('repo_missing')
  if (!Array.isArray(steps) || steps.length === 0) return fail('plan_steps_required')
  if (!testCmd || typeof testCmd !== 'string') return fail('test_cmd_required')

  let sandboxDir
  try {
    sandboxDir = materializeSandbox(repoDir)
  } catch (err) {
    return fail(`materialize_failed:${err.message.split('\n')[0]}`)
  }

  const runStep = (cmd) => {
    try {
      const out = execFileSync('bash', ['-c', cmd], {
        cwd: sandboxDir, encoding: 'utf8', timeout: timeoutMs,
        env: { ...process.env, CI: '1' }
      })
      return { ok: true, out }
    } catch (err) {
      const tail = String(err.stdout || '').split('\n').slice(-3).join(' | ').slice(0, 300)
      return { ok: false, out: tail, code: err.status, killed: err.killed === true }
    }
  }

  try {
    for (let i = 0; i < steps.length; i++) {
      const r = runStep(steps[i])
      if (!r.ok) {
        return fail(`step_${i + 1}_failed:${r.killed ? 'timeout' : `exit_${r.code ?? 'null'}`}${r.out ? `:${r.out}` : ''}`)
      }
    }
    const test = runStep(testCmd)
    if (!test.ok) {
      return fail(`test_failed:${test.killed ? 'timeout' : `exit_${test.code ?? 'null'}`}${test.out ? `:${test.out}` : ''}`)
    }
    // Score: passing base 100, small penalty per plan step (simpler plans win ties).
    const score = 100 - Math.min(10, (steps.length - 1) * 2)
    const result = { ok: true, score, latencyMs: Date.now() - startMs, sandboxType: TASK_PLAN_SANDBOX_TYPE, notes: `plan_ok:${steps.length}_steps` }
    if (keepSandbox) result.sandboxDir = sandboxDir
    return result
  } finally {
    if (!keepSandbox) {
      try { rmSync(sandboxDir, { recursive: true, force: true }) } catch { /* already gone */ }
    }
  }
}

function parseArgs(argv) {
  const opts = { repoDir: process.cwd(), timeoutMs: 120000, keepSandbox: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--repo') opts.repoDir = argv[++i]
    else if (a === '--step') (opts.steps ||= []).push(argv[++i])
    else if (a === '--test') opts.testCmd = argv[++i]
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]) || 120000
    else if (a === '--keep-sandbox') opts.keepSandbox = true
  }
  return opts
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h') || !argv.includes('--test')) {
    process.stdout.write(`Usage: node scripts/task-plan-sandbox.mjs --test "<cmd>" [--step "<cmd>"]... [options]\n\n  Simulate a task mutation plan in an isolated git-archive sandbox.\n  Steps run in order; then the test command must exit 0.\n\nOptions:\n  --repo <dir>       Repo to archive (default: cwd)\n  --step <cmd>       Plan step (repeatable, run in order)\n  --test <cmd>       Focused verification command (required)\n  --timeout-ms <n>   Per-step timeout (default 120000)\n  --keep-sandbox     Keep the sandbox dir (prints its path)\n  --json             (implied) prints the objective finding JSON\n`)
    process.exit(argv.includes('--help') || argv.includes('-h') ? 0 : 1)
  }
  const opts = parseArgs(argv)
  const finding = simulateTaskPlan(opts)
  process.stdout.write(`${JSON.stringify(finding, null, 2)}\n`)
  process.exit(finding.ok ? 0 : 1)
}

const isMain = process.argv[1] && process.argv[1].endsWith('task-plan-sandbox.mjs')
if (isMain) await main()

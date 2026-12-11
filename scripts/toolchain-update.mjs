#!/usr/bin/env node
import { scanToolchain } from '../apps/api/src/toolchain/index.js'
import {
  buildToolchainUpdatePlan,
  executeToolchainUpdatePlan
} from '../apps/api/src/toolchain/update-planner.js'
import { spawn } from 'node:child_process'
import { runToolchainDoctor } from '../apps/api/src/toolchain/diagnostics/toolchain-doctor.js'
import { assertToolchainInventory } from '../apps/api/src/toolchain/schemas/validator.js'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'
import {
  evaluateOperatorVerdict,
  requiresOperatorVerdict,
  toolchainPlanDigest,
  toolchainPlanRef
} from '../apps/api/src/toolchain/configuration/operator-verdict.js'
import { appendExecutionLedger } from '../apps/api/src/toolchain/configuration/execution-ledger.js'
import { createScopedBackup } from '../apps/api/src/toolchain/configuration/scoped-backups.js'
import { isAbsolute } from 'node:path'

const argv = process.argv.slice(2)
const isJson = argv.includes('--json')
const wantApply = argv.includes('--apply')
// --dry-run is accepted explicitly; the planner always emits a dry-run plan
// unless --apply is passed, in which case steps are executed for real.
const wantDryRun = argv.includes('--dry-run') || !wantApply
const verdictTaskIdx = argv.indexOf('--verdict-task')
const verdictTaskArg = verdictTaskIdx >= 0 && argv[verdictTaskIdx + 1] ? argv[verdictTaskIdx + 1] : null

const inventory = scanToolchain()
assertToolchainInventory(inventory)
const plan = buildToolchainUpdatePlan(inventory)
// Plan digest binds an operator verdict to this exact plan (see
// operator-verdict.js). Dry-run output exposes it so a review task can be
// created with evidenceRef toolchain-plan-sha256:<planDigest> before applying.
const planDigest = toolchainPlanDigest({ platform: plan.platform, steps: plan.steps })
const planRef = toolchainPlanRef(planDigest)

function spawnPromise(bin, args) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false })
    child.on('error', (error) =>
      resolve({ ok: false, exitCode: null, error: error.message })
    )
    child.on('close', (exitCode) => resolve({ ok: exitCode === 0, exitCode }))
  })
}

let output = { ...plan, planDigest, planRef }
if (wantApply) {
  // Mutating entrypoint: same fail-closed authorization gate as the dispatch
  // stack (case WISH-0DFDAC58, decision: governance-auth). Denied actors
  // exit 4 before any step executes.
  const authorization = entrypointAuthorizationGate({
    actorId: process.env.SWARM_ACTOR_ID || null,
    actionClass: 'mutate',
    resource: '/toolchain/update',
    env: process.env
  })
  if (!authorization.authorized) {
    const payload = {
      ok: false,
      reason: authorization.reason,
      actorId: authorization.actorId ?? null,
      mode: authorization.mode ?? null,
      error: `auth_denied:${authorization.reason}`
    }
    if (isJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      process.stderr.write(`Toolchain Update: ${payload.error}\n`)
    }
    process.exit(4)
  }
  // Interactive applies additionally require an operator ACCEPT verdict bound
  // to this plan (case WISH-0DFDAC58 second half). Denied verdicts exit 4
  // before any step executes.
  let operatorVerdict = null
  if (requiresOperatorVerdict({
    verdictTask: verdictTaskArg,
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY)
  })) {
    operatorVerdict = evaluateOperatorVerdict({
      taskId: verdictTaskArg,
      planDigest,
      env: process.env
    })
    if (!operatorVerdict.satisfied) {
      const payload = {
        ok: false,
        reason: operatorVerdict.reason,
        taskId: operatorVerdict.taskId,
        planDigest: operatorVerdict.planDigest,
        expectedRef: operatorVerdict.expectedRef,
        error: `operator_verdict_denied:${operatorVerdict.reason}`
      }
      if (isJson) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      } else {
        process.stderr.write(`Toolchain Update: ${payload.error} expectedRef=${operatorVerdict.expectedRef}\n`)
      }
      process.exit(4)
    }
  }
  // Scoped manifest backup of exactly the step binary paths about to be
  // touched, taken before any step executes (fail-closed on backup error).
  // The manifest reference lands in the same ledger entry as the run.
  let backup
  try {
    backup = createScopedBackup({
      kind: 'toolchain-update',
      targets: plan.steps.map((s) => s.bin).filter((b) => typeof b === 'string' && isAbsolute(b)),
      planDigest,
      env: process.env
    })
  } catch (error) {
    const payload = { ok: false, error: `backup_failed:${error?.message || error}` }
    if (isJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      process.stderr.write(`Toolchain Update: ${payload.error}\n`)
    }
    process.exit(4)
  }
  const execution = await executeToolchainUpdatePlan(plan, {
    apply: true,
    spawnFn: spawnPromise
  })
  output = { plan, execution, dryRun: false, authorization, planDigest, planRef, backup }
  if (operatorVerdict) output.operatorVerdict = operatorVerdict
  // Post-apply verification: re-scan and doctor the resulting environment.
  // Reported alongside execution results; it does not retroactively fail the
  // run (steps already executed), `verification.healthy` carries the verdict.
  const verificationInventory = scanToolchain()
  assertToolchainInventory(verificationInventory)
  output.verification = runToolchainDoctor(verificationInventory)
  // Append-only execution ledger (best-effort; never fails the run).
  output.ledger = appendExecutionLedger({
    kind: 'toolchain-update-execute',
    actorId: authorization.actorId ?? null,
    authorization: {
      authorized: authorization.authorized,
      mode: authorization.mode,
      reason: authorization.reason
    },
    operatorVerdict: operatorVerdict
      ? { taskId: operatorVerdict.taskId, satisfied: operatorVerdict.satisfied, reason: operatorVerdict.reason }
      : null,
    planDigest,
    planRef,
    backupManifest: { root: backup.root, manifestPath: backup.manifestPath },
    steps: execution.results.map((r) => ({
      id: r.id, tool: r.tool, ok: r.ok, exitCode: r.exitCode, error: r.error ?? null
    })),
    verification: {
      healthy: output.verification.healthy,
      ok: output.verification.summary.ok,
      warn: output.verification.summary.warn,
      error: output.verification.summary.error
    }
  }, { env: process.env })
}

if (isJson) {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  process.exit(0)
}

process.stdout.write(`Toolchain update plan (${plan.schemaVersion})\n`)
process.stdout.write(`platform: ${plan.platform}\n`)
process.stdout.write(`dry-run: ${wantDryRun && !wantApply}\n`)
process.stdout.write(`steps: ${plan.steps.length}\n`)
for (const step of plan.steps) {
  process.stdout.write(`  - ${step.id} (${step.tool}): ${[step.bin, ...step.args].join(' ')}\n`)
  process.stdout.write(`      ${step.reason}\n`)
}
if (wantApply && output.execution) {
  process.stdout.write(`\nExecution results:\n`)
  for (const result of output.execution.results) {
    process.stdout.write(
      `  [${result.ok ? 'ok' : 'fail'}] ${result.id} (${result.tool}) exitCode=${result.exitCode}${
        result.error ? ` error=${result.error}` : ''
      }\n`
    )
  }
}
if (wantApply && output.authorization) {
  const a = output.authorization
  process.stdout.write(`\nAuthorization: authorized=${a.authorized} mode=${a.mode} actor=${a.actorId} reason=${a.reason}\n`)
}
if (wantApply && output.operatorVerdict) {
  const v = output.operatorVerdict
  process.stdout.write(`OperatorVerdict: satisfied=${v.satisfied} task=${v.taskId} reason=${v.reason}\n`)
}
if (wantApply && output.backup) {
  process.stdout.write(`Backup: manifest=${output.backup.manifestPath} targets=${output.backup.manifest.targets.length}\n`)
}
if (wantApply && output.ledger) {
  process.stdout.write(`Ledger: appended=${output.ledger.appended} path=${output.ledger.path}\n`)
}
if (wantApply && output.verification) {
  const v = output.verification
  process.stdout.write(`\nVerification: healthy=${v.healthy} (ok=${v.summary.ok}, warn=${v.summary.warn}, error=${v.summary.error})\n`)
}
process.stdout.write(`\nScheduler: ${plan.scheduler.kind}\n${plan.scheduler.snippet}\n`)
process.exit(0)
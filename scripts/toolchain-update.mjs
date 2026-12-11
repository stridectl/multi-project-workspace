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

const argv = process.argv.slice(2)
const isJson = argv.includes('--json')
const wantApply = argv.includes('--apply')
// --dry-run is accepted explicitly; the planner always emits a dry-run plan
// unless --apply is passed, in which case steps are executed for real.
const wantDryRun = argv.includes('--dry-run') || !wantApply

const inventory = scanToolchain()
assertToolchainInventory(inventory)
const plan = buildToolchainUpdatePlan(inventory)

function spawnPromise(bin, args) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false })
    child.on('error', (error) =>
      resolve({ ok: false, exitCode: null, error: error.message })
    )
    child.on('close', (exitCode) => resolve({ ok: exitCode === 0, exitCode }))
  })
}

let output = plan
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
  const execution = await executeToolchainUpdatePlan(plan, {
    apply: true,
    spawnFn: spawnPromise
  })
  output = { plan, execution, dryRun: false, authorization }
  // Post-apply verification: re-scan and doctor the resulting environment.
  // Reported alongside execution results; it does not retroactively fail the
  // run (steps already executed), `verification.healthy` carries the verdict.
  const verificationInventory = scanToolchain()
  assertToolchainInventory(verificationInventory)
  output.verification = runToolchainDoctor(verificationInventory)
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
if (wantApply && output.verification) {
  const v = output.verification
  process.stdout.write(`\nVerification: healthy=${v.healthy} (ok=${v.summary.ok}, warn=${v.summary.warn}, error=${v.summary.error})\n`)
}
process.stdout.write(`\nScheduler: ${plan.scheduler.kind}\n${plan.scheduler.snippet}\n`)
process.exit(0)
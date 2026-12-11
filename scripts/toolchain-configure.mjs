#!/usr/bin/env node
import path from 'node:path'
import { scanToolchain } from '../apps/api/src/toolchain/index.js'
import { loadToolchainEnvConfig } from '../apps/api/src/toolchain/configuration/env-config-loader.js'
import { generateToolchainPlan } from '../apps/api/src/toolchain/configuration/shell-config-generator.js'
import { applyToolchainConfig, restoreToolchainConfig } from '../apps/api/src/toolchain/configuration/configure-apply.js'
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

const argv = process.argv.slice(2)
const isJson = argv.includes('--json')
const applyFlag = argv.includes('--apply')

function readArg(flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null
}

const targetArg = readArg('--target')
const shellArg = readArg('--shell') || 'dotenv'
const restoreArg = readArg('--restore')
const backupDirArg = readArg('--backup-dir')
const verdictTaskArg = readArg('--verdict-task')

if (!targetArg) {
  process.stderr.write('Usage: node scripts/toolchain-configure.mjs --target <absolute-path> [--shell bash|powershell5|pwsh7|cmd|dotenv] [--apply] [--restore <backup-path>] [--verdict-task <queue-task-id>] [--json]\n')
  process.exit(2)
}

const targetPath = path.resolve(targetArg)

// Mutating paths pass the same fail-closed entrypoint authorization gate as
// the dispatch stack (case WISH-0DFDAC58, decision: governance-auth). Denied
// actors exit 4 before any mutation, matching swarm mutating entrypoints.
function authorizeMutation(resource) {
  const gate = entrypointAuthorizationGate({
    actorId: process.env.SWARM_ACTOR_ID || null,
    actionClass: 'mutate',
    resource,
    env: process.env
  })
  if (!gate.authorized) {
    const payload = {
      ok: false,
      reason: gate.reason,
      actorId: gate.actorId ?? null,
      mode: gate.mode ?? null,
      error: `auth_denied:${gate.reason}`
    }
    if (isJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      process.stderr.write(`Toolchain Configure: ${payload.error}\n`)
    }
    process.exit(4)
  }
  return gate
}

// Interactive host-mutating applies additionally require an operator ACCEPT
// verdict bound to this exact plan (case WISH-0DFDAC58 second half). The
// verdict task's evidenceRefs must carry toolchain-plan-sha256:<digest>;
// dry-run output exposes planDigest/planRef so the task can be bound before
// applying. Denied verdicts exit 4 before any mutation.
function authorizeOperatorVerdict(planDigest) {
  if (!requiresOperatorVerdict({
    verdictTask: verdictTaskArg,
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY)
  })) {
    return null
  }
  const verdict = evaluateOperatorVerdict({
    taskId: verdictTaskArg,
    planDigest,
    env: process.env
  })
  if (!verdict.satisfied) {
    const payload = {
      ok: false,
      reason: verdict.reason,
      taskId: verdict.taskId,
      planDigest: verdict.planDigest,
      expectedRef: verdict.expectedRef,
      error: `operator_verdict_denied:${verdict.reason}`
    }
    if (isJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      process.stderr.write(`Toolchain Configure: ${payload.error} expectedRef=${verdict.expectedRef}\n`)
    }
    process.exit(4)
  }
  return verdict
}

// Scoped manifest backup of the target file, taken before any mutation
// (fail-closed on backup error); referenced from the ledger entry.
function createTargetBackup(kind, digest) {
  try {
    return createScopedBackup({ kind, targets: [targetPath], planDigest: digest, env: process.env })
  } catch (error) {
    const payload = { ok: false, error: `backup_failed:${error?.message || error}` }
    if (isJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    } else {
      process.stderr.write(`Toolchain Configure: ${payload.error}\n`)
    }
    process.exit(4)
  }
}

let result
let authorization = null
let operatorVerdict = null
let backupManifest = null
let planDigest = null
if (restoreArg) {
  planDigest = toolchainPlanDigest({ action: 'restore', backupPath: path.resolve(restoreArg) })
  if (applyFlag) {
    authorization = authorizeMutation('/toolchain/configure')
    operatorVerdict = authorizeOperatorVerdict(planDigest)
    backupManifest = createTargetBackup('toolchain-configure-restore', planDigest)
  }
  result = restoreToolchainConfig({
    targetPath,
    backupPath: path.resolve(restoreArg),
    authorize: applyFlag
  })
} else {
  const inventory = scanToolchain()
  assertToolchainInventory(inventory)
  const envConfig = loadToolchainEnvConfig({ inventory })
  const plan = generateToolchainPlan(inventory, envConfig)
  if (!(shellArg in plan.snippets)) {
    process.stderr.write(`Unknown shell snippet: ${shellArg}\n`)
    process.exit(2)
  }
  planDigest = toolchainPlanDigest({ shell: shellArg, content: plan.snippets[shellArg] })
  if (applyFlag) {
    authorization = authorizeMutation('/toolchain/configure')
    operatorVerdict = authorizeOperatorVerdict(planDigest)
    backupManifest = createTargetBackup('toolchain-configure', planDigest)
  }
  result = applyToolchainConfig({
    targetPath,
    content: plan.snippets[shellArg],
    shell: shellArg,
    dryRun: !applyFlag,
    authorize: applyFlag,
    backupDir: backupDirArg ? path.resolve(backupDirArg) : null
  })
}

if (authorization) result.authorization = authorization
if (planDigest) {
  result.planDigest = planDigest
  result.planRef = toolchainPlanRef(planDigest)
}
if (operatorVerdict) result.operatorVerdict = operatorVerdict
if (backupManifest) {
  result.backupManifest = { root: backupManifest.root, manifestPath: backupManifest.manifestPath }
}

// Post-apply verification: re-scan and doctor the resulting environment.
// Verification is reported, not retroactively fail-closed — the apply already
// happened; `verification.healthy` carries the health verdict.
if (result.applied || result.restored) {
  const verificationInventory = scanToolchain()
  assertToolchainInventory(verificationInventory)
  result.verification = runToolchainDoctor(verificationInventory)
}

// Append-only execution ledger (best-effort; never fails the apply).
if (result.applied || result.restored) {
  result.ledger = appendExecutionLedger({
    kind: result.restored ? 'toolchain-configure-restore' : 'toolchain-configure-apply',
    actorId: authorization?.actorId ?? null,
    authorization: authorization
      ? { authorized: authorization.authorized, mode: authorization.mode, reason: authorization.reason }
      : null,
    operatorVerdict: operatorVerdict
      ? { taskId: operatorVerdict.taskId, satisfied: operatorVerdict.satisfied, reason: operatorVerdict.reason }
      : null,
    planDigest,
    planRef: toolchainPlanRef(planDigest),
    target: result.targetPath,
    shell: restoreArg ? null : shellArg,
    mode: result.mode,
    applied: Boolean(result.applied),
    restored: Boolean(result.restored),
    backupPath: result.backupPath ?? null,
    backupManifest: backupManifest
      ? { root: backupManifest.root, manifestPath: backupManifest.manifestPath }
      : null,
    verification: result.verification
      ? {
          healthy: result.verification.healthy,
          ok: result.verification.summary.ok,
          warn: result.verification.summary.warn,
          error: result.verification.summary.error
        }
      : null
  }, { env: process.env })
}

if (isJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} else {
  const verified = result.verification
    ? ` verification=healthy:${result.verification.healthy} (ok=${result.verification.summary.ok}, warn=${result.verification.summary.warn}, error=${result.verification.summary.error})`
    : ''
  process.stdout.write(`Toolchain Configure: mode=${result.mode} applied=${Boolean(result.applied || result.restored)} target=${result.targetPath}${result.backupPath ? ` backup=${result.backupPath}` : ''}${verified}\n`)
}

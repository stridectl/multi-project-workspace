#!/usr/bin/env node
import path from 'node:path'
import { scanToolchain } from '../apps/api/src/toolchain/index.js'
import { loadToolchainEnvConfig } from '../apps/api/src/toolchain/configuration/env-config-loader.js'
import { generateToolchainPlan } from '../apps/api/src/toolchain/configuration/shell-config-generator.js'
import { applyToolchainConfig, restoreToolchainConfig } from '../apps/api/src/toolchain/configuration/configure-apply.js'
import { runToolchainDoctor } from '../apps/api/src/toolchain/diagnostics/toolchain-doctor.js'
import { assertToolchainInventory } from '../apps/api/src/toolchain/schemas/validator.js'
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'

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

if (!targetArg) {
  process.stderr.write('Usage: node scripts/toolchain-configure.mjs --target <absolute-path> [--shell bash|powershell5|pwsh7|cmd|dotenv] [--apply] [--restore <backup-path>] [--json]\n')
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

let result
let authorization = null
if (restoreArg) {
  if (applyFlag) authorization = authorizeMutation('/toolchain/configure')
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
  if (applyFlag) authorization = authorizeMutation('/toolchain/configure')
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

// Post-apply verification: re-scan and doctor the resulting environment.
// Verification is reported, not retroactively fail-closed — the apply already
// happened; `verification.healthy` carries the health verdict.
if (result.applied || result.restored) {
  const verificationInventory = scanToolchain()
  assertToolchainInventory(verificationInventory)
  result.verification = runToolchainDoctor(verificationInventory)
}

if (isJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} else {
  const verified = result.verification
    ? ` verification=healthy:${result.verification.healthy} (ok=${result.verification.summary.ok}, warn=${result.verification.summary.warn}, error=${result.verification.summary.error})`
    : ''
  process.stdout.write(`Toolchain Configure: mode=${result.mode} applied=${Boolean(result.applied || result.restored)} target=${result.targetPath}${result.backupPath ? ` backup=${result.backupPath}` : ''}${verified}\n`)
}

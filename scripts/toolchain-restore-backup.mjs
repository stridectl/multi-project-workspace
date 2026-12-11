#!/usr/bin/env node
/**
 * Restore-from-manifest for scoped toolchain backups
 * (case WISH-BF037932, decision: both; snapshot/restore half).
 *
 * Default is dry-run: verifies backup hashes and prints the restore plan
 * without touching any target. `--apply` passes the same fail-closed
 * entrypoint authorization gate (and operator-verdict requirement for
 * interactive runs) as the other mutating toolchain entrypoints, then
 * restores hash-verified files/symlinks and appends a ledger record.
 */
import { entrypointAuthorizationGate } from '../apps/api/src/toolchain/dispatch/auth-authority.js'
import {
  evaluateOperatorVerdict,
  requiresOperatorVerdict,
  toolchainPlanDigest,
  toolchainPlanRef
} from '../apps/api/src/toolchain/configuration/operator-verdict.js'
import { appendExecutionLedger } from '../apps/api/src/toolchain/configuration/execution-ledger.js'
import { readBackupManifest, restoreFromManifest } from '../apps/api/src/toolchain/configuration/scoped-backups.js'

const argv = process.argv.slice(2)
const isJson = argv.includes('--json')
const wantApply = argv.includes('--apply')

function readArg(flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null
}

function emit(payload, exitCode = 0) {
  if (isJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else if (payload.ok === false) {
    process.stderr.write(`Toolchain Restore: ${payload.error}\n`)
  } else {
    process.stdout.write(
      `Toolchain Restore: mode=${payload.dryRun ? 'dry-run' : 'applied'} manifest=${payload.manifestPath} ` +
      `runId=${payload.runId} results=${payload.results.map((r) => `${r.kind}:${r.status}`).join(', ') || 'none'}` +
      `${payload.errors.length ? ` errors=${payload.errors.length}` : ''}\n`
    )
  }
  process.exit(exitCode)
}

const manifestArg = readArg('--manifest')
if (!manifestArg) {
  process.stderr.write('Usage: node scripts/toolchain-restore-backup.mjs --manifest <manifest.json|backup-root> [--apply] [--verdict-task <queue-task-id>] [--json]\n')
  process.exit(2)
}

let manifestInfo
try {
  manifestInfo = readBackupManifest(manifestArg)
} catch (error) {
  emit({ ok: false, error: `manifest_unreadable:${error?.message || error}` }, 2)
}

const planDigest = toolchainPlanDigest(manifestInfo.manifest)

if (!wantApply) {
  emit({ ok: true, ...restoreFromManifest(manifestInfo.manifestPath, { apply: false }) }, 0)
}

const authorization = entrypointAuthorizationGate({
  actorId: process.env.SWARM_ACTOR_ID || null,
  actionClass: 'mutate',
  resource: '/toolchain/restore',
  env: process.env
})
if (!authorization.authorized) {
  emit({
    ok: false,
    reason: authorization.reason,
    actorId: authorization.actorId ?? null,
    mode: authorization.mode ?? null,
    error: `auth_denied:${authorization.reason}`
  }, 4)
}

let operatorVerdict = null
const verdictTaskArg = readArg('--verdict-task')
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
    emit({
      ok: false,
      reason: operatorVerdict.reason,
      taskId: operatorVerdict.taskId,
      planDigest: operatorVerdict.planDigest,
      expectedRef: operatorVerdict.expectedRef,
      error: `operator_verdict_denied:${operatorVerdict.reason}`
    }, 4)
  }
}

const result = restoreFromManifest(manifestInfo.manifestPath, { apply: true })
const ledger = appendExecutionLedger({
  kind: 'toolchain-restore',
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
  planRef: toolchainPlanRef(planDigest),
  backupManifest: { root: result.root, manifestPath: result.manifestPath },
  restoredRunId: result.runId,
  results: result.results.map((r) => ({ path: r.path, kind: r.kind, status: r.status })),
  errors: result.errors.length
}, { env: process.env })

emit(
  { ok: result.errors.length === 0, ...result, authorization, operatorVerdict, ledger },
  result.errors.length === 0 ? 0 : 1
)

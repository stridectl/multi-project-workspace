#!/usr/bin/env node
/**
 * WFL-C-326: Graceful `swarm stop` (1–5m drain), resumable checkpoint,
 * and fresh-start / resume stale-lock reconciliation.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveStateRoot, statePaths } from './swarm-state-paths.mjs'
import {
  createCanonicalOnlyAtomic,
  deleteCanonicalOnlyAtomic,
  resolveVerifiedCanonicalContext,
  sha256Buffer,
  updateCanonicalOnlyAtomic,
  updateBaselineAtomic
} from './swarm-state-dual-resolver.mjs'
import { readFileSync } from 'node:fs'
import { reclaimExpiredOrchestratorLock } from './swarm-orchestrator-lock.mjs'

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

export const DEFAULT_DRAIN_SEC = 60
export const MAX_DRAIN_SEC = 300

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function getLifecyclePaths(stateRoot = resolveStateRoot()) {
  const paths = statePaths({ ...process.env, SWARM_STATE_DIR: stateRoot })
  const canonical = paths.layout === 'canonical'
  return {
    stateRoot: paths.root,
    layout: paths.layout,
    overnightDir: paths.overnightDir,
    stopFile: paths.stopSwitchPath,
    checkpointFile: path.join(paths.overnightDir, 'stop-checkpoint.json'),
    lockFiles: canonical
      ? [
          path.join(paths.orchestratorLockDir, 'orchestrator.lock.json'),
          path.join(paths.orchestratorLockDir, 'relay-ring.lock.json'),
          path.join(paths.quotaLedgerDir, 'quota-ledger.lock.json')
        ]
      : [
          path.join(paths.overnightDir, 'relay-lock.json'),
          path.join(paths.overnightDir, 'overnight-lock.json')
        ]
  }
}

function writeCanonicalStopFile(paths, content) {
  const verified = resolveVerifiedCanonicalContext({ stateRoot: paths.stateRoot })
  const canonicalRel = 'ledger/STOP_SWARM'
  if (fs.existsSync(paths.stopFile)) {
    return updateCanonicalOnlyAtomic({
      stateRoot: paths.stateRoot,
      witnessRoot: verified.witnessRoot,
      verifiedManifest: verified.verifiedManifest,
      canonicalRel,
      content,
      expectedSha256: sha256Buffer(readFileSync(paths.stopFile))
    })
  }
  return createCanonicalOnlyAtomic({
    stateRoot: paths.stateRoot,
    witnessRoot: verified.witnessRoot,
    verifiedManifest: verified.verifiedManifest,
    canonicalRel,
    content
  })
}

function deleteCanonicalStopFile(paths) {
  if (!fs.existsSync(paths.stopFile)) return false
  const verified = resolveVerifiedCanonicalContext({ stateRoot: paths.stateRoot })
  deleteCanonicalOnlyAtomic({
    stateRoot: paths.stateRoot,
    witnessRoot: verified.witnessRoot,
    verifiedManifest: verified.verifiedManifest,
    canonicalRel: 'ledger/STOP_SWARM',
    expectedSha256: sha256Buffer(readFileSync(paths.stopFile))
  })
  return true
}

function writeCheckpoint(paths, checkpoint) {
  const payload = JSON.stringify(checkpoint, null, 2) + '\n'
  if (paths.layout === 'canonical') {
    const verified = resolveVerifiedCanonicalContext({ stateRoot: paths.stateRoot })
    return updateBaselineAtomic({
      stateRoot: paths.stateRoot,
      witnessRoot: verified.witnessRoot,
      verifiedManifest: verified.verifiedManifest,
      canonicalRel: 'active/overnight/stop-checkpoint.json',
      legacyRel: 'overnight/stop-checkpoint.json',
      content: payload
    })
  }
  return writeFileAtomic(paths.checkpointFile, payload)
}

export function inspectLocks(lockFiles) {
  const active = []
  const stale = []
  for (const file of lockFiles) {
    if (!fs.existsSync(file)) continue
    const data = readJsonSafe(file)
    const pid = Number(data?.pid)
    if (isPidAlive(pid)) {
      active.push({ file, pid, data })
    } else {
      stale.push({ file, pid: Number.isFinite(pid) ? pid : null })
    }
  }
  return { active, stale }
}

export async function gracefulStop({
  stateRoot = resolveStateRoot(),
  drainSec = Number(process.env.SWARM_DRAIN_SEC ?? DEFAULT_DRAIN_SEC),
  reason = 'operator_stop',
  pollMs = 250,
} = {}) {
  const clampedDrainSec = Math.max(0, Math.min(MAX_DRAIN_SEC, Number.isFinite(drainSec) ? drainSec : DEFAULT_DRAIN_SEC))
  const paths = getLifecyclePaths(stateRoot)
  fs.mkdirSync(paths.overnightDir, { recursive: true })

  const stoppedAt = new Date().toISOString()
  const stopPayload = 'stopped_at=' + stoppedAt + '\ndrain_sec=' + clampedDrainSec + '\nreason=' + reason + '\npid=' + process.pid + '\nmode=durable_operator_pause\n'
  if (paths.layout === 'canonical') writeCanonicalStopFile(paths, stopPayload)
  else writeFileAtomic(paths.stopFile, stopPayload)

  const startedMs = Date.now()
  const deadlineMs = startedMs + clampedDrainSec * 1000
  let lockState = inspectLocks(paths.lockFiles)

  while (lockState.active.length > 0 && Date.now() < deadlineMs) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadlineMs - Date.now()))))
    lockState = inspectLocks(paths.lockFiles)
  }

  const elapsedMs = Date.now() - startedMs
  const drainedCleanly = lockState.active.length === 0
  const checkpoint = {
    version: 1,
    stoppedAt,
    reason,
    drainSec: clampedDrainSec,
    elapsedMs,
    drainedCleanly,
    remainingPids: lockState.active.map((a) => a.pid),
    staleLocksAtStop: lockState.stale.map((s) => path.basename(s.file)),
    resumedAt: null,
    resumedMode: null,
  }
  writeCheckpoint(paths, checkpoint)
  return {
    ok: true,
    stopFile: paths.stopFile,
    checkpointFile: paths.checkpointFile,
    ...checkpoint,
  }
}

export function reconcileResume({
  stateRoot = resolveStateRoot(),
  fresh = false,
} = {}) {
  const paths = getLifecyclePaths(stateRoot)
  const hadStopFile = fs.existsSync(paths.stopFile)
  if (hadStopFile) {
    if (paths.layout === 'canonical') deleteCanonicalStopFile(paths)
    else fs.rmSync(paths.stopFile, { force: true })
  }

  const lockState = inspectLocks(paths.lockFiles)
  const cleanedLocks = []
  for (const stale of lockState.stale) {
    try {
      if (paths.layout === 'canonical') {
        const resource = path.basename(stale.file).replace('.lock.json', '')
        const stateDir = resource === 'quota-ledger' ? path.join(paths.stateRoot, 'ledger', 'overnight') : paths.stateRoot
        const reclaimed = reclaimExpiredOrchestratorLock({ stateDir, resource })
        if (reclaimed.ok && reclaimed.reclaimed) cleanedLocks.push(path.basename(stale.file))
      } else {
        fs.rmSync(stale.file, { force: true })
        cleanedLocks.push(path.basename(stale.file))
      }
    } catch {
      // best effort; canonical lock reclamation remains expiry- and PID-fenced
    }
  }

  const prevCheckpoint = readJsonSafe(paths.checkpointFile)
  const resumedAt = new Date().toISOString()
  const resumedMode = fresh || !prevCheckpoint ? 'fresh' : 'checkpoint'

  if (prevCheckpoint) {
    const updated = {
      ...prevCheckpoint,
      resumedAt,
      resumedMode,
      cleanedLocksOnResume: cleanedLocks,
    }
    fs.mkdirSync(paths.overnightDir, { recursive: true })
    writeCheckpoint(paths, updated)
  }

  return {
    ok: true,
    hadStopFile,
    resumedAt,
    resumedMode,
    reconciled: true,
    cleanedLocks,
    activePids: lockState.active.map((a) => a.pid),
    previousStopAt: prevCheckpoint?.stoppedAt ?? null,
    previousReason: prevCheckpoint?.reason ?? null,
  }
}

function parseCliArgs(argv) {
  const cmd = argv[0]
  const opts = { json: false, fresh: false, drainSec: undefined, reason: 'operator_stop' }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--fresh') opts.fresh = true
    else if (a === '--drain' && argv[i + 1] != null) opts.drainSec = Number(argv[++i])
    else if (a === '--reason' && argv[i + 1] != null) opts.reason = String(argv[++i])
  }
  return { cmd, opts }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { cmd, opts } = parseCliArgs(process.argv.slice(2))
  if (cmd === 'stop') {
    const res = await gracefulStop({ drainSec: opts.drainSec, reason: opts.reason })
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `swarm: kill-switch armed (${res.stopFile}) | drained=${res.drainedCleanly} elapsed=${res.elapsedMs}ms remainingPids=${res.remainingPids.length}`
      )
    }
  } else if (cmd === 'resume') {
    const res = reconcileResume({ fresh: opts.fresh })
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(
        `swarm: kill-switch cleared | mode=${res.resumedMode} cleanedLocks=${res.cleanedLocks.length} activePids=${res.activePids.length}`
      )
    }
  } else {
    console.error('Usage: swarm-lifecycle.mjs <stop|resume> [--drain <sec>] [--reason <text>] [--fresh] [--json]')
    process.exit(1)
  }
}

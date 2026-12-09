import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { statePaths } from '../scripts/swarm-state-paths.mjs'
import {
  acquireOrchestratorLock,
  reclaimExpiredOrchestratorLock,
  orchestratorLockPath,
  releaseOrchestratorLock,
  renewOrchestratorLock,
  DEFAULT_ORCHESTRATOR_RESOURCE,
  DEFAULT_ORCHESTRATOR_LOCK_TTL_MS
} from '../scripts/swarm-orchestrator-lock.mjs'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI_PATH = resolve(repoRoot, 'scripts/swarm-lease.mjs')

const KNOWN_RESOURCES = ['orchestrator', 'relay-ring', 'quota-ledger']

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env, SWARM_STATE_LAYOUT: 'legacy' }
  })
}

function tempStateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-lease-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function defaultCliStateDir(stateRoot) {
  return statePaths({ ...process.env, SWARM_STATE_DIR: stateRoot, SWARM_STATE_LAYOUT: 'legacy' }).quotaLedgerDir
}

function createLockFile(stateDir, resource, lockData) {
  const path = orchestratorLockPath(stateDir, { resource })
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(lockData, null, 2) + '\n')
  return path
}

describe('swarm-lease: CLI status command', () => {
  test('returns ok:true with all leases when no resource specified', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Create a lock for one resource
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() + 30 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['status'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.mode, 'status')
    // stateDir in output is the quota ledger dir (default for status command)
    assert.ok(output.stateDir.endsWith('overnight') || output.stateDir.endsWith('ledger/overnight'))
    assert.ok(Array.isArray(output.leases))
    assert.equal(output.leases.length, 3) // KNOWN_RESOURCES.length

    const orchestratorLease = output.leases.find(l => l.resource === 'orchestrator')
    assert.equal(orchestratorLease.present, true)
    assert.equal(orchestratorLease.holder, 'swarm-relay')
    assert.equal(orchestratorLease.runId, 'test-run')

    const relayLease = output.leases.find(l => l.resource === 'relay-ring')
    assert.equal(relayLease.present, false)

    const quotaLease = output.leases.find(l => l.resource === 'quota-ledger')
    assert.equal(quotaLease.present, false)
  })

  test('returns only specified resource when --resource provided', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() + 30 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['status', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.leases.length, 1)
    assert.equal(output.leases[0].resource, 'orchestrator')
    assert.equal(output.leases[0].present, true)
  })

  test('respects custom --state-dir', (t) => {
    const stateDir1 = tempStateDir(t)
    const stateDir2 = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir1 }

    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() + 30 * 60 * 1000,
      generation: 1
    }
    createLockFile(stateDir2, 'orchestrator', lockData)

    const result = runCli(['status', '--state-dir', stateDir2], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.stateDir, stateDir2)
    assert.equal(output.leases[0].present, true)
  })

  test('handles unreadable lock file gracefully', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const path = orchestratorLockPath(defaultCliStateDir(stateDir), { resource: 'orchestrator' })
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'corrupt json')

    const result = runCli(['status', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.leases[0].present, true)
    assert.ok(output.leases[0].unreadable)
  })

  test('status output includes all known resources in order', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli(['status'], env)
    const output = JSON.parse(result.stdout.trim())
    assert.deepEqual(output.leases.map(l => l.resource), KNOWN_RESOURCES)
  })

  test('status output includes lockPath', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() + 30 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['status', '--resource', 'orchestrator'], env)
    const output = JSON.parse(result.stdout.trim())
    assert.ok(output.leases[0].path)
    assert.ok(output.leases[0].path.endsWith('orchestrator.lock.json'))
  })

  test('status command with invalid resource still works', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // The CLI doesn't validate resource against KNOWN_RESOURCES, it just tries to read
    const result = runCli(['status', '--resource', 'unknown-resource'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.leases.length, 1)
    assert.equal(output.leases[0].resource, 'unknown-resource')
    assert.equal(output.leases[0].present, false)
  })
})

describe('swarm-lease: CLI reclaim command', () => {
  test('returns ok:true reclaimed:false when no lock exists', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.mode, 'reclaim')
    assert.equal(output.resource, 'orchestrator')
    assert.equal(output.reclaimed, false)
    assert.equal(output.reason, 'no_lock')
  })

  test('returns ok:false reclaimed:false when lease not expired', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() + 30 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 2)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, false)
    assert.equal(output.reclaimed, false)
    assert.equal(output.reason, 'lease_not_expired')
  })

  test('returns ok:false reclaimed:false when holder PID is alive', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Use a PID that's definitely alive (current process)
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: process.pid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), // 2 hours ago
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1 hour ago (expired)
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 2)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, false)
    assert.equal(output.reclaimed, false)
    assert.equal(output.reason, 'holder_pid_alive')
    assert.equal(output.pid, process.pid)
  })

  test('returns ok:true reclaimed:true when lease expired and holder dead', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Use a PID that doesn't exist (very high number)
    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.reclaimed, true)
    assert.equal(output.reclaimedFrom.runId, 'test-run')
    assert.equal(output.reclaimedFrom.pid, deadPid)
    assert.equal(output.reclaimedFrom.generation, 1)

    // Verify lock file is gone
    const lockPath = orchestratorLockPath(defaultCliStateDir(stateDir), { resource: 'orchestrator' })
    assert.equal(existsSync(lockPath), false)
  })

  test('works with different resource types', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'test',
      resource: 'relay-ring',
      runId: 'relay-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 2
    }
    createLockFile(defaultCliStateDir(stateDir), 'relay-ring', lockData)

    const result = runCli(['reclaim', '--resource', 'relay-ring'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.ok, true)
    assert.equal(output.reclaimed, true)
    assert.equal(output.resource, 'relay-ring')
    assert.equal(output.reclaimedFrom.resource, 'relay-ring')
  })

  test('defaults reclaim to the orchestrator resource', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli(['reclaim'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.resource, DEFAULT_ORCHESTRATOR_RESOURCE)
    assert.equal(output.reason, 'no_lock')
  })

  test('uses DEFAULT_ORCHESTRATOR_RESOURCE when --resource not specified', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['reclaim'], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.resource, 'orchestrator')
    assert.equal(output.reclaimed, true)
  })

  test('respects custom --state-dir', (t) => {
    const stateDir1 = tempStateDir(t)
    const stateDir2 = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir1 }

    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 1
    }
    createLockFile(stateDir2, 'orchestrator', lockData)

    const result = runCli(['reclaim', '--resource', 'orchestrator', '--state-dir', stateDir2], env)
    assert.equal(result.status, 0)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.stateDir, stateDir2)
    assert.equal(output.reclaimed, true)
  })

  test('reclaim output includes reclaimedFrom with full lock data', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'test-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 5
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    const result = runCli(['reclaim', '--resource', 'orchestrator'], env)
    const output = JSON.parse(result.stdout.trim())
    assert.equal(output.reclaimedFrom.holder, 'swarm-relay')
    assert.equal(output.reclaimedFrom.resource, 'orchestrator')
    assert.equal(output.reclaimedFrom.runId, 'test-run')
    assert.equal(output.reclaimedFrom.pid, deadPid)
    assert.equal(output.reclaimedFrom.generation, 5)
    assert.ok(output.reclaimedFrom.startedAt)
    assert.ok(output.reclaimedFrom.expiresAt)
  })
})

describe('swarm-lease: integration with swarm-orchestrator-lock', () => {
  test('acquire -> status -> reclaim cycle works', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Acquire a lock
    const acquired = acquireOrchestratorLock({
      stateDir: defaultCliStateDir(stateDir),
      runId: 'integration-test',
      resource: 'orchestrator',
      holder: 'test-holder',
      pid: process.pid
    })
    assert.equal(acquired.ok, true)

    // Check status
    const statusResult = runCli(['status', '--resource', 'orchestrator'], env)
    assert.equal(statusResult.status, 0)
    const statusOutput = JSON.parse(statusResult.stdout.trim())
    assert.equal(statusOutput.leases[0].present, true)
    assert.equal(statusOutput.leases[0].runId, 'integration-test')
    assert.equal(statusOutput.leases[0].holder, 'test-holder')

    // Try to reclaim (should fail - PID alive)
    const reclaimResult = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(reclaimResult.status, 2)
    const reclaimOutput = JSON.parse(reclaimResult.stdout.trim())
    assert.equal(reclaimOutput.reason, 'lease_not_expired')

    // Release the lock
    const released = releaseOrchestratorLock({
      stateDir: defaultCliStateDir(stateDir),
      runId: 'integration-test',
      generation: acquired.lock.generation,
      pid: process.pid,
      resource: 'orchestrator'
    })
    assert.equal(released.released, true)

    // Status shows no lock
    const statusResult2 = runCli(['status', '--resource', 'orchestrator'], env)
    const statusOutput2 = JSON.parse(statusResult2.stdout.trim())
    assert.equal(statusOutput2.leases[0].present, false)

    // Reclaim on non-existent lock
    const reclaimResult2 = runCli(['reclaim', '--resource', 'orchestrator'], env)
    const reclaimOutput2 = JSON.parse(reclaimResult2.stdout.trim())
    assert.equal(reclaimOutput2.reclaimed, false)
    assert.equal(reclaimOutput2.reason, 'no_lock')
  })

  test('reclaim works after lock expires and process dies', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Create an expired lock with a dead PID
    const deadPid = 999999
    const lockData = {
      schema: 'orchestrator-lock/v1',
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'expired-run',
      pid: deadPid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      expiresAtMs: Date.now() - 60 * 60 * 1000,
      generation: 1
    }
    createLockFile(defaultCliStateDir(stateDir), 'orchestrator', lockData)

    // Reclaim should succeed
    const reclaimResult = runCli(['reclaim', '--resource', 'orchestrator'], env)
    assert.equal(reclaimResult.status, 0)
    const reclaimOutput = JSON.parse(reclaimResult.stdout.trim())
    assert.equal(reclaimOutput.reclaimed, true)
    assert.equal(reclaimOutput.reclaimedFrom.runId, 'expired-run')

    // Now acquire should work
    const acquired = acquireOrchestratorLock({
      stateDir: defaultCliStateDir(stateDir),
      runId: 'new-run',
      resource: 'orchestrator',
      holder: 'new-holder',
      pid: process.pid
    })
    assert.equal(acquired.ok, true)
    assert.equal(acquired.lock.generation, 1) // Manual reclaim removes the old lock before the next acquisition.
    assert.equal(acquired.reclaimedFrom, undefined)
  })

  test('renew updates lock and status reflects renewedAt', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    // Acquire a lock
    const acquired = acquireOrchestratorLock({
      stateDir: defaultCliStateDir(stateDir),
      runId: 'renew-test',
      resource: 'orchestrator',
      holder: 'test-holder',
      pid: process.pid
    })
    assert.equal(acquired.ok, true)
    assert.equal(acquired.lock.renewedAt ?? null, null)

    // Renew the lock
    const renewed = renewOrchestratorLock({
      stateDir: defaultCliStateDir(stateDir),
      runId: 'renew-test',
      generation: acquired.lock.generation,
      pid: process.pid,
      resource: 'orchestrator'
    })
    assert.equal(renewed.ok, true)
    assert.ok(renewed.lock.renewedAt)

    // Status should show renewedAt
    const statusResult = runCli(['status', '--resource', 'orchestrator'], env)
    const statusOutput = JSON.parse(statusResult.stdout.trim())
    assert.equal(statusOutput.leases[0].renewedAt, renewed.lock.renewedAt)
  })
})

describe('swarm-lease: CLI error handling', () => {
  test('prints usage for unknown command', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli(['unknown'], env)
    assert.equal(result.status, 64)
    assert.match(result.stderr, /usage: swarm-lease/)
  })

  test('prints usage for missing command', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli([], env)
    assert.equal(result.status, 64)
    assert.match(result.stderr, /usage: swarm-lease/)
  })
})

describe('swarm-lease: edge cases', () => {
  test('status output includes all known resources in order', (t) => {
    const stateDir = tempStateDir(t)
    const env = { SWARM_STATE_DIR: stateDir }

    const result = runCli(['status'], env)
    const output = JSON.parse(result.stdout.trim())
    assert.deepEqual(output.leases.map(l => l.resource), KNOWN_RESOURCES)
  })
})

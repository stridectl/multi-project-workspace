import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  acquireOrchestratorLock,
  releaseOrchestratorLock,
  orchestratorLockPath,
  readOrchestratorLock
} from '../../../../scripts/swarm-orchestrator-lock.mjs'
import { createTask, readTask } from '../../src/toolchain/dispatch/job-queue.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const LIFECYCLE_CLI = join(REPO, 'scripts', 'swarm-queue-lifecycle.mjs')

test('swarm-queue-lifecycle.mjs audit reports lifecycle classifications and stats without mutating disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-lifecycle-audit-'))
  try {
    createTask(dir, {
      taskId: 'T-ZOMBIE',
      state: 'queued',
      priority: 'P1',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'failed', attempts: 8, reason: 'job_blocked' },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 }
      ]
    })
    createTask(dir, {
      taskId: 'T-REVIEW',
      state: 'review_plan',
      priority: 'P0',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1 },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 }
      ]
    })

    const res = spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'audit', '--queue-dir', dir, '--state-dir', dir, '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.stats.zombie, 1)
    assert.equal(out.stats.review_plan, 1)
    assert.equal(out.records.find((r) => r.taskId === 'T-ZOMBIE')?.lifecycle, 'zombie_failed_prerequisite')
    assert.equal(out.records.find((r) => r.taskId === 'T-REVIEW')?.lifecycle, 'awaiting_review')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-queue-lifecycle.mjs enforces dry-run default, auth gate, orchestrator lease contention, and CAS --apply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-lifecycle-cli-'))
  try {
    createTask(dir, {
      taskId: 'T-REV-CLI',
      state: 'review_plan',
      priority: 'P0',
      costTier: 'local',
      jobs: [
        { id: 'j1', type: 'plan', status: 'done', attempts: 1, verdict: null, reviewedAt: null },
        { id: 'j2', type: 'review', status: 'pending', attempts: 0 },
        { id: 'j3', type: 'build', status: 'pending', attempts: 0 }
      ]
    })
    const lockFile = orchestratorLockPath(dir, { resource: 'orchestrator' })

    // 1. Dry-run default: zero writes, no lease
    const dryRes = spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'verdict', '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-REV-CLI', '--verdict', 'ACCEPT', '--reason', 'Looks good', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(dryRes.status, 0, dryRes.stderr)
    const dryOut = JSON.parse(dryRes.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.applied, false)
    assert.equal(readTask(dir, 'T-REV-CLI').state, 'review_plan')
    assert.equal(readOrchestratorLock(lockFile), null)

    // 2. Authorization rejection (exit 4) when actor is explicitly unauthorized
    const authPath = join(dir, 'authority.json')
    writeFileSync(authPath, JSON.stringify({
      version: 1,
      mode: 'enforced',
      actors: { 'denied-actor': { role: 'viewer', allow: ['read'] } }
    }))
    const authRes = spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'verdict', '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-REV-CLI', '--verdict', 'ACCEPT', '--expected-revision', '1', '--apply', '--json'
    ], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, SWARM_ACTOR_ID: 'denied-actor', SWARM_AUTHORITY_FILE: authPath }
    })
    assert.equal(authRes.status, 4, authRes.stderr)
    assert.equal(readTask(dir, 'T-REV-CLI').state, 'review_plan')

    // 3. Orchestrator lease contention (exit 3) does not steal external lock
    const held = acquireOrchestratorLock({
      stateDir: dir,
      runId: 'other-runner-lifecycle',
      resource: 'orchestrator',
      holder: 'other-runner',
      auditDir: dir
    })
    assert.equal(held.ok, true)
    const conflictRes = spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'verdict', '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-REV-CLI', '--verdict', 'ACCEPT', '--expected-revision', '1', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(conflictRes.status, 3, conflictRes.stderr)
    assert.equal(readTask(dir, 'T-REV-CLI').state, 'review_plan')
    assert.equal(readOrchestratorLock(lockFile)?.runId, 'other-runner-lifecycle')

    // 4. Release external lease -> --apply succeeds with CAS and releases its own lease
    releaseOrchestratorLock({
      stateDir: dir,
      runId: 'other-runner-lifecycle',
      generation: held.lock.generation,
      resource: 'orchestrator'
    })
    const applyRes = spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'verdict', '--queue-dir', dir, '--state-dir', dir,
      '--task-id', 'T-REV-CLI', '--verdict', 'ACCEPT', '--reason', 'Approved',
      '--expected-revision', '1', '--apply', '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(applyRes.status, 0, applyRes.stderr)
    const applyOut = JSON.parse(applyRes.stdout)
    assert.equal(applyOut.applied, true)
    assert.equal(readTask(dir, 'T-REV-CLI').state, 'queued')
    assert.equal(readTask(dir, 'T-REV-CLI').queue.revision, 2)
    assert.equal(readOrchestratorLock(lockFile), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-queue-lifecycle.mjs repair surfaces anomalies and restores a legacy record without losing provenance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-lifecycle-repair-'))
  try {
    writeFileSync(join(dir, 'LEGACY-9.json'), JSON.stringify({
      id: 'LEGACY-9', kind: 'task', state: 'queued', priority: 'P1',
      source: 'seed', objective: 'promoted discovery objective'
    }))
    const run = (extra) => spawnSync(process.execPath, [
      LIFECYCLE_CLI, 'repair', '--queue-dir', dir, '--state-dir', dir, '--task-id', 'LEGACY-9', '--json', ...extra
    ], { cwd: REPO, encoding: 'utf8' })

    const dry = run([])
    assert.equal(dry.status, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.applied, false)
    assert.equal(dryOut.changed, true)
    assert.deepEqual(dryOut.anomalies, ['jobs_missing', 'revision_missing'])
    assert.equal(JSON.parse(readFileSync(join(dir, 'LEGACY-9.json'), 'utf8')).jobs, undefined)

    const refused = run(['--apply'])
    assert.equal(refused.status, 2, refused.stderr)
    assert.equal(JSON.parse(refused.stdout).error, 'queue_repair_revision_missing:LEGACY-9')

    const applied = run(['--apply', '--accept-missing-revision'])
    assert.equal(applied.status, 0, applied.stderr)
    assert.equal(JSON.parse(applied.stdout).applied, true)
    const record = JSON.parse(readFileSync(join(dir, 'task-LEGACY-9.json'), 'utf8'))
    assert.equal(record.id, undefined)
    assert.equal(record.taskId, 'LEGACY-9')
    assert.deepEqual(record.jobs.map((j) => j.type), ['plan', 'build', 'review'])
    assert.equal(record.provenance.registryId, 'LEGACY-9')
    assert.equal(record.provenance.repair.source, 'queue-repair/v1')
    assert.equal(record.objective, 'promoted discovery objective')
    assert.equal(record.queue.revision, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

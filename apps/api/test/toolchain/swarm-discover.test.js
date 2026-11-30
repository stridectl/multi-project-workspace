import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverCandidates, syncDiscoveredToQueue } from '../../../../scripts/swarm-discover.mjs'
import { readQueue, selectNextTask } from '../../src/toolchain/dispatch/job-queue.js'

test('discoverCandidates emits disc-unpushed-commits only when unpushed commits exist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-unpushed-'))
  const remote = mkdtempSync(join(tmpdir(), 'swarm-discover-upstream-'))
  const runGit = (...args) => {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  }
  try {
    execFileSync('git', ['-C', remote, 'init', '-q', '--bare'], { encoding: 'utf8' })
    runGit('init', '-q')
    runGit('config', 'user.email', 'test@example.com')
    runGit('config', 'user.name', 'Test')
    runGit('remote', 'add', 'origin', remote)
    runGit('commit', '--allow-empty', '-q', '-m', 'base')
    runGit('push', '-q', '-u', 'origin', 'HEAD')

    // In-sync with upstream: no unpushed candidate.
    const synced = discoverCandidates({ repoDir: dir, splitBrain: false })
    assert.ok(!synced.some((c) => c.taskId === 'disc-unpushed-commits'))

    // One unpushed commit: exactly one disc-unpushed-commits candidate, P2/local.
    runGit('commit', '--allow-empty', '-q', '-m', 'unpushed work')
    const candidates = discoverCandidates({ repoDir: dir, splitBrain: false })
    const hits = candidates.filter((c) => c.taskId === 'disc-unpushed-commits')
    assert.strictEqual(hits.length, 1)
    assert.strictEqual(hits[0].priority, 'P2')
    assert.strictEqual(hits[0].costTier, 'local')
    assert.ok(hits[0].summary.includes('unpushed work'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

test('discoverCandidates ranks seed tasks and syncDiscoveredToQueue deduplicates idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-'))
  try {
    const candidates = discoverCandidates({
      repoDir: dir,
      seedTasks: [
        { taskId: 'task-low', priority: 'P3', costTier: 'remote' },
        { taskId: 'task-high', priority: 'P0', blocker: true, costTier: 'local' },
        { taskId: 'case-multi', priority: 'P1', options: ['opt-a', 'opt-b'] }
      ]
    })
    assert.strictEqual(candidates[0].taskId, 'task-high')
    assert.strictEqual(candidates.find((c) => c.taskId === 'case-multi').kind, 'case')

    const caseDir = join(dir, 'cases')
    const first = syncDiscoveredToQueue(dir, candidates, { apply: true, caseDir })
    assert.strictEqual(first.createdCount, 2)
    assert.strictEqual(first.caseCount, 1)
    assert.strictEqual(first.skippedCount, 0)

    const second = syncDiscoveredToQueue(dir, candidates, { apply: true, caseDir })
    assert.strictEqual(second.createdCount, 0)
    assert.strictEqual(second.caseCount, 0)
    assert.strictEqual(second.skippedCount, 3)

    const next = selectNextTask(readQueue(dir))
    assert.strictEqual(next.taskId, 'task-high')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

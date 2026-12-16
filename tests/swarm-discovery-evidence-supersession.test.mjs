import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { readTask, writeTask } from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { transitionTrioItem } from '../apps/api/src/toolchain/dispatch/trio-workflow.js'
import { writeDiscovery } from '../apps/api/src/toolchain/dispatch/discovery-registry.js'
import { planEvidenceSupersession, applyEvidenceSupersession } from '../apps/api/src/toolchain/dispatch/evidence-supersession.js'
import { resolveGitEvidenceIdentity } from '../scripts/swarm-discover.mjs'

test('writer rejects id-keyed queue records (no split-brain schema)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'supersession-writer-'))
  try {
    assert.throws(
      () => writeTask(dir, { id: 'disc-x', kind: 'task', state: 'queued' }),
      /queue_record_identity_invalid:id_present/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('trio promotion writes queue-native task (taskId/jobs, no id key)', () => {
  const base = mkdtempSync(join(tmpdir(), 'supersession-trio-'))
  const dirs = {
    discoveriesDir: join(base, 'discoveries'),
    casesDir: join(base, 'cases'),
    queueActiveDir: join(base, 'queue', 'active')
  }
  try {
    writeDiscovery(dirs.discoveriesDir, {
      id: 'disc-promote-1',
      kind: 'discovery',
      state: 'open_discovery',
      title: 'Promote me',
      priority: 'P2',
      options: [],
      selectedOption: null,
      history: []
    })
    const res = transitionTrioItem({
      id: 'disc-promote-1',
      toKind: 'task',
      option: { id: 'opt-1', label: 'Do it' },
      apply: true,
      ...dirs
    })
    assert.equal(res.ok, true)
    const onDisk = JSON.parse(readFileSync(join(dirs.queueActiveDir, 'task-promote-1.json'), 'utf8'))
    assert.equal(onDisk.taskId, 'promote-1')
    assert.equal(onDisk.id, undefined)
    assert.equal(Array.isArray(onDisk.jobs), true)
    assert.equal(onDisk.jobs.length >= 1, true)
    assert.equal(onDisk.queue.revision >= 1, true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('fingerprint mismatch parks stale task as evidence_superseded and seeds linked replacement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'supersession-fp-'))
  try {
    writeFileSync(join(dir, 'disc-unpushed-commits.json'), JSON.stringify({
      taskId: 'disc-unpushed-commits',
      source: 'unpushed',
      priority: 'P1',
      summary: 'unpushed 42eb295',
      state: 'queued',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }, { id: 'j2', type: 'build', status: 'pending' }, { id: 'j3', type: 'review', status: 'pending' }],
      evidence: { discoveryKey: 'git_unpushed', headSha: '42eb295' },
      provenance: { discoveryKey: 'git_unpushed' },
      queue: { path: join(dir, 'disc-unpushed-commits.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }, null, 2))
    // add fingerprint to stored task
    const current = readTask(dir, 'disc-unpushed-commits')
    writeTask(dir, {
      ...current,
      evidenceFingerprint: { version: 2, hash: 'aaaa1111aaaa1111', source: 'unpushed', discoveryKey: 'git_unpushed', headSha: '42eb295', summary: 'unpushed 42eb295' }
    }, { expectedRevision: current.queue.revision })

    const liveCandidates = [{
      taskId: 'disc-unpushed-commits',
      source: 'unpushed',
      summary: 'unpushed 1ad8343',
      discoveryKey: 'git_unpushed',
      evidenceFingerprint: { version: 2, hash: 'bbbb2222bbbb2222', source: 'unpushed', discoveryKey: 'git_unpushed', headSha: '1ad8343', summary: 'unpushed 1ad8343' },
      jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
    }]

    const plan = planEvidenceSupersession({ liveCandidates, existingTasks: [readTask(dir, 'disc-unpushed-commits')] })
    assert.equal(plan.park.length, 1)
    assert.equal(plan.seed.length, 1)
    assert.equal(plan.park[0].reason, 'evidence_superseded')
    assert.equal(plan.park[0].oldFingerprint, 'aaaa1111aaaa1111')
    assert.equal(plan.park[0].newFingerprint, 'bbbb2222bbbb2222')

    const applied = applyEvidenceSupersession(dir, plan, { apply: true })
    assert.deepEqual(applied.errors, [])
    assert.deepEqual(applied.parked, ['disc-unpushed-commits'])
    assert.equal(applied.seeded.length, 1)

    const parked = readTask(dir, 'disc-unpushed-commits')
    assert.equal(parked.state, 'parked')
    assert.equal(parked.parkReason, 'evidence_superseded')
    assert.equal(typeof parked.supersededBy, 'string')
    assert.ok(parked.supersededBy.length > 0)
    assert.equal(parked.supersession.oldFingerprint, 'aaaa1111aaaa1111')
    assert.equal(parked.supersession.newFingerprint, 'bbbb2222bbbb2222')

    const replacement = readTask(dir, parked.supersededBy)
    assert.ok(replacement)
    assert.equal(replacement.state, 'queued')
    assert.equal(replacement.provenance.supersedes, 'disc-unpushed-commits')
    assert.equal(replacement.evidence.discoveryKey, 'git_unpushed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('same fingerprint is unchanged (no park/seed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'supersession-same-'))
  try {
    writeFileSync(join(dir, 'disc-dirty-tracked.json'), JSON.stringify({
      taskId: 'disc-dirty-tracked',
      source: 'dirty_tree',
      summary: 'dirty',
      state: 'queued',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }, { id: 'j2', type: 'build', status: 'pending' }, { id: 'j3', type: 'review', status: 'pending' }],
      queue: { path: join(dir, 'disc-dirty-tracked.json'), updatedAt: new Date().toISOString(), revision: 1 }
    }, null, 2))
    const current = readTask(dir, 'disc-dirty-tracked')
    const fp = { version: 2, hash: 'samehashsamehash', source: 'dirty_tree', discoveryKey: 'disc-dirty-tracked' }
    writeTask(dir, { ...current, evidenceFingerprint: fp, evidence: { discoveryKey: 'disc-dirty-tracked' } }, { expectedRevision: current.queue.revision })
    const plan = planEvidenceSupersession({
      liveCandidates: [{ taskId: 'disc-dirty-tracked', discoveryKey: 'disc-dirty-tracked', evidenceFingerprint: fp, summary: 'dirty' }],
      existingTasks: [readTask(dir, 'disc-dirty-tracked')]
    })
    assert.equal(plan.park.length, 0)
    assert.equal(plan.seed.length, 0)
    assert.equal(plan.unchanged.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('evidence identity separates linked worktrees while retaining shared repository identity', () => {
  const base = mkdtempSync(join(tmpdir(), 'evidence-worktree-'))
  const repo = join(base, 'repo')
  const linked = join(base, 'linked')
  try {
    mkdirSync(repo)
    execFileSync('git', ['init', repo], { stdio: 'ignore' })
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test Fixture'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.invalid'])
    writeFileSync(join(repo, 'README.md'), 'fixture\n')
    execFileSync('git', ['-C', repo, 'add', 'README.md'])
    execFileSync('git', ['-C', repo, 'commit', '-m', 'fixture'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', 'linked-fixture', linked], { stdio: 'ignore' })

    const primaryIdentity = resolveGitEvidenceIdentity(repo)
    const linkedIdentity = resolveGitEvidenceIdentity(linked)
    assert.equal(primaryIdentity.repository, resolve(repo))
    assert.equal(linkedIdentity.repository, resolve(repo))
    assert.equal(primaryIdentity.worktree, resolve(repo))
    assert.equal(linkedIdentity.worktree, resolve(linked))
    assert.notEqual(primaryIdentity.worktree, linkedIdentity.worktree)
  } finally { rmSync(base, { recursive: true, force: true }) }
})


test('evidence supersession does not collide across linked worktrees of one repository', () => {
  const existing = {
    taskId: 'disc-shared-key',
    source: 'unpushed',
    state: 'queued',
    evidence: { discoveryKey: 'git_unpushed', repository: '/repo', worktree: '/repo/main' },
    provenance: { discoveryKey: 'git_unpushed', repository: '/repo', worktree: '/repo/main' },
    evidenceFingerprint: { version: 2, hash: 'aaaaaaaaaaaaaaaa', discoveryKey: 'git_unpushed', repository: '/repo', worktree: '/repo/main' },
    jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
  }
  const candidate = {
    taskId: 'disc-shared-key',
    source: 'unpushed',
    discoveryKey: 'git_unpushed',
    repository: '/repo',
    worktree: '/repo/linked-feature',
    evidenceFingerprint: { version: 2, hash: 'bbbbbbbbbbbbbbbb', discoveryKey: 'git_unpushed', repository: '/repo', worktree: '/repo/linked-feature' }
  }
  const plan = planEvidenceSupersession({ liveCandidates: [candidate], existingTasks: [existing] })
  assert.deepEqual(plan.park, [])
  assert.deepEqual(plan.seed, [])
  assert.deepEqual(plan.skip, [])
  assert.deepEqual(plan.unchanged, [])
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverCandidates, discoverGithubIssues, safeGit, syncDiscoveredToQueue } from '../../../../scripts/swarm-discover.mjs'
import { readQueue, selectNextTask } from '../../src/toolchain/dispatch/job-queue.js'
import { readDiscoveries } from '../../src/toolchain/dispatch/discovery-registry.js'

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
        { taskId: 'task-low', priority: 'P3', costTier: 'remote', options: ['Execute bounded task'] },
        { taskId: 'task-high', priority: 'P0', blocker: true, costTier: 'local', options: ['Execute urgent task'] },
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

test('discoverGithubIssues fails closed on non-github remote, missing gh, and bad output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-gh-'))
  const runGit = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    runGit('init', '-q')
    runGit('remote', 'add', 'origin', 'https://gitlab.com/example/repo.git')
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: () => 'https://gitlab.com/example/repo.git' }), [])

    // Lookalike host evilgithub.com must be rejected (host must be exactly github.com).
    runGit('remote', 'set-url', 'origin', 'https://evilgithub.com/example/repo.git')
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: () => 'https://evilgithub.com/example/repo.git' }), [])
    runGit('remote', 'set-url', 'origin', 'git@evilgithub.com:example/repo.git')
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: () => 'git@evilgithub.com:example/repo.git' }), [])
    runGit('remote', 'set-url', 'origin', 'ssh://git@evilgithub.com/example/repo.git')
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: () => 'ssh://git@evilgithub.com/example/repo.git' }), [])

    runGit('remote', 'set-url', 'origin', 'git@github.com:example/repo.git')
    const ghUnavailable = () => { throw new Error('spawn gh ENOENT') }
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: ghUnavailable }), [])

    const badJson = () => '<html>gh exploded</html>'
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: dir, exec: badJson }), [])

    const noRepo = () => { throw new Error('fatal: not a git repository') }
    assert.deepStrictEqual(discoverGithubIssues({ repoDir: join(dir, 'missing'), exec: noRepo }), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverGithubIssues maps gh JSON output to disc-issue-<number> candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-gh-map-'))
  try {
    const ghJson = JSON.stringify([
      { number: 42, title: 'Fix dispatcher lock', labels: [{ name: 'bug' }, { name: 'P1' }], url: 'https://github.com/example/repo/issues/42' },
      { number: 7, title: 'Add docs', labels: [], url: 'https://github.com/example/repo/issues/7' },
      { number: 'bogus', title: 'skipped', labels: [], url: '' }
    ])
    const ghExec = (cmd, args) => {
      if (cmd === 'git') return 'git@github.com:example/repo.git\n'
      assert.strictEqual(cmd, 'gh')
      assert.ok(args.includes('--json'))
      return ghJson
    }
    const candidates = discoverCandidates({
      repoDir: dir,
      splitBrain: false,
      githubIssues: true,
      ghExec
    })
    const issue42 = candidates.find((c) => c.taskId === 'disc-issue-42')
    assert.ok(issue42, 'expected disc-issue-42 candidate')
    assert.strictEqual(issue42.source, 'github_issue')
    assert.ok(issue42.summary.includes('Fix dispatcher lock'))
    assert.ok(issue42.summary.includes('bug, P1'))
    assert.strictEqual(issue42.url, 'https://github.com/example/repo/issues/42')
    assert.deepStrictEqual(issue42.jobs.map((j) => j.type), ['plan', 'build', 'review'])
    assert.ok(candidates.find((c) => c.taskId === 'disc-issue-7'))
    assert.ok(!candidates.some((c) => c.taskId.startsWith('disc-issue-') && !/^disc-issue-\d+$/.test(c.taskId)))

    // Explicit array bypasses gh entirely.
    const direct = discoverCandidates({
      repoDir: dir,
      splitBrain: false,
      githubIssues: [{ number: 9, title: 'Direct issue', labels: ['triage'], url: 'u' }]
    })
    assert.strictEqual(direct.find((c) => c.taskId === 'disc-issue-9').summary, 'Direct issue [triage]')

    // Explicit array entries with malformed issue numbers are skipped, not coerced.
    const malformed = discoverCandidates({
      repoDir: dir,
      splitBrain: false,
      githubIssues: [
        { number: 'bogus', title: 'string number' },
        { number: 3.5, title: 'float number' },
        { number: 0, title: 'zero' },
        { number: -2, title: 'negative' },
        { number: 12, title: 'Valid issue' }
      ]
    })
    assert.ok(!malformed.some((c) => c.taskId.startsWith('disc-issue-') && c.taskId !== 'disc-issue-12'))
    assert.ok(malformed.find((c) => c.taskId === 'disc-issue-12'))

    // githubIssues: false skips discovery.
    const off = discoverCandidates({ repoDir: dir, splitBrain: false, githubIssues: false, ghExec })
    assert.ok(!off.some((c) => c.taskId.startsWith('disc-issue-')))

    // Default exec against a non-GitHub temp repo must not fail (or emit issues).
    const plain = discoverCandidates({ repoDir: dir, splitBrain: false })
    assert.ok(!plain.some((c) => c.taskId.startsWith('disc-issue-')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('safeGit scopes safe.directory to the requested checkout and sees staged plus untracked work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-safe-git-'))
  const calls = []
  try {
    const output = safeGit(dir, ['status', '--short'], {
      exec: (cmd, args) => { calls.push({ cmd, args }); return ' M tracked.js\n?? new.js\n' }
    })
    assert.equal(output, 'M tracked.js\n?? new.js')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, 'git')
    assert.equal(calls[0].args[0], '-c')
    assert.equal(calls[0].args[1], `safe.directory=${dir}`)
    assert.deepEqual(calls[0].args.slice(2, 4), ['-C', dir])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverCandidates emits a separate review-only candidate for untracked files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-untracked-'))
  const runGit = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    runGit('init', '-q')
    runGit('config', 'user.email', 'test@example.com')
    runGit('config', 'user.name', 'Test')
    runGit('commit', '--allow-empty', '-q', '-m', 'base')
    writeFileSync(join(dir, 'candidate.txt'), 'candidate\n', 'utf8')
    const candidates = discoverCandidates({ repoDir: dir, splitBrain: false, githubIssues: false })
    const candidate = candidates.find((entry) => entry.taskId === 'disc-untracked-files')
    assert.ok(candidate)
    assert.equal(candidate.source, 'git_untracked')
    assert.equal(candidate.priority, 'P2')
    assert.deepEqual(candidate.jobs.map((job) => job.type), ['plan', 'review'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverCandidates scans child git repos when repoDir is a non-git workspace root', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'swarm-discover-workspace-'))
  const childRepo = join(workspace, 'alpha-repo')
  mkdirSync(childRepo, { recursive: true })
  const runGit = (...args) => execFileSync('git', ['-C', childRepo, ...args], { encoding: 'utf8' })
  try {
    runGit('init', '-q')
    runGit('config', 'user.email', 'test@example.com')
    runGit('config', 'user.name', 'Test')
    runGit('commit', '--allow-empty', '-q', '-m', 'base')
    writeFileSync(join(childRepo, 'draft.txt'), 'draft\n', 'utf8')
    const candidates = discoverCandidates({ repoDir: workspace, splitBrain: false, githubIssues: false })
    const candidate = candidates.find((entry) => entry.taskId === 'disc-alpha-repo-untracked-files')
    assert.ok(candidate, 'expected child repo untracked candidate')
    assert.equal(candidate.source, 'git_untracked')
    assert.match(candidate.summary, /^\[alpha-repo\]/)
    assert.equal(candidate.repository, childRepo)
    assert.equal(candidate.project, 'alpha-repo')
    assert.equal(candidate.provenance.repository, childRepo)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('discoverCandidates detects missing .node-version pretest defect and routes discoveries to discovery-registry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-pretest-'))
  const queueDir = mkdtempSync(join(tmpdir(), 'swarm-discover-q-'))
  const discoveryDir = mkdtempSync(join(tmpdir(), 'swarm-discover-d-'))
  const runGit = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    runGit('init', '-q')
    runGit('config', 'user.email', 'test@example.com')
    runGit('config', 'user.name', 'Test')
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'require-node.mjs'), 'export {}\n', 'utf8')
    runGit('add', 'scripts/require-node.mjs')
    runGit('commit', '-q', '-m', 'add require-node')

    const candidates = discoverCandidates({ repoDir: dir, splitBrain: false, githubIssues: false })
    const finding = candidates.find((c) => c.taskId === 'disc-missing-node-version')
    assert.ok(finding, 'expected missing .node-version discovery finding')
    assert.equal(finding.kind, 'discovery')
    assert.equal(finding.state, 'open_discovery')
    assert.equal(finding.source, 'pretest_probe')

    const sync = syncDiscoveredToQueue(queueDir, [finding], { apply: true, discoveryDir })
    assert.equal(sync.discoveryCount, 1)
    assert.equal(sync.createdCount, 0)
    assert.equal(readDiscoveries(discoveryDir).length, 1)
    assert.equal(readDiscoveries(discoveryDir)[0].id, 'disc-missing-node-version')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(queueDir, { recursive: true, force: true })
    rmSync(discoveryDir, { recursive: true, force: true })
  }
})

test('seedOnly admission admits only seed tasks without generic discovery or stale reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-seedonly-repo-'))
  const queueDir = mkdtempSync(join(tmpdir(), 'swarm-discover-seedonly-q-'))
  const runGit = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  try {
    runGit('init', '-q')
    runGit('config', 'user.email', 'test@example.com')
    runGit('config', 'user.name', 'Test')
    runGit('commit', '--allow-empty', '-q', '-m', 'base')
    writeFileSync(join(dir, 'untracked.txt'), 'noise\n', 'utf8')
    // Pre-existing disc-* task that generic reconcile would archive
    writeFileSync(join(queueDir, 'disc-old-stale.json'), JSON.stringify({
      taskId: 'disc-old-stale',
      state: 'queued',
      priority: 'P2',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
    }), 'utf8')

    const candidates = discoverCandidates({
      repoDir: dir,
      seedOnly: true,
      seedTasks: [{ taskId: 'SEED-EXACT-1', priority: 'P1', summary: 'Exact seed', options: ['Only option'] }],
      splitBrain: false,
      githubIssues: false
    })
    assert.deepEqual(candidates.map((c) => c.taskId), ['SEED-EXACT-1'])

    const sync = syncDiscoveredToQueue(queueDir, candidates, { apply: true, reconcile: false })
    assert.equal(sync.createdCount, 1)
    assert.equal(sync.expiredCount, 0)
    const ids = readQueue(queueDir).map((t) => t.taskId).sort()
    assert.deepEqual(ids, ['SEED-EXACT-1', 'disc-old-stale'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(queueDir, { recursive: true, force: true })
  }
})

test('seedOnly admission preserves optional source, summary, and options without altering default callers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discover-meta-repo-'))
  const queueDir = mkdtempSync(join(tmpdir(), 'swarm-discover-meta-q-'))
  try {
    const candidates = discoverCandidates({
      repoDir: dir,
      seedOnly: true,
      seedTasks: [
        {
          taskId: 'SEED-META-1',
          priority: 'P1',
          costTier: 'local',
          source: 'operator_seed_governance',
          summary: 'Preserve seed metadata on admission',
          options: ['Keep source, summary, and options']
        }
      ],
      splitBrain: false,
      githubIssues: false
    })
    const sync = syncDiscoveredToQueue(queueDir, candidates, { apply: true, reconcile: false })
    assert.equal(sync.createdCount, 1)
    const admitted = readQueue(queueDir).find((t) => t.taskId === 'SEED-META-1')
    assert.equal(admitted.source, 'operator_seed_governance')
    assert.equal(admitted.summary, 'Preserve seed metadata on admission')
    assert.deepEqual(admitted.options, [{ id: 'opt-1', label: 'Keep source, summary, and options' }])

    // Default caller omitting optional metadata does not get spurious keys
    const plainSync = syncDiscoveredToQueue(queueDir, [{
      taskId: 'PLAIN-NO-META-1',
      priority: 'P2',
      blocker: false,
      costTier: 'daily',
      jobs: [{ id: 'j1', type: 'plan', status: 'pending' }]
    }], { apply: true, reconcile: false })
    assert.equal(plainSync.createdCount, 1)
    const plain = readQueue(queueDir).find((t) => t.taskId === 'PLAIN-NO-META-1')
    assert.equal('source' in plain, false)
    assert.equal('summary' in plain, false)
    assert.equal('options' in plain, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(queueDir, { recursive: true, force: true })
  }
})

test('#431: syncDiscoveredToQueue does not duplicate a replacement task seeded by supersession', async () => {
  // Reproduce the edge case: a candidate retains the same discoveryKey but a new
  // fingerprint. Supersession seeds a deterministic replacement taskId. The candidate's
  // taskId equals that replacement id (the scanner already emits the new stable id).
  // Without the fix, existingIds was captured before supersession ran, so the main
  // loop would call createTask a second time — either a duplicate or a collision error.
  const queueDir = mkdtempSync(join(tmpdir(), 'swarm-disc-supersession-idem-'))
  try {
    const discoveryKey = 'disc-stale-evidence'
    const oldFp = 'aaaa1111'
    const newFp = 'bbbb2222'

    // replacementTaskId() in evidence-supersession.js: `${safeKey}-${short}` where
    // safeKey strips the disc- discovery prefix (queue tasks never occupy it),
    // short = fingerprintHashValue.slice(0, 8)
    const replacementId = `${discoveryKey.replace(/^disc-/, '')}-${newFp.slice(0, 8)}`

    // Seed the existing task with the old fingerprint so supersession has something to park.
    const { writeFileSync: wfs } = await import('node:fs')
    wfs(join(queueDir, `${discoveryKey}.json`), JSON.stringify({
      taskId: discoveryKey,
      state: 'queued',
      priority: 'P2',
      blocker: false,
      costTier: 'daily',
      source: 'discover',
      discoveryKey,
      evidenceFingerprint: { hash: oldFp, discoveryKey },
      provenance: { discoveryKey },
      jobs: [{ id: 'plan', type: 'plan', status: 'pending' }],
      queue: { path: join(queueDir, `${discoveryKey}.json`), updatedAt: new Date().toISOString(), revision: 1 }
    }), 'utf8')

    // The candidate carries the new fingerprint; its taskId is already the replacement id.
    const candidate = {
      taskId: replacementId,
      priority: 'P2',
      costTier: 'daily',
      source: 'discover',
      discoveryKey,
      evidenceFingerprint: { hash: newFp, discoveryKey },
      provenance: { discoveryKey },
      jobs: [{ id: 'plan', type: 'plan', status: 'pending' }]
    }

    const result = syncDiscoveredToQueue(queueDir, [candidate], { apply: true, reconcile: false })

    const allTasks = readQueue(queueDir)
    const replacements = allTasks.filter((t) => t.taskId === replacementId)

    // Exactly one replacement task must exist — not two.
    assert.equal(replacements.length, 1,
      `expected exactly 1 replacement task; got ${replacements.length}. ` +
      `createdCount=${result.createdCount} seeded=${JSON.stringify(result.replacementSeeded)} skipped=${JSON.stringify(result.skipped)}`)

    // The original stale task must be parked.
    const original = allTasks.find((t) => t.taskId === discoveryKey)
    assert.ok(original, 'original task should still exist in parked state')
    assert.equal(original.state, 'parked', `original task state should be parked, got ${original.state}`)

    // The replacement must not appear in createdCount (it came from supersession, not the main loop).
    assert.equal(result.createdCount, 0,
      `main loop must not create the replacement again; createdCount=${result.createdCount}`)
  } finally {
    rmSync(queueDir, { recursive: true, force: true })
  }
})

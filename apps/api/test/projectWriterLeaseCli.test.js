import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../src/database.js'
import { parseTaskAllowlistLines } from '../../../scripts/project-writer-lease.mjs'

const cliPath = resolve(fileURLToPath(new URL('../../../scripts/project-writer-lease.mjs', import.meta.url)))

const sampleRepos = [
  { repositoryId: 1, name: 'multi-project-workspace', rootPath: '/tmp/repos/multi-project-workspace' },
  { repositoryId: 4, name: 'curl-ai-bridge', rootPath: '/tmp/repos/curl-ai-bridge' }
]

test('projectWriterLeaseCli: maps repo ID 4 and repo ID 1 paths accurately', () => {
  const text = [
    'CREATE curl-ai-bridge:server/cases/case-register.mjs — new CAB module',
    'MODIFY curl-ai-bridge/scripts/test-all.mjs — CAB script',
    'CREATE /tmp/repos/curl-ai-bridge/tests/cases/case-register.mjs',
    'CREATE multi-project-workspace:apps/api/src/db/taskReadiness.js',
    'MODIFY scripts/project-writer-lease.mjs — legacy unqualified MPW path'
  ].join('\n')

  const parsed = parseTaskAllowlistLines(text, sampleRepos, { taskId: 160 })
  assert.deepEqual(parsed, [
    { repositoryId: 4, path: 'server/cases/case-register.mjs', operations: ['CREATE'] },
    { repositoryId: 4, path: 'scripts/test-all.mjs', operations: ['MODIFY'] },
    { repositoryId: 4, path: 'tests/cases/case-register.mjs', operations: ['CREATE'] },
    { repositoryId: 1, path: 'apps/api/src/db/taskReadiness.js', operations: ['CREATE'] },
    { repositoryId: 1, path: 'scripts/project-writer-lease.mjs', operations: ['MODIFY'] }
  ])
})

test('projectWriterLeaseCli: fails closed on malformed lines, traversal, unknown/ambiguous repos, and protected paths', () => {
  assert.throws(
    () => parseTaskAllowlistLines('INVALID apps/api/src/x.js', sampleRepos),
    /task_allowlist_line_invalid/
  )
  assert.throws(
    () => parseTaskAllowlistLines('CREATE curl-ai-bridge:../escape.js', sampleRepos),
    /task_allowlist_path_invalid/
  )
  assert.throws(
    () => parseTaskAllowlistLines('CREATE unknown-repo:server/foo.mjs', sampleRepos),
    /task_allowlist_repository_unknown/
  )
  assert.throws(
    () => parseTaskAllowlistLines('CREATE server/foo.mjs', sampleRepos),
    /task_allowlist_repository_ambiguous/
  )
  assert.throws(
    () => parseTaskAllowlistLines('MODIFY multi-project-workspace:.github/workflows/ci.yml', sampleRepos, { taskId: 160 }),
    /task_allowlist_protected_path_rejected/
  )
  assert.throws(
    () => parseTaskAllowlistLines('MODIFY scripts/swarm-entry.sh', sampleRepos, { taskId: 160 }),
    /task_allowlist_protected_path_rejected/
  )
})

test('projectWriterLeaseCli: honors Task 142 and Task 146 PET protected-path exceptions while keeping STATIC_PROTECTED_PATHS blocked', () => {
  const t142 = parseTaskAllowlistLines('MODIFY scripts/swarm-entry.sh\nMODIFY scripts/workspace-cli.mjs', sampleRepos, { taskId: 142 })
  assert.equal(t142.length, 2)
  assert.equal(t142[0].repositoryId, 1)

  const t146Pet = parseTaskAllowlistLines('MODIFY scripts/swarm-entry.sh\nMODIFY scripts/swarm-session.mjs', sampleRepos, { taskId: 146 })
  assert.equal(t146Pet.length, 2)

  assert.throws(
    () => parseTaskAllowlistLines('MODIFY scripts/workspace-cli.mjs', sampleRepos, { taskId: 146 }),
    /task_allowlist_protected_path_rejected/
  )
  assert.throws(
    () => parseTaskAllowlistLines('MODIFY multi-project-workspace:.github/workflows/ci.yml', sampleRepos, { taskId: 142 }),
    /task_allowlist_protected_path_rejected/
  )
  assert.throws(
    () => parseTaskAllowlistLines('MODIFY multi-project-workspace:.github/workflows/ci.yml', sampleRepos, { taskId: 146 }),
    /task_allowlist_protected_path_rejected/
  )
})

function initTempGitRepo(dir, branch = 'master') {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

test('projectWriterLeaseCli: end-to-end acquire maps repo ID 4 paths and fails closed on blocked/unready tasks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mpw-lease-cli-'))
  const mpwRepo = join(dir, 'multi-project-workspace')
  const cabRepo = join(dir, 'curl-ai-bridge')
  const dbPath = join(dir, 'test.sqlite')
  initTempGitRepo(mpwRepo, 'master')
  initTempGitRepo(cabRepo, 'main')

  const db = createDatabase(dbPath)
  try {
    const now = new Date().toISOString()
    db.db.prepare('DELETE FROM repositories WHERE id IN (1, 4)').run()
    db.db.prepare(
      'INSERT INTO repositories (id, name, root_path, created_at, updated_at) VALUES (1, ?, ?, ?, ?)'
    ).run('multi-project-workspace', mpwRepo, now, now)
    db.db.prepare(
      'INSERT INTO repositories (id, name, root_path, created_at, updated_at) VALUES (4, ?, ?, ?, ?)'
    ).run('curl-ai-bridge', cabRepo, now, now)

    const readyTaskId = Number(db.db.prepare(`
      INSERT INTO tasks (
        title, description, completed, project, status, priority, task_type,
        relevant_files, important_context, work_blocked, created_at, updated_at
      ) VALUES (?, '', 0, 'curl-ai-bridge', 'in_progress', 'high', 'feature', ?, ?, '', ?, ?)
    `).run(
      'CAB Repo 4 Task',
      'MODIFY curl-ai-bridge/README.md',
      '[swarm-plan-v1] state=complete disposition=ready_for_serialized_implementation',
      now,
      now
    ).lastInsertRowid)

    const wt = join(dir, 'linked')
    execFileSync('git', ['-C', cabRepo, 'worktree', 'add', '-qb', 'linked', wt])
    const head = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim()
    db.db.prepare('INSERT INTO git_worktrees(repository_id,repository_root,worktree_path,branch,head_commit,created_at,updated_at) VALUES(4,?,?,?,?,?,?)').run(cabRepo,wt,'linked',head,now,now)
    db.db.prepare('UPDATE tasks SET worktree_path=? WHERE id=?').run(wt,readyTaskId)
    const blockedTaskId = Number(db.db.prepare(`
      INSERT INTO tasks (
        title, description, completed, project, status, priority, task_type,
        relevant_files, important_context, work_blocked, created_at, updated_at
      ) VALUES (?, '', 0, 'curl-ai-bridge', 'blocked', 'high', 'feature', ?, ?, 'Still blocked', ?, ?)
    `).run(
      'Blocked Task',
      'CREATE curl-ai-bridge/server/cases/case-register.mjs',
      '[swarm-plan-v1] state=complete disposition=ready_for_serialized_implementation',
      now,
      now
    ).lastInsertRowid)
    db.close()

    const out = execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(readyTaskId),
      '--run-id', 'run-1',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-1',
      '--idempotency-key', 'lease-cli-test-1'
    ], { encoding: 'utf8' })

    const lease = JSON.parse(out)
    assert.equal(lease.taskId, readyTaskId)
    assert.deepEqual(lease.allowlist.files, [
      { repositoryId: 4, path: 'README.md', operations: ['MODIFY'] }
    ])
    assert.equal(lease.repositories.find(r => r.repositoryId === 4).worktreePath, wt)
    const live = createDatabase(dbPath)
    const peer = createDatabase(dbPath)
    try {
      const identity = { taskId: readyTaskId, projectId: 'curl-ai-bridge', ownerId: 'worker-1' }
      assert.throws(() => live.writerLeaseGuard.withFencedMutation(lease.leaseId, lease.fencingGeneration, {repositoryId:4,path:"README.md",operation:"MODIFY"}, "bad"), /writer_task_identity_required/)
      const write = (content, opts = identity) => live.writerLeaseGuard.withFencedMutation(
        lease.leaseId, lease.fencingGeneration, {repositoryId:4,path:'README.md',operation:'MODIFY'}, content, opts)
      assert.throws(() => write('bad', {...identity, taskId: blockedTaskId}), /task_scope_mismatch/)
      assert.throws(() => write('bad', {...identity, projectId: 'other'}), /project_mismatch/)
      write('ok')
      assert.equal(readFileSync(join(cabRepo, 'README.md'), 'utf8'), '# test\n')
      const link = peer.db.prepare('UPDATE tasks SET worktree_path=? WHERE id=?')
      assert.throws(() => write(() => { link.run('other', readyTaskId); return 'bad' }), /task_worktree_mismatch/)
      link.run(wt, readyTaskId)
      assert.throws(() => write(() => {
        peer.db.prepare('DELETE FROM git_worktrees WHERE worktree_path=?').run(wt)
        return 'bad'
      }), /worktree_not_registered/)
      assert.equal(readFileSync(join(wt, 'README.md'), 'utf8'), 'ok')
      assert.ok(!readdirSync(wt).some(name => name.startsWith('.writer-')))
    } finally { peer.close(); live.close() }

    assert.throws(() => execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(blockedTaskId),
      '--run-id', 'run-2',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-2'
    ], { encoding: 'utf8', stdio: 'pipe' }), /task_blocked/)

    // AUTH-C-308: with a recorded operator grant (unblock:board-task) in an
    // isolated authority state (SWARM_STATE_DIR temp), a blocked task acquires
    // — but only with --unblock-reason. Fail-closed without it.
    const stateDir = join(dir, 'state')
    mkdirSync(join(stateDir, 'identity'), { recursive: true })
    writeFileSync(join(stateDir, 'identity', 'authority-state.json'), JSON.stringify({
      schema: 'auth-authority/v1',
      operator: { id: 'sunilkr', bootstrappedAt: now },
      delegations: [],
      authorizations: [{ action: 'unblock:board-task', resourceScope: '*', grantedAt: now }]
    }))
    assert.throws(() => execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(blockedTaskId),
      '--run-id', 'run-3',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-3'
    ], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, SWARM_STATE_DIR: stateDir } }), /unblock_reason_required/)
    // Only one active lease per project: release run-1's before the unblock acquire.
    execFileSync(process.execPath, [
      cliPath, 'release',
      '--db', dbPath,
      '--lease', lease.leaseId,
      '--generation', String(lease.fencingGeneration),
      '--owner', 'worker-1'
    ], { encoding: 'utf8', stdio: 'pipe' })
    const unblockLease = JSON.parse(execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(blockedTaskId),
      '--run-id', 'run-4',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-4',
      '--unblock-reason', 'operator-ratified: AUTH-C-308 implementation complete'
    ], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, SWARM_STATE_DIR: stateDir } }))
    assert.equal(unblockLease.taskId, blockedTaskId)
    assert.deepEqual(unblockLease.allowlist.files, [])

    // Bootstrap-link rejects already-linked tasks, and grants no file-write authority for unlinked tasks.
    assert.throws(() => execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(readyTaskId),
      '--run-id', 'run-5',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-5',
      '--bootstrap-link'
    ], { encoding: 'utf8', stdio: 'pipe' }), /writer_bootstrap_link_already_linked/)

    const unlinkedDb = createDatabase(dbPath)
    unlinkedDb.db.prepare("UPDATE tasks SET worktree_path='' WHERE id=?").run(readyTaskId)
    unlinkedDb.close()
    execFileSync(process.execPath, [
      cliPath, 'release',
      '--db', dbPath,
      '--lease', unblockLease.leaseId,
      '--generation', String(unblockLease.fencingGeneration),
      '--owner', 'worker-1'
    ], { encoding: 'utf8', stdio: 'pipe' })

    const bootstrapLease = JSON.parse(execFileSync(process.execPath, [
      cliPath, 'acquire',
      '--db', dbPath,
      '--task', String(readyTaskId),
      '--run-id', 'run-6',
      '--worker-id', 'worker-1',
      '--auth-ref', 'AUTH-TEST-6',
      '--bootstrap-link'
    ], { encoding: 'utf8', stdio: 'pipe' }))
    assert.equal(bootstrapLease.taskId, readyTaskId)
    assert.deepEqual(bootstrapLease.allowlist.files, [])
    assert.deepEqual(bootstrapLease.allowlist.mutations, ['tasks', 'task_events'])

    const guardDb = createDatabase(dbPath)
    try {
      assert.throws(() => guardDb.writerLeaseGuard.withFencedMutation(
        bootstrapLease.leaseId,
        bootstrapLease.fencingGeneration,
        { repositoryId: 4, path: 'README.md', operation: 'MODIFY' },
        'blocked',
        { taskId: readyTaskId, projectId: 'curl-ai-bridge', ownerId: 'worker-1' }
      ), /writer_task_worktree_mismatch|writer_path_not_allowlisted/)
      assert.throws(() => guardDb.writerLeaseGuard.assertCurrentWriterLease(
        bootstrapLease.leaseId,
        bootstrapLease.fencingGeneration - 1,
        [],
        { taskId: readyTaskId, projectId: 'curl-ai-bridge', ownerId: 'worker-1' }
      ), /writer_lease_stale_generation/)
    } finally {
      guardDb.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

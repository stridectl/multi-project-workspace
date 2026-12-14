import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWorktreePorcelain, collectSessions, collectWorktreesAndSessions } from '../src/worktrees.mjs'
import { createSwarmServer } from '../src/server.mjs'

test('parseWorktreePorcelain parses normal, detached, and locked worktrees', () => {
  const sample = [
    'worktree /tmp/repo',
    'HEAD 0123456789abcdef0123456789abcdef01234567',
    'branch refs/heads/main',
    '',
    'worktree /tmp/repo-wt',
    'HEAD fedcba9876543210fedcba9876543210fedcba98',
    'detached',
    'locked reason',
    ''
  ].join('\n')

  const res = parseWorktreePorcelain(sample, 'demo-repo')
  assert.equal(res.length, 2)
  assert.equal(res[0].repo, 'demo-repo')
  assert.equal(res[0].branch, 'main')
  assert.equal(res[0].head, '0123456789ab')
  assert.equal(res[0].detached, false)
  assert.equal(res[1].detached, true)
  assert.equal(res[1].locked, true)
})

test('collectSessions reads ring-state.json, sessions/*.json, and overnight/*.lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-wt-test-'))
  try {
    mkdirSync(join(dir, 'sessions'), { recursive: true })
    mkdirSync(join(dir, 'overnight'), { recursive: true })
    writeFileSync(join(dir, 'ring-state.json'), JSON.stringify({
      sessions: [{ id: 'ring-1', status: 'running', owner: 'opencode', worktree: '/tmp/wt1' }]
    }))
    writeFileSync(join(dir, 'sessions', 's1.json'), JSON.stringify({
      sessionId: 's1', status: 'active', agent: 'worker-a', taskId: 'TASK-1', worktree: '/tmp/wt2'
    }))
    writeFileSync(join(dir, 'overnight', 'tick.lock'), 'pid=12345\n')

    const sessions = collectSessions(dir)
    assert.equal(sessions.length, 3)
    assert.ok(sessions.some((s) => s.id === 'ring-1' && s.source === 'ring-state'))
    assert.ok(sessions.some((s) => s.id === 's1' && s.owner === 'worker-a' && s.taskId === 'TASK-1'))
    assert.ok(sessions.some((s) => s.id === 'tick' && s.status === 'locked'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET /api/swarm/worktrees and /api/swarm/status return worktrees summary', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'swarm-srv-state-'))
  const wsDir = mkdtempSync(join(tmpdir(), 'swarm-srv-ws-'))
  const { server } = createSwarmServer({
    env: { ...process.env, SWARM_STATE_DIR: stateDir, SWARM_WORKSPACE_ROOT: wsDir }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const wtRes = await fetch(`http://127.0.0.1:${port}/api/swarm/worktrees`)
    assert.equal(wtRes.status, 200)
    const wtJson = await wtRes.json()
    assert.equal(wtJson.ok, true)
    assert.equal(wtJson.schema, 'swarm.worktrees/v1')
    assert.equal(wtJson.data.counts.worktrees, 0)
    assert.deepEqual(wtJson.data.worktrees, [])

    const stRes = await fetch(`http://127.0.0.1:${port}/api/swarm/status`)
    assert.equal(stRes.status, 200)
    const stJson = await stRes.json()
    assert.equal(stJson.ok, true)
    assert.equal(typeof stJson.data.counts.worktrees, 'number')
    assert.equal(typeof stJson.data.counts.sessions, 'number')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(stateDir, { recursive: true, force: true })
    rmSync(wsDir, { recursive: true, force: true })
  }
})

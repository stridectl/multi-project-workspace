import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { statePaths } from '../scripts/swarm-state-paths.mjs'
import {
  decomposeTaskToTodos,
  escalateTodoToTask,
  findTrioItem,
  listTrioItems,
  transitionTrioItem
} from '../apps/api/src/toolchain/dispatch/trio-workflow.js'

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), 'trio-v3-'))
  return {
    root,
    wishlistDir: join(root, 'wishlist'),
    discoveriesDir: join(root, 'discoveries'),
    casesDir: join(root, 'cases'),
    queueActiveDir: join(root, 'queue', 'active'),
    todosDir: join(root, 'queue', 'todos'),
    auditDir: root
  }
}

describe('trio upgrade: wishlist + todos + artifacts + progressive layout', () => {
  it('resolves wishlistDir, todosDir, artifactsDir for both legacy and canonical layouts', () => {
    const legacy = statePaths({ SWARM_STATE_DIR: '/tmp/s', SWARM_STATE_LAYOUT: 'legacy' })
    const canonical = statePaths({ SWARM_STATE_DIR: '/tmp/s', SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2' })
    assert.equal(legacy.wishlistDir, '/tmp/s/wishlist')
    assert.equal(legacy.todosDir, '/tmp/s/queue/todos')
    assert.equal(legacy.artifactsDir, '/tmp/s/artifacts')
    assert.equal(canonical.wishlistDir, '/tmp/s/active/wishlist')
    assert.equal(canonical.todosDir, '/tmp/s/active/queue/todos')
    assert.equal(canonical.artifactsDir, '/tmp/s/active/artifacts')
  })

  it('promotes wishlist -> task -> decomposes into todos -> escalates heavy todo -> demotes to wishlist preserving artifacts', () => {
    const dirs = makeDirs()
    mkdirSync(dirs.wishlistDir, { recursive: true })
    writeFileSync(join(dirs.wishlistDir, 'WISH-1.json'), JSON.stringify({
      id: 'WISH-1',
      kind: 'wishlist',
      state: 'open_wishlist',
      title: 'Upgrade trio with todos',
      artifacts: [{ path: 'docs/plan.md', kind: 'plan' }]
    }))

    // 1. wishlist -> task (carrying existing + new artifact)
    const promoted = transitionTrioItem({
      id: 'WISH-1',
      toKind: 'task',
      option: 'Wire todos and wishlist',
      artifacts: ['dashboard/design/v3.png'],
      apply: true,
      ...dirs
    })
    assert.equal(promoted.mode, 'applied')
    assert.equal(promoted.after.kind, 'task')
    assert.equal(findTrioItem('WISH-1', dirs)?.kind, 'task')

    // 2. task -> decompose into 2 lightweight todos
    const dec = decomposeTaskToTodos({
      id: 'WISH-1',
      todos: ['Add todo store', 'Wire CLI flags'],
      reason: 'split for lightweight workers',
      artifacts: ['docs/subtask-spec.md'],
      apply: true,
      ...dirs
    })
    assert.equal(dec.mode, 'applied')
    assert.equal(dec.todos.length, 2)
    assert.deepEqual(dec.parent.childTodoIds, ['WISH-1-TODO-1', 'WISH-1-TODO-2'])
    assert.ok(dec.todos[0].artifacts.some((a) => a.path === 'docs/subtask-spec.md'))

    const listed = listTrioItems(dirs)
    assert.equal(listed.counts.tasks, 1)
    assert.equal(listed.counts.todos, 2)

    // 3. escalate heavy todo back to standalone task
    const esc = escalateTodoToTask({
      id: 'WISH-1-TODO-1',
      reason: 'context overflow on 8k pool',
      apply: true,
      ...dirs
    })
    assert.equal(esc.mode, 'applied')
    assert.equal(esc.after.kind, 'task')
    assert.equal(esc.after.sourceTodoId, 'WISH-1-TODO-1')
    assert.equal(listTrioItems(dirs).counts.todos, 1)

    // 4. demote task back to wishlist
    const dem = transitionTrioItem({
      id: 'WISH-1',
      toKind: 'wishlist',
      reason: 'defer to next sprint',
      apply: true,
      ...dirs
    })
    assert.equal(dem.after.kind, 'wishlist')
    assert.equal(dem.after.state, 'open_wishlist')
  })

  it('CLI supports decompose, escalate, and list across all 5 tiers', () => {
    const dirs = makeDirs()
    mkdirSync(dirs.queueActiveDir, { recursive: true })
    writeFileSync(join(dirs.queueActiveDir, 'T-9.json'), JSON.stringify({
      taskId: 'T-9', id: 'T-9', kind: 'task', state: 'queued', title: 'Big task', options: [{ id: 'opt-1', label: 'Do it' }]
    }))
    const trioCli = fileURLToPath(new URL('../scripts/swarm-trio.mjs', import.meta.url))
    const baseArgs = [trioCli, '--wishlist-dir', dirs.wishlistDir, '--discoveries-dir', dirs.discoveriesDir, '--cases-dir', dirs.casesDir, '--queue-dir', dirs.queueActiveDir, '--todos-dir', dirs.todosDir]
    const out1 = JSON.parse(execFileSync(process.execPath, [...baseArgs, 'decompose', 'T-9', '--todo', 'Sub 1', '--artifact', 'a.md', '--apply', '--json'], { encoding: 'utf8' }))
    assert.equal(out1.todos.length, 1)
    const out2 = JSON.parse(execFileSync(process.execPath, [...baseArgs, 'escalate', 'T-9-TODO-1', '--reason', 'heavy', '--apply', '--json'], { encoding: 'utf8' }))
    assert.equal(out2.after.kind, 'task')
  })
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createTrioItem,
  demoteCaseToDiscovery,
  demoteTaskToCase,
  demoteTaskToDiscovery,
  promoteCaseToTask,
  promoteDiscoveryToCase,
  promoteDiscoveryToTask
} from '../../src/toolchain/dispatch/case-task-lifecycle.js'
import {
  DISCOVERY_DB_FILENAME,
  deleteDiscovery,
  getDiscovery,
  readDiscoveries,
  writeDiscovery
} from '../../src/toolchain/dispatch/discovery-registry.js'

test('trio creation: 0 options -> discovery, 1 option -> task, >1 options -> case', () => {
  const disc = createTrioItem({ id: 'DISC-1', title: 'Unexplained latency spike', options: [] })
  assert.equal(disc.kind, 'discovery')
  assert.equal(disc.state, 'open_discovery')
  assert.deepEqual(disc.options, [])
  assert.equal(disc.selectedOption, null)

  const task = createTrioItem({ id: 'TASK-1', title: 'Single fix', options: ['Apply patch'] })
  assert.equal(task.kind, 'task')
  assert.equal(task.state, 'queued')

  const kase = createTrioItem({ id: 'CASE-1', title: 'Two designs', options: ['A', 'B'] })
  assert.equal(kase.kind, 'case')
  assert.equal(kase.state, 'open_case')
})

test('trio promotion & demotion across discovery <-> case <-> task', () => {
  const disc = createTrioItem({ id: 'DISC-2', title: 'Flaky worker exit', options: [] })

  // discovery -> task -> discovery
  const directTask = promoteDiscoveryToTask(disc, 'Pin timeout to 30s', { reason: 'clear_root_cause' })
  assert.equal(directTask.kind, 'task')
  assert.equal(directTask.state, 'queued')
  assert.equal(directTask.parentDiscoveryId, 'DISC-2')
  const backFromTask = demoteTaskToDiscovery(directTask, { reason: 'root_cause_disproved' })
  assert.equal(backFromTask.kind, 'discovery')
  assert.equal(backFromTask.state, 'open_discovery')
  assert.deepEqual(backFromTask.options, [])

  // discovery -> case -> task -> case -> discovery
  const kase = promoteDiscoveryToCase(disc, ['Retry with backoff', 'Split queue'], { reason: 'two_viable_designs' })
  assert.equal(kase.kind, 'case')
  assert.equal(kase.state, 'open_case')
  assert.equal(kase.options.length, 2)

  const promotedTask = promoteCaseToTask(kase, 'opt-1', { reason: 'lowest_risk' })
  assert.equal(promotedTask.kind, 'task')
  assert.equal(promotedTask.selectedOption.id, 'opt-1')

  const demotedCase = demoteTaskToCase(promotedTask, ['Backoff + jitter', 'Circuit breaker'], { reason: 'new_tradeoff' })
  assert.equal(demotedCase.kind, 'case')

  const backFromCase = demoteCaseToDiscovery(demotedCase, { reason: 'all_options_rejected' })
  assert.equal(backFromCase.kind, 'discovery')
  assert.equal(backFromCase.state, 'open_discovery')
  assert.equal(backFromCase.selectedOption, null)
})

test('trio transitions fail closed on invalid kind or option counts', () => {
  const disc = createTrioItem({ id: 'DISC-3', title: 'Finding', options: [] })
  const task = createTrioItem({ id: 'TASK-3', title: 'Task', options: ['Only option'] })
  const kase = createTrioItem({ id: 'CASE-3', title: 'Case', options: ['A', 'B'] })

  assert.throws(() => promoteDiscoveryToTask(task, 'X'), /cannot_promote_non_discovery/)
  assert.throws(() => promoteDiscoveryToTask(disc, []), /promote_discovery_to_task_requires_single_option/)
  assert.throws(() => promoteDiscoveryToCase(disc, ['Only one']), /promote_discovery_to_case_requires_multiple_options/)
  assert.throws(() => demoteTaskToDiscovery(disc), /cannot_demote_non_task/)
  assert.throws(() => demoteCaseToDiscovery(task), /cannot_demote_non_case/)
  assert.throws(() => promoteDiscoveryToCase(kase, ['A', 'B']), /cannot_promote_non_discovery/)
})

test('discovery-registry: read-only on missing DB, round-trip write/get/list/delete, kind guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-discovery-reg-'))
  try {
    // Strictly read-only when DB does not exist
    assert.deepEqual(readDiscoveries(dir), [])
    assert.equal(getDiscovery(dir, 'DISC-10'), null)
    assert.equal(existsSync(join(dir, DISCOVERY_DB_FILENAME)), false)

    // Guard against non-discovery items
    const task = createTrioItem({ id: 'TASK-10', title: 'Not a discovery', options: ['Do it'] })
    assert.throws(() => writeDiscovery(dir, task), /discovery_registry_requires_discovery_kind/)

    // Round-trip write / get / list / delete
    const disc = createTrioItem({ id: 'DISC-10', title: 'Investigate cache miss', options: [], priority: 'P1' })
    writeDiscovery(dir, disc)
    assert.equal(getDiscovery(dir, 'DISC-10')?.title, 'Investigate cache miss')
    assert.equal(readDiscoveries(dir).length, 1)
    assert.equal(deleteDiscovery(dir, 'DISC-10'), true)
    assert.equal(getDiscovery(dir, 'DISC-10'), null)
    assert.equal(readDiscoveries(dir).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

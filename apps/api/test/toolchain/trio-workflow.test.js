import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTrioItem } from '../../src/toolchain/dispatch/case-task-lifecycle.js'
import { getDiscovery, writeDiscovery } from '../../src/toolchain/dispatch/discovery-registry.js'
import { readCase, writeCase } from '../../src/toolchain/dispatch/case-registry.js'
import {
  findTrioItem,
  listTrioItems,
  transitionTrioItem
} from '../../src/toolchain/dispatch/trio-workflow.js'

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), 'swarm-trio-workflow-'))
  return {
    root,
    discoveriesDir: join(root, 'discoveries'),
    casesDir: join(root, 'cases'),
    queueActiveDir: join(root, 'queue-active')
  }
}

test('trio-workflow: dry-run never mutates stores; apply executes full discovery <-> case <-> task cycle', () => {
  const dirs = makeDirs()
  try {
    const disc = createTrioItem({ id: 'TRIO-1', title: 'Flaky worker exit', options: [], priority: 'P1' })
    writeDiscovery(dirs.discoveriesDir, disc)

    // Dry-run discovery -> task leaves discovery untouched
    const dry = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'task',
      option: 'Pin timeout to 30s',
      reason: 'clear_root_cause',
      apply: false,
      ...dirs
    })
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.after.kind, 'task')
    assert.ok(getDiscovery(dirs.discoveriesDir, 'TRIO-1'))
    assert.equal(existsSync(join(dirs.queueActiveDir, 'TRIO-1.json')), false)

    // Apply discovery -> task
    const toTask = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'task',
      option: 'Pin timeout to 30s',
      reason: 'clear_root_cause',
      apply: true,
      ...dirs
    })
    assert.equal(toTask.mode, 'applied')
    assert.equal(getDiscovery(dirs.discoveriesDir, 'TRIO-1'), null)
    assert.equal(existsSync(join(dirs.queueActiveDir, 'TRIO-1.json')), true)
    assert.equal(findTrioItem('TRIO-1', dirs)?.kind, 'task')

    // Apply task -> case
    const toCase = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'case',
      options: ['Pin timeout to 30s', 'Use exponential backoff'],
      reason: 'two_viable_designs',
      apply: true,
      ...dirs
    })
    assert.equal(toCase.after.kind, 'case')
    assert.equal(existsSync(join(dirs.queueActiveDir, 'TRIO-1.json')), false)
    assert.equal(readCase(dirs.casesDir, 'TRIO-1')?.options.length, 2)

    // Apply case -> task
    const backToTask = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'task',
      optionId: 'opt-2',
      reason: 'backoff_safer',
      apply: true,
      ...dirs
    })
    assert.equal(backToTask.after.kind, 'task')
    assert.equal(backToTask.after.selectedOption.id, 'opt-2')
    assert.equal(readCase(dirs.casesDir, 'TRIO-1'), null)
    assert.equal(existsSync(join(dirs.queueActiveDir, 'TRIO-1.json')), true)

    // Apply task -> discovery
    const backToDisc = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'discovery',
      reason: 'root_cause_disproved',
      apply: true,
      ...dirs
    })
    assert.equal(backToDisc.after.kind, 'discovery')
    assert.equal(existsSync(join(dirs.queueActiveDir, 'TRIO-1.json')), false)
    assert.equal(getDiscovery(dirs.discoveriesDir, 'TRIO-1')?.state, 'open_discovery')

    // Apply discovery -> case -> discovery
    transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'case',
      options: ['Option A', 'Option B'],
      apply: true,
      ...dirs
    })
    assert.equal(listTrioItems(dirs).counts.cases, 1)
    assert.equal(listTrioItems(dirs).counts.discoveries, 0)

    transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'discovery',
      reason: 'all_options_rejected',
      apply: true,
      ...dirs
    })
    assert.equal(listTrioItems(dirs).counts.cases, 0)
    assert.equal(listTrioItems(dirs).counts.discoveries, 1)
  } finally {
    rmSync(dirs.root, { recursive: true, force: true })
  }
})

test('trio-workflow: fails closed on missing ID and duplicate ID across stores', () => {
  const dirs = makeDirs()
  try {
    assert.throws(
      () => transitionTrioItem({ id: 'MISSING-1', toKind: 'task', option: 'Do it', ...dirs }),
      /trio_item_not_found:MISSING-1/
    )

    // Inject duplicate ID across discoveries and cases
    writeDiscovery(dirs.discoveriesDir, createTrioItem({ id: 'DUP-1', title: 'Dup', options: [] }))
    writeCase(dirs.casesDir, createTrioItem({ id: 'DUP-1', title: 'Dup', options: ['A', 'B'] }))
    assert.throws(
      () => findTrioItem('DUP-1', dirs),
      /trio_duplicate_id_across_stores:DUP-1:discovery,case/
    )
  } finally {
    rmSync(dirs.root, { recursive: true, force: true })
  }
})

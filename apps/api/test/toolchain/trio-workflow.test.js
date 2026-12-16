import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTrioItem } from '../../src/toolchain/dispatch/case-task-lifecycle.js'
import { getDiscovery, writeDiscovery } from '../../src/toolchain/dispatch/discovery-registry.js'
import { readCase, writeCase } from '../../src/toolchain/dispatch/case-registry.js'
import {
  disposeDiscovery,
  findTrioItem,
  listTrioItems,
  transitionTrioItem,
  verifyTask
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
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-TRIO-1.json')), false)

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
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-TRIO-1.json')), true)
    assert.equal(findTrioItem('TRIO-1', dirs)?.kind, 'task')

    // Promotion must land a queue-native, executable record: no legacy id, real
    // jobs, and a revision a later tick can CAS against.
    const promoted = JSON.parse(readFileSync(join(dirs.queueActiveDir, 'task-TRIO-1.json'), 'utf8'))
    assert.equal(Object.prototype.hasOwnProperty.call(promoted, 'id'), false)
    assert.ok(Array.isArray(promoted.jobs) && promoted.jobs.length > 0, 'promotion must emit executable jobs')
    assert.ok(Number.isInteger(promoted.queue?.revision) && promoted.queue.revision >= 1, 'queue write must stamp a revision')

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
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-TRIO-1.json')), false)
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
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-TRIO-1.json')), true)

    // Apply task -> discovery
    const backToDisc = transitionTrioItem({
      id: 'TRIO-1',
      toKind: 'discovery',
      reason: 'root_cause_disproved',
      apply: true,
      ...dirs
    })
    assert.equal(backToDisc.after.kind, 'discovery')
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-TRIO-1.json')), false)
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

test('trio-workflow: non-destructive discovery dispositions (defer/reject) preserve record and block terminal re-disposition', () => {
  const dirs = makeDirs()
  try {
    writeDiscovery(dirs.discoveriesDir, createTrioItem({ id: 'DISC-D1', title: 'Noisy alert', options: [], origin: 'agent' }))

    // Defer in dry-run, then apply
    const dryDefer = disposeDiscovery({ id: 'DISC-D1', disposition: 'deferred', reason: 'wait_for_q2', apply: false, ...dirs })
    assert.equal(dryDefer.mode, 'dry-run')
    assert.equal(getDiscovery(dirs.discoveriesDir, 'DISC-D1')?.state, 'open_discovery')

    const appliedDefer = disposeDiscovery({ id: 'DISC-D1', disposition: 'deferred', reason: 'wait_for_q2', apply: true, ...dirs })
    assert.equal(appliedDefer.after.state, 'deferred')
    assert.ok(appliedDefer.after.contentHash)

    // Deferred can be rejected (terminal), and record stays in discoveries.sqlite
    const rejected = disposeDiscovery({ id: 'DISC-D1', disposition: 'rejected', reason: 'wont_fix', actor: 'operator', apply: true, ...dirs })
    assert.equal(rejected.after.state, 'rejected')
    assert.equal(getDiscovery(dirs.discoveriesDir, 'DISC-D1')?.state, 'rejected')

    // Terminal rejected discovery cannot be re-disposed or promoted
    assert.throws(
      () => disposeDiscovery({ id: 'DISC-D1', disposition: 'deferred', apply: true, ...dirs }),
      /discovery_already_terminal:DISC-D1:rejected/
    )
    assert.throws(
      () => transitionTrioItem({ id: 'DISC-D1', toKind: 'task', option: 'Do it', apply: true, ...dirs }),
      /illegal_source_state:discovery>task:rejected/
    )
  } finally {
    rmSync(dirs.root, { recursive: true, force: true })
  }
})

test('trio-workflow: authority-negative stamp, contentHash, permissionClass/scope, and verification-gated demotion', () => {
  const dirs = makeDirs()
  try {
    writeDiscovery(dirs.discoveriesDir, createTrioItem({ id: 'SCOPE-1', title: 'Fix parser', options: [] }))

    const promoted = transitionTrioItem({
      id: 'SCOPE-1',
      toKind: 'task',
      option: 'Patch parser.js',
      permissionClass: 'MUTATE',
      scope: ['src/parser.js', 'test/parser.test.js', 'src/parser.js'],
      reason: 'scoped_fix',
      apply: true,
      ...dirs
    })
    assert.deepEqual(promoted.after.authority, {
      grants_dispatch_authority: false,
      grants_execution_authority: false
    })
    assert.match(promoted.after.contentHash, /^[0-9a-f]{64}$/)
    assert.equal(promoted.after.permissionClass, 'MUTATE')
    assert.deepEqual(promoted.after.scope, ['src/parser.js', 'test/parser.test.js'])

    // Inconclusive verification with chained demotion to case
    const verified = verifyTask({
      id: 'SCOPE-1',
      verdict: 'inconclusive',
      verifierKind: 'system',
      evidenceRefs: ['ci:run-42'],
      demoteTo: 'case',
      options: ['Rewrite lexer', 'Keep regex patch'],
      reason: 'flaky_edge_case',
      apply: true,
      ...dirs
    })
    assert.equal(verified.recommendedDemotion, 'case')
    assert.equal(verified.demotedTo, 'case')
    assert.equal(verified.after.kind, 'case')
    assert.equal(readCase(dirs.casesDir, 'SCOPE-1')?.options.length, 2)
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-SCOPE-1.json')), false)
  } finally {
    rmSync(dirs.root, { recursive: true, force: true })
  }
})

test('trio-workflow: dual-shape task reads, list dedupes preferring task-, stem-derived id strips task-', () => {
  const dirs = makeDirs()
  try {
    mkdirSync(dirs.queueActiveDir, { recursive: true })
    const job = [{ id: 'j1', type: 'plan', status: 'pending' }]
    writeFileSync(join(dirs.queueActiveDir, 'DUPE-T.json'), JSON.stringify({
      taskId: 'DUPE-T', state: 'queued', summary: 'bare', jobs: job, queue: { revision: 1 }
    }), 'utf8')
    writeFileSync(join(dirs.queueActiveDir, 'task-DUPE-T.json'), JSON.stringify({
      taskId: 'DUPE-T', state: 'queued', summary: 'task-shape', jobs: job, queue: { revision: 2 }
    }), 'utf8')
    writeFileSync(join(dirs.queueActiveDir, 'task-NOID.json'), JSON.stringify({
      state: 'queued', summary: 'no id fields', jobs: job
    }), 'utf8')
    writeFileSync(join(dirs.queueActiveDir, 'LEGACY-T.json'), JSON.stringify({
      taskId: 'LEGACY-T', state: 'queued', summary: 'legacy bare', jobs: job, queue: { revision: 1 }
    }), 'utf8')

    const listed = listTrioItems(dirs)
    assert.equal(listed.counts.tasks, 3, 'both DUPE-T shapes dedupe to one record')
    const dupe = listed.tasks.find((t) => t.taskId === 'DUPE-T')
    assert.equal(dupe.summary, 'task-shape', 'task- shape wins in listing')
    assert.ok(listed.tasks.some((t) => t.id === 'NOID' && t.taskId === 'NOID'), 'stem-derived id strips one task- prefix')
    assert.equal(findTrioItem('LEGACY-T', dirs)?.kind, 'task', 'legacy bare shape readable by id lookup')

    // Demoting the deduped task removes both filename-shape files.
    transitionTrioItem({
      id: 'DUPE-T',
      toKind: 'discovery',
      reason: 'root_cause_disproved',
      apply: true,
      ...dirs
    })
    assert.equal(existsSync(join(dirs.queueActiveDir, 'DUPE-T.json')), false)
    assert.equal(existsSync(join(dirs.queueActiveDir, 'task-DUPE-T.json')), false)
  } finally {
    rmSync(dirs.root, { recursive: true, force: true })
  }
})

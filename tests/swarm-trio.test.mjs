import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  listTrioItems,
  findTrioItem,
  transitionTrioItem,
  disposeDiscovery,
  verifyTask
} from '../apps/api/src/toolchain/dispatch/trio-workflow.js';
import { getDiscovery, writeDiscovery } from '../apps/api/src/toolchain/dispatch/discovery-registry.js';
import { writeCase } from '../apps/api/src/toolchain/dispatch/case-registry.js';

function createTempDirs() {
  const base = mkdtempSync(join(tmpdir(), 'trio-test-'));
  return {
    base,
    discoveriesDir: join(base, 'discoveries'),
    casesDir: join(base, 'cases'),
    queueActiveDir: join(base, 'queue', 'active')
  };
}

function cleanup(dirs) {
  rmSync(dirs.base, { recursive: true, force: true });
}

function normalizeOptions(options = []) {
  return (Array.isArray(options) ? options : []).map((opt, idx) =>
    typeof opt === 'string'
      ? { id: `opt-${idx + 1}`, label: opt }
      : opt
  )
}

/**
 * Seed a discovery through the canonical SQLite registry.
 * The trio reader reads `discoveries.sqlite`, never a JSON file.
 */
function createDiscovery(dirs, id, overrides = {}) {
  const record = {
    id,
    kind: 'discovery',
    state: 'open_discovery',
    title: `Discovery ${id}`,
    priority: 'P2',
    options: [],
    selectedOption: null,
    history: [{ event: 'created_as_discovery', optionCount: 0, at: new Date().toISOString() }],
    ...overrides,
    kind: 'discovery'
  }
  return writeDiscovery(dirs.discoveriesDir, record)
}

/**
 * Seed a case through the canonical SQLite registry. Cases may legitimately
 * carry zero options (a `case` awaiting resolution), so `kind`/`state` are
 * pinned rather than delegated to `createTrioItem`, which would create a
 * discovery for an empty option list.
 */
function createCase(dirs, id, overrides = {}) {
  const options = normalizeOptions(overrides.options ?? [])
  const record = {
    id,
    kind: 'case',
    state: 'open_case',
    title: `Case ${id}`,
    priority: 'P2',
    options,
    selectedOption: null,
    findings: {},
    history: [{ event: 'created_as_case', optionCount: options.length, at: new Date().toISOString() }],
    ...overrides,
    kind: 'case',
    state: 'open_case',
    options
  }
  return writeCase(dirs.casesDir, record)
}

/**
 * Tasks live in the JSON queue (`active/queue/active/<id>.json`); there is no
 * SQLite task registry, so the queue file is the canonical task store.
 */
function createTask(dirs, id, overrides = {}) {
  mkdirSync(dirs.queueActiveDir, { recursive: true });
  const record = {
    id,
    kind: 'task',
    state: 'queued',
    title: `Task ${id}`,
    priority: 'P2',
    options: [],
    ...overrides
  };
  writeFileSync(join(dirs.queueActiveDir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

describe('swarm-trio.mjs / trio-workflow', () => {
  let dirs;

  beforeEach(() => {
    dirs = createTempDirs();
  });

  afterEach(() => {
    cleanup(dirs);
  });

  describe('listTrioItems', () => {
    test('returns empty counts when all stores are empty', () => {
      const res = listTrioItems(dirs);
      assert.deepEqual(res.counts, { wishlists: 0, discoveries: 0, cases: 0, tasks: 0, todos: 0 });
      assert.deepEqual(res.discoveries, []);
      assert.deepEqual(res.cases, []);
      assert.deepEqual(res.tasks, []);
    });

    test('lists discoveries, cases, and tasks across all stores', () => {
      createDiscovery(dirs, 'disc-1', { title: 'First Discovery' });
      createDiscovery(dirs, 'disc-2', { title: 'Second Discovery' });
      createCase(dirs, 'case-1', { title: 'First Case', options: [{ id: 'opt-1', label: 'Option 1' }] });
      createTask(dirs, 'task-1', { title: 'First Task' });

      const res = listTrioItems(dirs);
      assert.equal(res.counts.discoveries, 2);
      assert.equal(res.counts.cases, 1);
      assert.equal(res.counts.tasks, 1);
      assert.deepEqual(res.discoveries.map((item) => item.id).sort(), ['disc-1', 'disc-2']);
      assert.deepEqual(res.cases.map((item) => item.id), ['case-1']);
      assert.deepEqual(res.tasks.map((item) => item.id), ['task-1']);
    });

    test('filters by kind', () => {
      createDiscovery(dirs, 'disc-1');
      createCase(dirs, 'case-1');
      createTask(dirs, 'task-1');

      const discOnly = listTrioItems({ ...dirs, kind: 'discovery' });
      assert.equal(discOnly.counts.discoveries, 1);
      assert.equal(discOnly.counts.cases, 0);
      assert.equal(discOnly.counts.tasks, 0);

      const caseOnly = listTrioItems({ ...dirs, kind: 'case' });
      assert.equal(caseOnly.counts.cases, 1);

      const taskOnly = listTrioItems({ ...dirs, kind: 'task' });
      assert.equal(taskOnly.counts.tasks, 1);
    });
  });

  describe('findTrioItem', () => {
    test('finds item in discoveries store', () => {
      createDiscovery(dirs, 'disc-1', { title: 'Test Discovery' });
      const found = findTrioItem('disc-1', dirs);
      assert.ok(found);
      assert.equal(found.kind, 'discovery');
      assert.equal(found.record.id, 'disc-1');
      assert.equal(found.record.title, 'Test Discovery');
    });

    test('finds item in cases store', () => {
      createCase(dirs, 'case-1', { title: 'Test Case' });
      const found = findTrioItem('case-1', dirs);
      assert.ok(found);
      assert.equal(found.kind, 'case');
    });

    test('finds item in tasks store', () => {
      createTask(dirs, 'task-1', { title: 'Test Task' });
      const found = findTrioItem('task-1', dirs);
      assert.ok(found);
      assert.equal(found.kind, 'task');
    });

    test('returns null for non-existent ID', () => {
      const found = findTrioItem('nonexistent', dirs);
      assert.equal(found, null);
    });

    test('throws on duplicate ID across stores', () => {
      createDiscovery(dirs, 'dup-1');
      createCase(dirs, 'dup-1');
      assert.throws(
        () => findTrioItem('dup-1', dirs),
        /trio_duplicate_id_across_stores:dup-1:discovery,case/
      );
    });

    test('sanitizes IDs with path traversal attempts', () => {
      createDiscovery(dirs, 'safe-id');
      assert.throws(
        () => findTrioItem('../etc/passwd', dirs),
        /invalid_trio_id/
      );
    });
  });

  describe('transitionTrioItem - dry-run promotions', () => {
    test('promotes discovery -> task (dry-run)', () => {
      createDiscovery(dirs, 'disc-1', { title: 'Promotable Discovery' });
      const res = transitionTrioItem({ id: 'disc-1', toKind: 'task', option: 'Implement feature', ...dirs });
      assert.equal(res.ok, true);
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.transition, 'discovery>task');
      assert.equal(res.fromKind, 'discovery');
      assert.equal(res.toKind, 'task');
      assert.equal(res.after.kind, 'task');
      assert.equal(res.after.state, 'queued');
      assert.ok(res.after.title.includes('Promotable Discovery'));
    });

    test('promotes discovery -> case with multiple options (dry-run)', () => {
      createDiscovery(dirs, 'disc-2', { title: 'Multi-option Discovery' });
      const res = transitionTrioItem({
        id: 'disc-2',
        toKind: 'case',
        options: ['Option A', 'Option B', 'Option C'],
        ...dirs
      });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.toKind, 'case');
      assert.equal(res.after.kind, 'case');
      assert.equal(res.after.options.length, 3);
      assert.equal(res.after.options[0].label, 'Option A');
    });

    test('promotes case -> task with option selection (dry-run)', () => {
      createCase(dirs, 'case-1', {
        title: 'Case with Options',
        options: [{ id: 'opt-1', label: 'Approach 1' }, { id: 'opt-2', label: 'Approach 2' }]
      });
      const res = transitionTrioItem({
        id: 'case-1',
        toKind: 'task',
        optionId: 'opt-1',
        ...dirs
      });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.transition, 'case>task');
      assert.equal(res.after.kind, 'task');
      assert.equal(res.after.selectedOption?.id, 'opt-1');
    });
  });

  describe('transitionTrioItem - dry-run demotions', () => {
    test('demotes task -> case (dry-run)', () => {
      createTask(dirs, 'task-1', { title: 'Demotable Task' });
      const res = transitionTrioItem({ id: 'task-1', toKind: 'case', options: ['Recovered option', 'Reassess root cause'], ...dirs });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.transition, 'task>case');
      assert.equal(res.toKind, 'case');
      assert.equal(res.after.kind, 'case');
    });

    test('demotes task -> discovery (dry-run)', () => {
      createTask(dirs, 'task-2', { title: 'Task to Discovery' });
      const res = transitionTrioItem({ id: 'task-2', toKind: 'discovery', ...dirs });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.transition, 'task>discovery');
      assert.equal(res.toKind, 'discovery');
      assert.equal(res.after.kind, 'discovery');
    });

    test('demotes case -> discovery (dry-run)', () => {
      createCase(dirs, 'case-1', { title: 'Case to Discovery' });
      const res = transitionTrioItem({ id: 'case-1', toKind: 'discovery', ...dirs });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.transition, 'case>discovery');
      assert.equal(res.toKind, 'discovery');
      assert.equal(res.after.kind, 'discovery');
    });
  });

  describe('transitionTrioItem - applied promotions (write-before-delete)', () => {
    test('applies discovery -> task promotion', () => {
      createDiscovery(dirs, 'disc-1', { title: 'Apply Promotion' });
      const res = transitionTrioItem({ id: 'disc-1', toKind: 'task', option: 'Do it', apply: true, ...dirs });
      assert.equal(res.mode, 'applied');
      assert.ok(existsSync(join(dirs.queueActiveDir, 'task-1.json')));
      assert.ok(!existsSync(join(dirs.discoveriesDir, 'disc-1.json')));
      const task = JSON.parse(readFileSync(join(dirs.queueActiveDir, 'task-1.json'), 'utf8'));
      assert.equal(task.kind, 'task');
      assert.equal(task.state, 'queued');
    });

    test('applies case -> task promotion with option', () => {
      createCase(dirs, 'case-1', {
        title: 'Case for Apply',
        options: [{ id: 'opt-1', label: 'Selected' }, { id: 'opt-2', label: 'Other' }]
      });
      const res = transitionTrioItem({ id: 'case-1', toKind: 'task', optionId: 'opt-1', apply: true, ...dirs });
      assert.equal(res.mode, 'applied');
      assert.ok(existsSync(join(dirs.queueActiveDir, 'task-case-1.json')));
      assert.ok(!existsSync(join(dirs.casesDir, 'case-1.json')));
    });
  });

  describe('transitionTrioItem - error handling', () => {
    test('throws on invalid promotion target', () => {
      createDiscovery(dirs, 'disc-1');
      assert.throws(
        () => transitionTrioItem({ id: 'disc-1', toKind: 'invalid', ...dirs }),
        /unknown_tier:invalid/
      );
    });

    test('throws on invalid demotion target', () => {
      createTask(dirs, 'task-1');
      assert.throws(
        () => transitionTrioItem({ id: 'task-1', toKind: 'invalid', ...dirs }),
        /unknown_tier:invalid/
      );
    });

    test('throws on illegal transition (discovery -> discovery)', () => {
      createDiscovery(dirs, 'disc-1');
      assert.throws(
        () => transitionTrioItem({ id: 'disc-1', toKind: 'discovery', ...dirs }),
        /illegal_transition/
      );
    });

    test('throws on missing item', () => {
      assert.throws(
        () => transitionTrioItem({ id: 'nonexistent', toKind: 'task', ...dirs }),
        /trio_item_not_found/
      );
    });

    test('throws on unsupported transition (case -> task without option)', () => {
      createCase(dirs, 'case-1', { options: [{ id: 'opt-1', label: 'Opt' }] });
      assert.throws(
        () => transitionTrioItem({ id: 'case-1', toKind: 'task', ...dirs }),
        /invalid_case_option:/
      );
    });
  });

  describe('disposeDiscovery - defer and dismiss', () => {
    test('defers discovery (dry-run)', () => {
      createDiscovery(dirs, 'disc-1', { state: 'open_discovery' });
      const res = disposeDiscovery({ id: 'disc-1', disposition: 'deferred', reason: 'Not now', apply: false, ...dirs });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.disposition, 'deferred');
      assert.equal(res.after.state, 'deferred');
    });

    test('dismisses discovery as rejected (dry-run)', () => {
      createDiscovery(dirs, 'disc-2', { state: 'open_discovery' });
      const res = disposeDiscovery({ id: 'disc-2', disposition: 'rejected', reason: 'Invalid', apply: false, ...dirs });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.disposition, 'rejected');
      assert.equal(res.after.state, 'rejected');
    });

    test('dismisses discovery as superseded (dry-run)', () => {
      createDiscovery(dirs, 'disc-3', { state: 'open_discovery' });
      const res = disposeDiscovery({ id: 'disc-3', disposition: 'superseded', reason: 'New finding', apply: false, ...dirs });
      assert.equal(res.disposition, 'superseded');
      assert.equal(res.after.state, 'superseded');
    });

    test('applies disposition change', () => {
      createDiscovery(dirs, 'disc-4', { state: 'open_discovery' });
      const res = disposeDiscovery({ id: 'disc-4', disposition: 'deferred', reason: 'Later', apply: true, ...dirs });
      assert.equal(res.mode, 'applied');
      const persisted = getDiscovery(dirs.discoveriesDir, 'disc-4');
      assert.ok(persisted);
      assert.equal(persisted.state, 'deferred');
      assert.equal(persisted.disposition.state, 'deferred');
    });

    test('throws on non-existent discovery', () => {
      assert.throws(
        () => disposeDiscovery({ id: 'nonexistent', disposition: 'deferred', ...dirs }),
        /trio_discovery_not_found/
      );
    });
  });

  describe('verifyTask', () => {
    test('records verification verdict (dry-run)', () => {
      createTask(dirs, 'task-1', { state: 'in_progress' });
      const res = verifyTask({
        id: 'task-1',
        verdict: 'passed',
        verifierKind: 'operator',
        evidenceRefs: ['pr-123'],
        reason: 'All checks pass',
        apply: false,
        ...dirs
      });
      assert.equal(res.mode, 'dry-run');
      assert.equal(res.verdict, 'passed');
      assert.ok(res.after.verifications.length >= 1);
      assert.equal(res.after.verifications[0].verdict, 'passed');
      assert.equal(res.after.verifications[0].verifierKind, 'operator');
    });

    test('verification with failed verdict recommends demotion (dry-run)', () => {
      createTask(dirs, 'task-2', { state: 'in_progress' });
      const res = verifyTask({
        id: 'task-2',
        verdict: 'failed',
        verifierKind: 'system',
        reason: 'Tests failed',
        apply: false,
        ...dirs
      });
      assert.equal(res.verdict, 'failed');
      assert.ok(res.recommendedDemotion === 'case' || res.recommendedDemotion === 'discovery');
    });

    test('verification with demoteTo chains demotion (dry-run)', () => {
      createTask(dirs, 'task-3', { state: 'in_progress' });
      const res = verifyTask({
        id: 'task-3',
        verdict: 'inconclusive',
        demoteTo: 'case',
        options: ['Fallback option', 'Reassess root cause'],
        apply: false,
        ...dirs
      });
      assert.equal(res.verdict, 'inconclusive');
      assert.equal(res.demotedTo, 'case');
      assert.equal(res.after.kind, 'case');
    });

    test('applies verification and persists task', () => {
      createTask(dirs, 'task-4', { state: 'in_progress' });
      const res = verifyTask({
        id: 'task-4',
        verdict: 'passed',
        apply: true,
        ...dirs
      });
      assert.equal(res.mode, 'applied');
      const persisted = JSON.parse(readFileSync(join(dirs.queueActiveDir, 'task-task-4.json'), 'utf8'));
      assert.equal(persisted.verifications[0].verdict, 'passed');
    });

    test('throws on missing task', () => {
      assert.throws(
        () => verifyTask({ id: 'nonexistent', verdict: 'passed', ...dirs }),
        /trio_task_not_found/
      );
    });

    test('throws on demoteTo for verified task', () => {
      createTask(dirs, 'task-5', { state: 'verified' });
      assert.throws(
        () => verifyTask({ id: 'task-5', verdict: 'passed', demoteTo: 'case', ...dirs }),
        /cannot_demote_verified_task/
      );
    });
  });

  describe('split-brain guard across all operations', () => {
    test('findTrioItem throws on duplicate ID', () => {
      createDiscovery(dirs, 'dup-1');
      createTask(dirs, 'dup-1');
      assert.throws(
        () => findTrioItem('dup-1', dirs),
        /trio_duplicate_id_across_stores:dup-1:discovery,task/
      );
    });

    test('transitionTrioItem throws on duplicate ID before transition', () => {
      createDiscovery(dirs, 'dup-2');
      createCase(dirs, 'dup-2');
      assert.throws(
        () => transitionTrioItem({ id: 'dup-2', toKind: 'task', ...dirs }),
        /trio_duplicate_id_across_stores/
      );
    });

    test('verifyTask is scoped to the task store (a case with the same ID is not a task)', () => {
      createCase(dirs, 'dup-3');
      assert.throws(
        () => verifyTask({ id: 'dup-3', verdict: 'passed', ...dirs }),
        /trio_task_not_found:/
      );
    });
  });
});
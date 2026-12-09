import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverCandidates, isActionableTodoComment, syncDiscoveredToQueue } from '../scripts/swarm-discover.mjs';
import { readDiscoveries } from '../apps/api/src/toolchain/dispatch/discovery-registry.js';
import { readCases } from '../apps/api/src/toolchain/dispatch/case-registry.js';
import { readQueue } from '../apps/api/src/toolchain/dispatch/job-queue.js';

test('TODO scanner accepts actual comments and rejects code references', () => {
  assert.equal(isActionableTodoComment('src/a.js:10:// TODO: handle retry'), true);
  assert.equal(isActionableTodoComment('src/a.py:10:# FIXME: close connection'), true);
  assert.equal(isActionableTodoComment("src/a.js:10:TODO: 'todo',"), false);
  assert.equal(isActionableTodoComment('src/a.js:10:if (record.todoId) {'), false);
});

test('routes candidates by option count into discovery, queue, or case registries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-routing-'));
  try {
    const queueDir = join(dir, 'queue');
    const caseDir = join(dir, 'cases');
    const discoveryDir = join(dir, 'discoveries');
    const candidates = [
      { taskId: 'zero-options', summary: 'No options', kind: 'discovery', priority: 'P2', options: [] },
      { taskId: 'one-option', summary: 'One option', kind: 'task', priority: 'P2', options: [{ id: 'keep', label: 'Keep' }] },
      { taskId: 'many-options', summary: 'Multiple options', kind: 'case', priority: 'P2', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }
    ];
    const result = syncDiscoveredToQueue(queueDir, candidates, {
      apply: true, caseDir, discoveryDir, reconcile: false
    });

    assert.deepEqual(result.discoveries, ['zero-options']);
    assert.deepEqual(result.created, ['one-option']);
    assert.deepEqual(result.cases, ['many-options']);
    assert.deepEqual(readDiscoveries(discoveryDir).map((item) => item.id), ['zero-options']);
    assert.deepEqual(readQueue(queueDir).map((item) => item.taskId), ['one-option']);
    assert.deepEqual(readCases(caseDir).map((item) => item.id), ['many-options']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

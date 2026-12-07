import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('swarm-direct.mjs uses lowercase entry before uppercase ENTRY', () => {
  const source = fs.readFileSync(new URL('../scripts/swarm-direct.mjs', import.meta.url), 'utf8');
  const lowerIdx = source.indexOf('entry');
  const upperIdx = source.indexOf('ENTRY');
  assert.ok(lowerIdx !== -1, 'lowercase entry not found');
  assert.ok(upperIdx !== -1, 'uppercase ENTRY not found');
  assert.ok(lowerIdx < upperIdx, 'lowercase entry must appear before uppercase ENTRY');
});

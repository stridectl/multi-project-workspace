import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('swarm-discover returns workspaceIndex by default', () => {
  const stdout = execFileSync(
    process.execPath,
    ['scripts/swarm-discover.mjs', '--mode', 'discover', '--json'],
    {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
    }
  );

  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, true);
  assert.notEqual(payload.workspaceIndex, null);
  assert.ok(payload.workspaceIndex.fileCount > 0);
});

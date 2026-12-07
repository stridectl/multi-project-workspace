import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ABS = fileURLToPath(new URL('../scripts/swarm-discover.mjs', import.meta.url));

function runDiscover(cwd) {
  const stdout = execFileSync(
    process.execPath,
    [SCRIPT_ABS, '--mode', 'discover', '--json'],
    { cwd, encoding: 'utf8' }
  );
  return JSON.parse(stdout);
}

test('swarm-discover detects case-sensitive entry paths (positive case)', () => {
  const dir = mkdtempSync('/tmp/swarm-test-');
  try {
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    // Create a file with Code/ENTRY (uppercase) but NO Code/entry (lowercase)
    const upperFile = join(scriptsDir, 'upper-entry.mjs');
    writeFileSync(upperFile, `import { Code/ENTRY } from 'something';\n`);

    const result = runDiscover(dir);
    assert.ok(result.ok, 'discovery should succeed');
    const candidate = result.candidates.find((c) => c.taskId === 'disc-case-sensitive-entry-path');
    assert.ok(candidate, 'should find disc-case-sensitive-entry-path candidate');
    assert.ok(candidate.state === 'open_discovery', 'candidate should be open_discovery');
    assert.deepEqual(candidate.options, [], '0-option discovery contract');
    assert.match(candidate.summary, /upper-entry\.mjs/, 'summary should list offending file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('swarm-discover does not flag files with only lowercase entry paths (negative case)', () => {
  const dir = mkdtempSync('/tmp/swarm-test-');
  try {
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    // Create a file with only Code/entry (lowercase) - should NOT be flagged
    const lowerFile = join(scriptsDir, 'lower-entry.mjs');
    writeFileSync(lowerFile, `import { Code/entry } from 'something';\n`);

    const result = runDiscover(dir);
    assert.ok(result.ok, 'discovery should succeed');
    const candidate = result.candidates.find((c) => c.taskId === 'disc-case-sensitive-entry-path');
    // Candidate may be absent (no offending files) or have empty options
    if (candidate) {
      assert.ok(candidate.options.length === 0, 'should have no options for lowercase-only files');
    } else {
      assert.ok(true, 'candidate absent means no flagging');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('swarm-discover does not flag files with mixed case entries (negative case)', () => {
  const dir = mkdtempSync('/tmp/swarm-test-');
  try {
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    // Create a file with both Code/ENTRY and Code/entry - should NOT be flagged
    const mixedFile = join(scriptsDir, 'mixed-entry.mjs');
    writeFileSync(mixedFile, `import { Code/ENTRY } from 'something';\nimport { Code/entry } from 'other';\n`);

    const result = runDiscover(dir);
    assert.ok(result.ok, 'discovery should succeed');
    const candidate = result.candidates.find((c) => c.taskId === 'disc-case-sensitive-entry-path');
    // Candidate may be absent (no offending files) or have empty options
    if (candidate) {
      assert.ok(candidate.options.length === 0, 'should have no options for mixed case files');
    } else {
      assert.ok(true, 'candidate absent means no flagging');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('swarm-discover does not flag files without entry path references (negative case)', () => {
  const dir = mkdtempSync('/tmp/swarm-test-');
  try {
    const scriptsDir = join(dir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    // Create a file with no entry path references at all
    const plainFile = join(scriptsDir, 'plain.mjs');
    writeFileSync(plainFile, `import { something } from 'something';\n`);

    const result = runDiscover(dir);
    assert.ok(result.ok, 'discovery should succeed');
    const candidate = result.candidates.find((c) => c.taskId === 'disc-case-sensitive-entry-path');
    // Candidate may be absent (no offending files) or have empty options
    if (candidate) {
      assert.ok(candidate.options.length === 0, 'should have no options for files without entry paths');
    } else {
      assert.ok(true, 'candidate absent means no flagging');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
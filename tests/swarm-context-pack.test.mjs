import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildContextPack, estimateTokens, POOL_MAX_CHARS } from '../scripts/swarm-context-pack.mjs';

describe('swarm-context-pack.mjs', () => {
  let tempDir;
  let originalCwd;

  function gitInit(dir) {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  }

  function gitAddCommit(dir, message = 'initial commit') {
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'ignore' });
  }

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = mkdtempSync(join(tmpdir(), 'swarm-context-test-'));
    gitInit(tempDir);
    writeFileSync(join(tempDir, 'README.md'), '# Test Repo\n');
    gitAddCommit(tempDir);
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('estimateTokens calculates roughly 4 chars per token', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('abcd'), 1);
    assert.equal(estimateTokens('abcdefgh'), 2);
    assert.equal(estimateTokens('a'.repeat(100)), 25);
  });

  test('POOL_MAX_CHARS has expected pool caps', () => {
    assert.equal(POOL_MAX_CHARS['console-groq'], 6000);
    assert.equal(POOL_MAX_CHARS['opencode-console-groq'], 6000);
    assert.ok(Object.isFrozen(POOL_MAX_CHARS));
  });

  test('buildContextPack returns basic structure with git status', () => {
    writeFileSync(join(tempDir, 'README.md'), '# Test Repo\n');
    writeFileSync(join(tempDir, '.gitignore'), 'node_modules\n');

    const pack = buildContextPack({ repoDir: tempDir });

    assert.equal(pack.ok, true);
    assert.equal(pack.repo, tempDir);
    assert.ok(pack.sectionCount > 0);
    assert.ok(pack.sections.includes('git_status'));
    assert.ok(pack.charCount > 0);
    assert.ok(pack.estimatedTokens > 0);
    assert.equal(pack.truncated, false);
    assert.ok(pack.text.includes('git_status'));
  });

  test('buildContextPack includes git delta log and stat when sinceSha provided', () => {
    writeFileSync(join(tempDir, 'file1.txt'), 'content1\n');
    gitAddCommit(tempDir, 'add file1');
    writeFileSync(join(tempDir, 'file2.txt'), 'content2\n');
    gitAddCommit(tempDir, 'add file2');

    const pack = buildContextPack({ repoDir: tempDir, sinceSha: 'HEAD~1' });

    assert.ok(pack.sections.some(s => s.startsWith('git_delta_log:')));
    assert.ok(pack.sections.some(s => s.startsWith('git_delta_stat:')));
  });

  test('buildContextPack includes git grep results for query', () => {
    writeFileSync(join(tempDir, 'src.js'), 'function hello() { return "hello"; }\n');
    writeFileSync(join(tempDir, 'other.js'), 'function world() { return "world"; }\n');
    gitAddCommit(tempDir, 'add source files');

    const pack = buildContextPack({ repoDir: tempDir, query: 'function' });

    assert.ok(pack.sections.includes('git_grep'));
    assert.ok(pack.text.includes('function'));
  });

  test('buildContextPack includes specified files content', () => {
    writeFileSync(join(tempDir, 'config.json'), '{"key": "value"}\n');
    writeFileSync(join(tempDir, 'notes.txt'), 'Important note\n');

    const pack = buildContextPack({
      repoDir: tempDir,
      files: ['config.json', 'notes.txt']
    });

    assert.ok(pack.sections.includes('file:config.json'));
    assert.ok(pack.sections.includes('file:notes.txt'));
    assert.ok(pack.text.includes('{"key": "value"}'));
    assert.ok(pack.text.includes('Important note'));
  });

  test('buildContextPack applies pool-specific char cap', () => {
    const longContent = 'x'.repeat(10000);
    writeFileSync(join(tempDir, 'big.txt'), longContent);
    gitAddCommit(tempDir, 'add big file');

    const packDefault = buildContextPack({
      repoDir: tempDir,
      files: ['big.txt'],
      maxChars: 8000
    });

    const packPool = buildContextPack({
      repoDir: tempDir,
      files: ['big.txt'],
      maxChars: 8000,
      pool: 'console-groq'
    });

    assert.equal(packDefault.truncated, true);
    assert.equal(packPool.truncated, true);
    // Pool cap is 6000, but truncation message adds overhead; allow small buffer
    assert.ok(packPool.charCount <= 6100);
    assert.ok(packDefault.charCount <= 8100);
  });

  test('buildContextPack truncates and marks truncated when exceeding maxChars', () => {
    const longContent = 'x'.repeat(10000);
    writeFileSync(join(tempDir, 'big.txt'), longContent);
    gitAddCommit(tempDir, 'add big file');

    const pack = buildContextPack({
      repoDir: tempDir,
      files: ['big.txt'],
      maxChars: 1000
    });

    assert.equal(pack.truncated, true);
    // Truncation message adds overhead; allow small buffer
    assert.ok(pack.charCount <= 1100);
    assert.ok(pack.text.includes('[truncated'));
  });

  test('buildContextPack includes diff stat when includeDiff is true', () => {
    writeFileSync(join(tempDir, 'modified.txt'), 'original\n');
    gitAddCommit(tempDir, 'add modified');
    writeFileSync(join(tempDir, 'modified.txt'), 'modified\n');

    const pack = buildContextPack({
      repoDir: tempDir,
      includeDiff: true
    });

    assert.ok(pack.sections.includes('git_diff_stat'));
  });

  test('buildContextPack handles non-existent files gracefully', () => {
    const pack = buildContextPack({
      repoDir: tempDir,
      files: ['nonexistent.txt', 'also_missing.md']
    });

    assert.equal(pack.ok, true);
    assert.ok(!pack.sections.some(s => s.startsWith('file:')));
  });

  test('buildContextPack is deterministic for same inputs', () => {
    writeFileSync(join(tempDir, 'test.txt'), 'consistent content\n');

    const pack1 = buildContextPack({ repoDir: tempDir, query: 'test' });
    const pack2 = buildContextPack({ repoDir: tempDir, query: 'test' });

    assert.equal(pack1.text, pack2.text);
    assert.equal(pack1.sections.length, pack2.sections.length);
    assert.equal(pack1.charCount, pack2.charCount);
    assert.equal(pack1.estimatedTokens, pack2.estimatedTokens);
  });
});
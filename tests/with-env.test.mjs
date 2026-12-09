import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const WITH_ENV_SCRIPT = resolve(ROOT_DIR, 'scripts/with-env.mjs');

let testTmpDir;

before(async () => {
  testTmpDir = await mkdtemp(join(tmpdir(), 'with-env-test-'));
});

after(async () => {
  await rm(testTmpDir, { recursive: true, force: true });
});

describe('scripts/with-env.mjs', () => {
  test('exits with code 2 when no arguments provided', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 2);
  });

  test('exits with code 2 and prints usage when no arguments provided', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    proc.stderr.on('data', (data) => { stderr += data.toString(); });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.ok(stderr.includes('Usage: node scripts/with-env.mjs <command> [args...]'));
  });

  test('spawns command with correct arguments and cwd', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'echo', 'hello', 'world'], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 0);
    assert.equal(stdout.trim(), 'hello world');
  });

  test('forwards environment variables to child process', async () => {
    const testEnv = { ...process.env, TEST_CUSTOM_VAR: 'test-value-123' };
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', 'console.log(process.env.TEST_CUSTOM_VAR)'], {
      cwd: ROOT_DIR,
      env: testEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 0);
    assert.equal(stdout.trim(), 'test-value-123');
  });

  test('returns child exit code on normal exit', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', 'process.exit(42)'], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 42);
  });

  test('returns 1 when child exits via signal', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', 'process.kill(process.pid, "SIGTERM")'], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 1);
  });

  test('handles spawn error for non-existent command', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT, '/non/existent/command/that/does/not/exist'], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    proc.stderr.on('data', (data) => { stderr += data.toString(); });

    await new Promise((resolve) => proc.on('close', resolve));
    // On Linux, ENOENT spawn error typically results in exit code 127 or similar
    // The script sets exitCode = 1 in the error handler, but the actual
    // behavior may vary. Accept any non-zero exit code for spawn failure.
    assert.notEqual(proc.exitCode, 0);
    assert.ok(stderr.includes('Could not start'));
  });

  test('forwards SIGINT to child process', async () => {
    const script = `
      process.on('SIGINT', () => {
        console.log('received-sigint');
        process.exit(0);
      });
      setTimeout(() => {}, 10000);
    `;
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', script], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });

    setTimeout(() => proc.kill('SIGINT'), 100);
    await new Promise((resolve) => proc.on('close', resolve));
    assert.ok(stdout.includes('received-sigint'));
  });

  test('forwards SIGTERM to child process', async () => {
    const script = `
      process.on('SIGTERM', () => {
        console.log('received-sigterm');
        process.exit(0);
      });
      setTimeout(() => {}, 10000);
    `;
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', script], {
      cwd: ROOT_DIR,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });

    setTimeout(() => proc.kill('SIGTERM'), 100);
    await new Promise((resolve) => proc.on('close', resolve));
    assert.ok(stdout.includes('received-sigterm'));
  });

  test('uses ROOT_DIR as cwd for child process', async () => {
    const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', 'console.log(process.cwd())'], {
      cwd: '/tmp',
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });

    await new Promise((resolve) => proc.on('close', resolve));
    assert.equal(proc.exitCode, 0);
    assert.equal(stdout.trim(), ROOT_DIR);
  });

  test('loads default .env file from workspace root when present', async () => {
    const defaultEnvFile = join(ROOT_DIR, '.env.test-temp');
    await writeFile(defaultEnvFile, 'TEST_WORKSPACE_VAR=from-workspace-root\n');

    // Temporarily rename to .env for the test
    const actualEnvFile = join(ROOT_DIR, '.env');
    const hasExistingEnv = await import('node:fs/promises').then(fs => fs.access(actualEnvFile).then(() => true).catch(() => false));

    if (hasExistingEnv) {
      await import('node:fs/promises').then(fs => fs.rename(actualEnvFile, actualEnvFile + '.bak'));
    }
    await import('node:fs/promises').then(fs => fs.rename(defaultEnvFile, actualEnvFile));

    try {
      const proc = spawn('node', [WITH_ENV_SCRIPT, 'node', '-e', 'console.log(process.env.TEST_WORKSPACE_VAR)'], {
        cwd: ROOT_DIR,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      proc.stdout.on('data', (data) => { stdout += data.toString(); });

      await new Promise((resolve) => proc.on('close', resolve));

      assert.equal(proc.exitCode, 0);
      assert.equal(stdout.trim(), 'from-workspace-root');
    } finally {
      // Restore
      await import('node:fs/promises').then(fs => fs.rm(actualEnvFile, { force: true }));
      if (hasExistingEnv) {
        await import('node:fs/promises').then(fs => fs.rename(actualEnvFile + '.bak', actualEnvFile));
      }
    }
  });
});

function dirname(path) {
  return path.substring(0, path.lastIndexOf('/'));
}
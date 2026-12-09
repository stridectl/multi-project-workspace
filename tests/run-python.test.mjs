import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runPythonScript = resolve(repoRoot, 'scripts', 'run-python.mjs');
const pythonSrcDir = join(repoRoot, 'apps', 'python', 'src');
const defaultVenvPath = join(repoRoot, 'apps', 'python', '.venv');

// The wrapper shells out to `uv`, so the tests put a stand-in on that path and
// have it record the argv, cwd and environment it was given.
const FAKE_UV_BODY = `
import { writeFileSync } from 'node:fs'

const outputFile = process.env.FAKE_UV_OUT
if (outputFile) {
  writeFileSync(outputFile, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: {
      PYTHONPATH: process.env.PYTHONPATH ?? null,
      UV_PROJECT_ENVIRONMENT: process.env.UV_PROJECT_ENVIRONMENT ?? null,
      VIRTUAL_ENV: process.env.VIRTUAL_ENV ?? null,
    },
  }))
}

process.stdout.write('fake-uv-stdout\\n')
process.stderr.write('fake-uv-stderr\\n')
process.exit(Number(process.env.FAKE_UV_EXIT ?? 0))
`;

function createFakeUv(binDir, { executable = true } = {}) {
  mkdirSync(binDir, { recursive: true });
  const bodyPath = join(binDir, 'fake-uv.mjs');
  writeFileSync(bodyPath, FAKE_UV_BODY);

  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'uv.cmd');
    writeFileSync(cmdPath, '@echo off\r\n"%FAKE_UV_NODE%" "%FAKE_UV_BODY%" %*\r\n');
    return cmdPath;
  }

  const uvPath = join(binDir, 'uv');
  writeFileSync(
    uvPath,
    `#!/bin/sh\nexec "$FAKE_UV_NODE" "$FAKE_UV_BODY" "$@"\n`
  );
  if (executable) chmodSync(uvPath, 0o755);
  else chmodSync(uvPath, 0o644);
  return uvPath;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.VIRTUAL_ENV;
  delete env.UV_PROJECT_ENVIRONMENT;
  delete env.PYTHONPATH;
  delete env.FAKE_UV_OUT;
  delete env.FAKE_UV_EXIT;
  return { ...env, ...extra };
}

function runWrapper(uvPath, args = [], extraEnv = {}) {
  const result = spawnSync(process.execPath, [runPythonScript, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: cleanEnv({
      UV: uvPath,
      FAKE_UV_NODE: process.execPath,
      FAKE_UV_BODY: join(dirname(uvPath), 'fake-uv.mjs'),
      ...extraEnv,
    }),
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('scripts/run-python.mjs - uv discovery', () => {
  let tempDir;
  let binDir;
  let uvPath;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'run-python-test-'));
    binDir = join(tempDir, 'bin');
    uvPath = createFakeUv(binDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('exits with a message when uv cannot be found', () => {
    const result = runWrapper(join(tempDir, 'missing-uv'));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /uv is required/);
    assert.match(result.stderr, /docs.astral.sh/);
  });

  test('reports a clear error when the uv binary cannot be started', { skip: process.platform === 'win32' && 'spawn failures are exercised through the POSIX executable bit' }, () => {
    createFakeUv(binDir, { executable: false });
    const result = runWrapper(join(binDir, 'uv'));

    assert.notEqual(result.status, 0, 'a failed spawn must not look like success');
    assert.match(result.stderr, /Could not start .*uv/);
  });
});

describe('scripts/run-python.mjs - argument and environment forwarding', () => {
  let tempDir;
  let uvPath;
  let outFile;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'run-python-test-'));
    uvPath = createFakeUv(join(tempDir, 'bin'));
    outFile = join(tempDir, 'spawn.json');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function runWith(args = [], extraEnv = {}) {
    const result = runWrapper(uvPath, args, { ...extraEnv, FAKE_UV_OUT: outFile });
    const call = outFile ? JSON.parse(readFileSync(outFile, 'utf8')) : null;
    return { ...result, call };
  }

  test('runs uv with the documented prefix and no extra arguments', () => {
    const { status, call, stdout, stderr } = runWith();

    assert.equal(status, 0, stderr);
    assert.deepEqual(call.argv, ['run', '--project', 'apps/python', 'python']);
    assert.equal(call.cwd, repoRoot);
    assert.match(stdout, /fake-uv-stdout/);
    assert.match(stderr, /fake-uv-stderr/);
  });

  test('forwards every argument verbatim after the uv prefix', () => {
    const args = ['-c', 'print("hello world")', '--name=hello world'];
    const { status, call } = runWith(args);

    assert.equal(status, 0);
    assert.deepEqual(call.argv, [
      'run',
      '--project',
      'apps/python',
      'python',
      '-c',
      'print("hello world")',
      '--name=hello world',
    ]);
  });

  test('sets PYTHONPATH to apps/python/src regardless of the caller value', () => {
    const { call } = runWith([], { PYTHONPATH: '/caller/should/be/replaced' });

    assert.equal(call.env.PYTHONPATH, pythonSrcDir);
  });

  test('defaults UV_PROJECT_ENVIRONMENT to apps/python/.venv', () => {
    const { call } = runWith();

    assert.equal(call.env.UV_PROJECT_ENVIRONMENT, defaultVenvPath);
  });

  test('honours VIRTUAL_ENV as the uv project environment', () => {
    const venvPath = join(tempDir, 'venv');
    const { call } = runWith([], { VIRTUAL_ENV: venvPath, UV_PROJECT_ENVIRONMENT: join(tempDir, 'ignored') });

    assert.equal(call.env.UV_PROJECT_ENVIRONMENT, venvPath);
    assert.equal(call.env.VIRTUAL_ENV, venvPath);
  });

  test('resolves a relative UV_PROJECT_ENVIRONMENT against apps/python', () => {
    const { call } = runWith([], { UV_PROJECT_ENVIRONMENT: '.venv-custom' });

    assert.equal(call.env.UV_PROJECT_ENVIRONMENT, join(repoRoot, 'apps', 'python', '.venv-custom'));
  });

  test('keeps an absolute UV_PROJECT_ENVIRONMENT unchanged', () => {
    const absolute = join(tempDir, 'absolute-venv');
    const { call } = runWith([], { UV_PROJECT_ENVIRONMENT: absolute });

    assert.equal(call.env.UV_PROJECT_ENVIRONMENT, absolute);
  });

  test('propagates the exit code and stderr of the uv child process', () => {
    const { status, stderr } = runWith([], { FAKE_UV_EXIT: '7' });

    assert.equal(status, 7);
    assert.match(stderr, /fake-uv-stderr/);
  });
});
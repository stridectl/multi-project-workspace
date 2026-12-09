import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const verifyScript = resolve(repoRoot, 'scripts', 'workspace-verify.mjs');
const schemaScript = resolve(repoRoot, 'scripts', 'workspace-schema.mjs');
const repoDescriptor = JSON.parse(readFileSync(resolve(repoRoot, 'workspace-repo.json'), 'utf8'));

// workspace-verify.mjs resolves its own root (and reads workspace-repo.json from it),
// so the CLI tests run a byte-identical copy inside a temp root. That keeps `unit`
// and `portability` off the real repository's toolchain and avoids network access.
const tempRoots = [];

const POSIX_ONLY = process.platform === 'win32';
const runCli = (name, fn) =>
  test(
    name,
    { skip: POSIX_ONLY ? 'the probe shims below are POSIX shell scripts' : false },
    fn,
  );

function writeFakeTools(binDir) {
  const tools = {
    npm: '#!/bin/sh\nprintf \'%s\\n\' "$FAKE_NPM_OUT"\nexit "$FAKE_NPM_EXIT"\n',
    uv: '#!/bin/sh\nprintf \'%s\\n\' "$FAKE_UV_OUT"\nexit "$FAKE_UV_EXIT"\n',
    python3: [
      '#!/bin/sh',
      'if [ -n "$FAKE_PY_STDERR" ]; then',
      '  printf \'%s\\n\' "$FAKE_PY_STDERR" >&2',
      'else',
      '  printf \'%s\\n\' "$FAKE_PY_OUT"',
      'fi',
      'exit "$FAKE_PYTHON_EXIT"',
      '',
    ].join('\n'),
  };

  for (const [name, body] of Object.entries(tools)) {
    const toolPath = join(binDir, name);
    writeFileSync(toolPath, body);
    chmodSync(toolPath, 0o755);
  }
}

function makeFixture({ tools = true, portability = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workspace-verify-test-'));
  tempRoots.push(root);

  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(verifyScript, join(root, 'scripts', 'workspace-verify.mjs'));
  copyFileSync(schemaScript, join(root, 'scripts', 'workspace-schema.mjs'));
  copyFileSync(resolve(repoRoot, 'workspace-repo.json'), join(root, 'workspace-repo.json'));

  if (portability) writeFileSync(join(root, 'scripts', 'workspace-portability.mjs'), portability);

  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  if (tools) writeFakeTools(binDir);

  return { root, binDir, verify: join(root, 'scripts', 'workspace-verify.mjs') };
}

const TOOL_DEFAULTS = {
  FAKE_NPM_OUT: '11.0.0',
  FAKE_NPM_EXIT: '0',
  FAKE_UV_OUT: 'uv 0.5.0',
  FAKE_UV_EXIT: '0',
  FAKE_PY_OUT: 'Python 3.12.0',
  FAKE_PYTHON_EXIT: '0',
};

function runVerify(fixture, target, { args = [], extraEnv = {}, path = fixture.binDir } = {}) {
  const result = spawnSync(process.execPath, [fixture.verify, target, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...TOOL_DEFAULTS, ...extraEnv, PATH: path },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const PORTABILITY_STUB = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FIXTURE_PORT_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
process.exit(Number(process.env.FIXTURE_EXIT ?? 0));
`;

const UNIT_FIXTURE = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FIXTURE_MARKER, 'ran');
process.exit(Number(process.env.FIXTURE_EXIT ?? 0));
`;

afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop(), { recursive: true, force: true });
});

describe('workspace-verify.mjs readiness', () => {
  runCli('emits a v1 report with tool diagnostics and exits 0 when every tool responds', () => {
    const fixture = makeFixture();
    const { status, stdout } = runVerify(fixture, 'readiness');
    const report = JSON.parse(stdout);
    const codes = report.diagnostics.map((diagnostic) => diagnostic.code);

    assert.equal(status, 0);
    assert.equal(report.readinessVersion, 1);
    assert.equal(report.executionReady, true);
    assert.equal(report.toolingReady, true);
    assert.ok(Array.isArray(report.diagnostics) && report.diagnostics.length > 0);

    const pin = report.diagnostics.find((diagnostic) => diagnostic.code === 'PYTHON_PREFERRED_PIN');
    assert.equal(pin.severity, 'info');
    assert.match(pin.message, new RegExp(repoDescriptor.runtime.pythonPin));
    assert.ok(codes.includes('CONTRACT_SECURITY_ENFORCEMENT_DEFERRED'));
    assert.ok(!codes.includes('NPM_MISSING'));
    assert.ok(!codes.includes('UV_MISSING'));
    assert.ok(!codes.includes('PYTHON_VERSION_UNSUPPORTED'));
  });

  runCli('reports each missing tool, exits 1, and keeps executionReady independent of tooling', () => {
    const fixture = makeFixture({ tools: false });
    const { status, stdout } = runVerify(fixture, 'readiness');
    const report = JSON.parse(stdout);
    const codes = report.diagnostics.map((diagnostic) => diagnostic.code);

    assert.equal(status, 1);
    assert.equal(report.toolingReady, false);
    assert.equal(report.executionReady, true, 'node itself is fine, so execution stays ready');
    for (const code of ['NPM_MISSING', 'UV_MISSING', 'PYTHON_VERSION_UNSUPPORTED']) {
      const diagnostic = report.diagnostics.find((item) => item.code === code);
      assert.ok(diagnostic, `expected diagnostic ${code}`);
      assert.equal(diagnostic.severity, 'error');
    }
    assert.equal(report.diagnostics.length, 5, 'three errors, the pin info, and the deferred-contract info');
  });

  runCli('treats a non-zero npm probe as missing tooling', () => {
    const fixture = makeFixture();
    const { status, stdout } = runVerify(fixture, 'readiness', { extraEnv: { FAKE_NPM_EXIT: '3' } });
    const report = JSON.parse(stdout);
    const codes = report.diagnostics.map((diagnostic) => diagnostic.code);

    assert.equal(status, 1);
    assert.equal(report.toolingReady, false);
    assert.ok(codes.includes('NPM_MISSING'));
    assert.ok(!codes.includes('UV_MISSING'), 'uv was healthy and must not be reported missing');
    assert.ok(!codes.includes('PYTHON_VERSION_UNSUPPORTED'));
  });

  runCli('rejects python below 3.12 and accepts exactly 3.12', () => {
    const tooOld = makeFixture();
    const oldRun = runVerify(tooOld, 'readiness', { extraEnv: { FAKE_PY_OUT: 'Python 3.11.9' } });
    assert.equal(oldRun.status, 1);
    assert.ok(
      JSON.parse(oldRun.stdout).diagnostics.some((diagnostic) => diagnostic.code === 'PYTHON_VERSION_UNSUPPORTED'),
    );

    const boundary = makeFixture();
    const newRun = runVerify(boundary, 'readiness', { extraEnv: { FAKE_PY_OUT: 'Python 3.12.0' } });
    assert.equal(newRun.status, 0);
    assert.ok(
      !JSON.parse(newRun.stdout).diagnostics.some((diagnostic) => diagnostic.code === 'PYTHON_VERSION_UNSUPPORTED'),
    );
  });

  runCli('accepts a python version printed to stderr', () => {
    const fixture = makeFixture();
    const { status, stdout } = runVerify(fixture, 'readiness', {
      extraEnv: { FAKE_PY_OUT: '', FAKE_PY_STDERR: 'Python 3.13.1' },
    });
    const report = JSON.parse(stdout);

    assert.equal(status, 0);
    assert.ok(!report.diagnostics.some((diagnostic) => diagnostic.code === 'PYTHON_VERSION_UNSUPPORTED'));
  });
});

describe('workspace-verify.mjs usage and delegation', () => {
  runCli('prints usage to stderr and exits 2 for an unknown target', () => {
    const fixture = makeFixture();
    const { status, stdout, stderr } = runVerify(fixture, 'bogus');

    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /Usage: node scripts\/workspace-verify\.mjs/);
  });

  runCli('runs the workspace test script and forwards both success and failure exit codes', () => {
    const fixture = makeFixture();
    writeFileSync(
      join(fixture.root, 'package.json'),
      JSON.stringify({ name: 'verify-fixture', private: true, scripts: { test: 'node fixture-test.mjs' } }),
    );
    writeFileSync(join(fixture.root, 'fixture-test.mjs'), UNIT_FIXTURE);

    const passMarker = join(fixture.root, 'pass.marker');
    const pass = runVerify(fixture, 'unit', {
      path: process.env.PATH,
      extraEnv: { FIXTURE_MARKER: passMarker, FIXTURE_EXIT: '0' },
    });
    assert.equal(pass.status, 0);
    assert.equal(readFileSync(passMarker, 'utf8'), 'ran');

    const failMarker = join(fixture.root, 'fail.marker');
    const fail = runVerify(fixture, 'unit', {
      path: process.env.PATH,
      extraEnv: { FIXTURE_MARKER: failMarker, FIXTURE_EXIT: '7' },
    });
    assert.equal(fail.status, 7);
    assert.equal(readFileSync(failMarker, 'utf8'), 'ran');
  });

  runCli('exits 1 when npm cannot be spawned for the unit target', () => {
    const fixture = makeFixture({ tools: false });
    const { status, stdout } = runVerify(fixture, 'unit');

    assert.equal(status, 1);
    assert.equal(stdout, '');
  });

  runCli('portability forwards its arguments and propagates the exit code', () => {
    const fixture = makeFixture({ portability: PORTABILITY_STUB });
    const outFile = join(fixture.root, 'portability.json');

    const { status } = runVerify(fixture, 'portability', {
      args: ['--frozen', 'some path'],
      extraEnv: { FIXTURE_PORT_OUT: outFile, FIXTURE_EXIT: '5' },
    });
    const call = JSON.parse(readFileSync(outFile, 'utf8'));

    assert.equal(status, 5);
    assert.deepEqual(call.argv, ['--frozen', 'some path']);
    assert.equal(call.cwd, fixture.root);
  });

  runCli('exits 1 rather than reporting success when the portability script is absent', () => {
    const fixture = makeFixture();
    const { status, stdout } = runVerify(fixture, 'portability');

    assert.equal(status, 1);
    assert.equal(stdout, '');
  });
});
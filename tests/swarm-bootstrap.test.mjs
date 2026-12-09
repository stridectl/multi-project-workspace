import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BOOTSTRAP_DIRS } from '../scripts/swarm-state-paths.mjs';
import { bootstrapPortable } from '../scripts/swarm-bootstrap.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = fileURLToPath(new URL('../scripts/swarm-bootstrap.mjs', import.meta.url));
const REPO_ENTRY = join(REPO, 'scripts', 'swarm-cli.sh');

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Isolated env: temp HOME + state dir + entrypoint. The real
 * ~/.local/state/curl-ai-bridge and ~/Code/entry/swarm are never touched.
 */
function makeHarness(t, { entry = 'sync', layout, repoDir = REPO } = {}) {
  const root = tmpDir(t, 'swarm-bootstrap-');
  const stateDir = join(root, 'state');
  const homeDir = join(root, 'home');
  const entryPath = join(root, 'entry', 'swarm');
  mkdirSync(homeDir, { recursive: true });

  if (entry === 'sync' || entry === 'drift') {
    mkdirSync(dirname(entryPath), { recursive: true });
    const source = readFileSync(REPO_ENTRY);
    writeFileSync(entryPath, entry === 'drift' ? `${source}\n# drifted\n` : source);
  } else if (entry === 'symlink') {
    mkdirSync(dirname(entryPath), { recursive: true });
    symlinkSync(REPO_ENTRY, entryPath);
  }
  // entry === 'missing': no entrypoint candidate at all.

  const env = {
    HOME: homeDir,
    SWARM_STATE_DIR: stateDir,
    SWARM_ENTRYPOINT: entry === 'missing' ? join(root, 'entry', 'absent') : entryPath,
    PATH: process.env.PATH
  };
  if (layout) env.SWARM_STATE_LAYOUT = layout;

  // bootstrapPortable() reads the entrypoint from process.env (the drift helper has no
  // env parameter), so publish the candidate there and restore it afterwards.
  const previousEntry = process.env.SWARM_ENTRYPOINT;
  process.env.SWARM_ENTRYPOINT = env.SWARM_ENTRYPOINT;
  t.after(() => {
    if (previousEntry === undefined) delete process.env.SWARM_ENTRYPOINT;
    else process.env.SWARM_ENTRYPOINT = previousEntry;
  });

  return {
    root,
    stateDir,
    entryPath,
    env,
    bootstrap: (opts = {}) => bootstrapPortable({ env, repoDir, ...opts })
  };
}

function allCreatedDirsExist(root, dirs) {
  return dirs.every((rel) => existsSync(join(root, rel)));
}

describe('swarm-bootstrap.mjs / bootstrapPortable', () => {
  test('creates every legacy bootstrap directory on first run and reports ready', (t) => {
    const { stateDir, bootstrap } = makeHarness(t);
    const logs = [];
    const withLog = bootstrap({ log: (line) => logs.push(line) });

    assert.equal(withLog.ok, true);
    assert.equal(withLog.mode, 'bootstrap-portable');
    assert.deepEqual(withLog.created, BOOTSTRAP_DIRS);
    assert.equal(allCreatedDirsExist(stateDir, BOOTSTRAP_DIRS), true);
    assert.equal(BOOTSTRAP_DIRS.length, 12);
    assert.equal(withLog.readiness.dirsReady, true);
    assert.equal(withLog.readiness.stateRootIsDefault, false);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /bootstrap --portable: ready/);
  });

  test('is idempotent: a second run creates nothing and still reports ready', (t) => {
    const { stateDir, bootstrap } = makeHarness(t);
    const first = bootstrap();
    const second = bootstrap();

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual(second.created, []);
    assert.equal(second.readiness.dirsReady, true);
    assert.equal(second.created.length, 0);
    assert.equal(allCreatedDirsExist(stateDir, BOOTSTRAP_DIRS), true);
  });

  test('apply:false creates nothing and reports incomplete', (t) => {
    const { stateDir, bootstrap } = makeHarness(t, { entry: 'sync' });
    const logs = [];
    const res = bootstrap({ apply: false, log: (line) => logs.push(line) });

    assert.equal(res.ok, false);
    assert.deepEqual(res.created, []);
    assert.equal(res.readiness.dirsReady, false);
    assert.equal(allCreatedDirsExist(stateDir, BOOTSTRAP_DIRS), false);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /bootstrap --portable: incomplete/);
  });

  test('canonical layout creates active/ledger paths and no legacy root-level ones', (t) => {
    const { stateDir, bootstrap } = makeHarness(t, { layout: 'canonical' });
    const res = bootstrap();

    assert.equal(res.ok, true);
    assert.ok(res.created.includes('active/relay'));
    assert.ok(res.created.includes('active/queue/cases'));
    assert.ok(res.created.includes('ledger/overnight'));
    assert.ok(res.created.includes('active/repo-checkpoints/.backups'));
    assert.equal(existsSync(join(stateDir, 'active', 'relay')), true);
    assert.equal(existsSync(join(stateDir, 'queue', 'cases')), false);
    assert.equal(existsSync(join(stateDir, 'relay')), false);
  });

  test('resolves an explicit root, the default HOME root, or the SWARM_STATE_ROOT fallback', (t) => {
    const { env, bootstrap } = makeHarness(t);

    const defaultRoot = join(env.HOME, '.local', 'state', 'curl-ai-bridge');
    const fromDir = bootstrap({ env: { ...env, SWARM_STATE_DIR: defaultRoot } });
    assert.equal(fromDir.ok, true);
    assert.equal(fromDir.stateRoot, defaultRoot);
    assert.equal(fromDir.readiness.stateRootIsDefault, true);

    const legacyRoot = join(env.HOME, 'legacy-state');
    const envWithoutDir = { HOME: env.HOME, SWARM_ENTRYPOINT: env.SWARM_ENTRYPOINT, PATH: env.PATH };
    const fromRoot = bootstrap({ env: { ...envWithoutDir, SWARM_STATE_ROOT: legacyRoot } });
    assert.equal(fromRoot.ok, true);
    assert.equal(fromRoot.stateRoot, legacyRoot);
    assert.equal(allCreatedDirsExist(legacyRoot, BOOTSTRAP_DIRS), true);
    assert.equal(existsSync(join(legacyRoot, 'relay')), true);
  });

  test('rejects a blank state root before touching the filesystem', (t) => {
    const { env } = makeHarness(t);
    assert.throws(
      () => bootstrapPortable({ env: { ...env, SWARM_STATE_DIR: '   ' }, repoDir: REPO }),
      /state_root_invalid/
    );
  });

  test('readiness reports node and git versions plus an in-sync entrypoint', (t) => {
    const { entryPath, bootstrap } = makeHarness(t);
    const res = bootstrap();

    assert.match(res.readiness.node, /^v\d+\.\d+\.\d+/);
    assert.match(res.readiness.git, /^git version /);
    assert.equal(res.readiness.dirsReady, true);
    assert.equal(res.readiness.entrypoint, `entrypointSync=in_sync (${entryPath})`);
    assert.equal(res.drift.reason, 'in_sync');
    assert.equal(res.ok, true);
  });

  test('reports incomplete when the entrypoint drifts from the versioned copy', (t) => {
    const { stateDir, bootstrap } = makeHarness(t, { entry: 'drift' });
    const res = bootstrap();

    assert.equal(res.ok, false);
    assert.equal(res.drift.reason, 'drift');
    assert.equal(res.drift.ok, false);
    assert.match(res.readiness.entrypoint, /entrypointSync=DRIFT/);
    // State is still created so a retry after fixing the entrypoint has no gaps.
    assert.equal(res.created.length, BOOTSTRAP_DIRS.length);
    assert.equal(allCreatedDirsExist(stateDir, BOOTSTRAP_DIRS), true);
  });

  test('treats a symlink to the versioned copy as in sync', (t) => {
    const { bootstrap } = makeHarness(t, { entry: 'symlink' });
    const res = bootstrap();

    assert.equal(res.ok, true);
    assert.equal(res.drift.symlink, true);
    assert.equal(res.drift.reason, 'in_sync_symlink');
    assert.match(res.readiness.entrypoint, /entrypointSync=in_sync \(symlink -> /);
  });

  test('reports repo_copy_missing when the repo has no scripts/swarm-cli.sh', (t) => {
    const emptyRepo = join(tmpDir(t, 'swarm-empty-repo-'), 'repo');
    mkdirSync(emptyRepo, { recursive: true });
    const { bootstrap } = makeHarness(t, { repoDir: emptyRepo, entry: 'missing' });
    const res = bootstrap();

    assert.equal(res.ok, false);
    assert.equal(res.drift.reason, 'repo_copy_missing');
    assert.match(res.readiness.entrypoint, /entrypointSync=UNKNOWN \(repo copy missing/);
    assert.equal(existsSync(join(emptyRepo, 'scripts', 'swarm-cli.sh')), false);
  });
});

describe('swarm-bootstrap.mjs / CLI', () => {
  test('prints JSON, exits 0 and creates the full tree', (t) => {
    const { env } = makeHarness(t);
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env });

    assert.equal(run.status, 0, run.stderr);
    const res = JSON.parse(run.stdout);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'bootstrap-portable');
    assert.equal(res.created.length, BOOTSTRAP_DIRS.length);
    assert.equal(res.readiness.dirsReady, true);
    assert.equal(res.readiness.entrypoint.startsWith('entrypointSync=in_sync'), true);
  });

  test('exits 1 and reports drift when the entrypoint differs', (t) => {
    const { env } = makeHarness(t, { entry: 'drift' });
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env });

    assert.equal(run.status, 1, run.stdout);
    const res = JSON.parse(run.stdout);
    assert.equal(res.ok, false);
    assert.equal(res.drift.reason, 'drift');
    assert.match(res.readiness.entrypoint, /entrypointSync=DRIFT/);
  });
});
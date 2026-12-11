import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildToolchainUpdatePlan,
  executeToolchainUpdatePlan,
  TOOLCHAIN_UPDATE_PLAN_SCHEMA_VERSION,
  TOOLCHAIN_UPDATE_CLI_PATH
} from '../apps/api/src/toolchain/update-planner.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-update.mjs', import.meta.url));

function makeInventory(overrides = {}) {
  return {
    os: { platform: 'linux' },
    packageManagers: {},
    aiClis: [],
    ...overrides
  };
}

function expectedSchedulerKind(platform) {
  if (platform === 'win32') return 'schtasks';
  if (platform === 'linux') return 'systemd-user';
  return 'none';
}

describe('toolchain-update.mjs / buildToolchainUpdatePlan', () => {
  test('builds uv, npm and AI CLI steps in deterministic order with resolved paths', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({
      packageManagers: {
        uv: { available: true, path: '/opt/uv/bin/uv' },
        npm: { available: true, path: '/usr/bin/npm' }
      },
      aiClis: [
        { name: 'agy', available: true, path: '/usr/local/bin/agy' },
        { name: 'opencode', available: true, path: '/home/user/.bun/bin/opencode' },
        { name: 'copilot', available: false, path: '/stale/copilot' },
        { name: 'kilo', available: false }
      ]
    }));

    assert.equal(plan.schemaVersion, TOOLCHAIN_UPDATE_PLAN_SCHEMA_VERSION);
    assert.equal(plan.platform, 'linux');
    assert.equal(plan.dryRun, true);
    assert.deepEqual(plan.steps.map((step) => step.id), [
      'uv-self-update',
      'uv-tool-upgrade-all',
      'npm-global-update',
      'agy-update',
      'opencode-upgrade'
    ]);

    const uv = plan.steps[0];
    assert.equal(uv.tool, 'uv');
    assert.equal(uv.bin, '/opt/uv/bin/uv');
    assert.deepEqual(uv.args, ['self', 'update']);
    assert.match(uv.reason, /uv runtime/);

    const npm = plan.steps[2];
    assert.deepEqual(npm.args, ['update', '-g']);

    const agy = plan.steps[3];
    assert.equal(agy.tool, 'agy');
    assert.equal(agy.bin, '/usr/local/bin/agy');
    assert.deepEqual(agy.args, ['update']);

    const opencode = plan.steps[4];
    assert.equal(opencode.tool, 'opencode');
    assert.equal(opencode.bin, '/home/user/.bun/bin/opencode');
    assert.deepEqual(opencode.args, ['upgrade']);
  });

  test('includes the winget upgrade step and schtasks scheduler on Windows', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({
      os: { platform: 'win32' },
      packageManagers: {
        winget: { available: true, path: 'C:\\Windows\\System32\\winget.exe' },
        npm: { available: false }
      }
    }));

    assert.deepEqual(plan.steps.map((step) => step.id), ['winget-upgrade-all']);
    assert.deepEqual(plan.steps[0].args, [
      'upgrade', '--all', '--accept-source-agreements', '--accept-package-agreements'
    ]);
    assert.equal(plan.scheduler.kind, 'schtasks');
    assert.match(plan.scheduler.snippet, /schtasks \/Create/);
    assert.match(plan.scheduler.snippet, /ToolchainWeeklyUpdate/);
    assert.ok(plan.scheduler.snippet.includes(TOOLCHAIN_UPDATE_CLI_PATH));
  });

  test('falls back to the default binary name when an available AI CLI has no path', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({
      aiClis: [
        { name: 'kilo', available: true },
        { name: 'opencode', available: true, path: '/opt/opencode' }
      ]
    }));

    const kilo = plan.steps.find((step) => step.id === 'kilo-upgrade');
    assert.ok(kilo, 'kilo step should exist');
    assert.equal(kilo.bin, 'kilo');
    assert.deepEqual(kilo.args, ['upgrade']);
  });

  test('returns an empty plan without a scheduler on unsupported platforms', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({ os: { platform: 'darwin' } }));

    assert.deepEqual(plan.steps, []);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.platform, 'darwin');
    assert.deepEqual(plan.scheduler, { kind: 'none', snippet: '' });
    assert.equal(plan.cliArtifactBoundary.mergeNativeArtifacts, false);
  });

  test('includes rustup and hermes/pi/fx self-update steps when available', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({
      packageManagers: {
        rustup: { available: true, path: '/home/user/.cargo/bin/rustup' },
        npm: { available: false }
      },
      aiClis: [
        { name: 'hermes', available: true, path: '/home/user/.local/bin/hermes' },
        { name: 'pi', available: true },
        { name: 'fx', available: true, path: '/home/user/.local/bin/fx' }
      ]
    }));

    assert.deepEqual(plan.steps.map((step) => step.id), [
      'rustup-update',
      'hermes-update',
      'pi-update',
      'fx-update'
    ]);

    const rustup = plan.steps[0];
    assert.equal(rustup.tool, 'rustup');
    assert.equal(rustup.bin, '/home/user/.cargo/bin/rustup');
    assert.deepEqual(rustup.args, ['update']);

    const hermes = plan.steps[1];
    assert.equal(hermes.bin, '/home/user/.local/bin/hermes');
    assert.deepEqual(hermes.args, ['update', '--yes']);

    const pi = plan.steps[2];
    assert.equal(pi.bin, 'pi');
    assert.deepEqual(pi.args, ['update']);

    const fx = plan.steps[3];
    assert.equal(fx.bin, '/home/user/.local/bin/fx');
    assert.deepEqual(fx.args, ['update']);
  });

  test('omits hermes/pi/fx steps when those CLIs are unavailable', () => {
    const plan = buildToolchainUpdatePlan(makeInventory({
      aiClis: [
        { name: 'hermes', available: false, path: '/stale/hermes' },
        { name: 'pi', available: false },
        { name: 'fx', available: false }
      ]
    }));

    assert.deepEqual(plan.steps, []);
  });

  test('includes the lightning step only for the standalone binary', () => {
    const standalone = buildToolchainUpdatePlan(makeInventory({
      utilities: [
        { name: 'lightning', available: true, path: '/home/user/.local/bin/lightning', standalone: true }
      ]
    }));
    const lightning = standalone.steps.find((step) => step.id === 'lightning-update');
    assert.ok(lightning, 'standalone lightning step should exist');
    assert.equal(lightning.bin, '/home/user/.local/bin/lightning');
    assert.deepEqual(lightning.args, ['update']);

    const shim = buildToolchainUpdatePlan(makeInventory({
      utilities: [
        { name: 'lightning', available: true, path: '/home/user/.local/bin/lightning', standalone: false }
      ]
    }));
    assert.deepEqual(shim.steps, []);

    const legacy = buildToolchainUpdatePlan(makeInventory({
      utilities: [
        { name: 'lightning', available: true, path: '/home/user/.local/bin/lightning' }
      ]
    }));
    assert.deepEqual(legacy.steps, []);
  });

  test('handles a missing inventory without throwing', () => {
    const plan = buildToolchainUpdatePlan(undefined);

    assert.ok(plan);
    assert.equal(plan.schemaVersion, TOOLCHAIN_UPDATE_PLAN_SCHEMA_VERSION);
    assert.deepEqual(plan.steps, []);
    assert.equal(plan.platform, process.platform);
    assert.equal(plan.scheduler.kind, expectedSchedulerKind(process.platform));
  });
});

describe('toolchain-update.mjs / executeToolchainUpdatePlan', () => {
  test('is a no-op unless apply is true', async () => {
    let calls = 0;
    const plan = {
      dryRun: true,
      steps: [{ id: 'a', tool: 'uv', bin: 'uv', args: ['self', 'update'] }]
    };

    const result = await executeToolchainUpdatePlan(plan, {
      apply: false,
      spawnFn: async () => {
        calls += 1;
        return { ok: true, exitCode: 0 };
      }
    });

    assert.equal(calls, 0);
    assert.deepEqual(result, { executed: false, dryRun: true, results: [] });
  });

  test('executes steps in order, honoring the spawn contract and continuing after failures', async () => {
    const calls = [];
    const plan = {
      dryRun: true,
      steps: [
        { id: 'a', tool: 'uv', bin: 'uv', args: ['self', 'update'] },
        { id: 'b', tool: 'opencode', bin: 'opencode', args: ['upgrade'] },
        { id: 'c', tool: 'kilo', bin: 'kilo', args: ['upgrade'] }
      ]
    };

    const result = await executeToolchainUpdatePlan(plan, {
      apply: true,
      spawnFn: async (bin, args, options) => {
        calls.push({ bin, args, options });
        if (bin === 'opencode') return { ok: false, exitCode: 3 };
        return { ok: true, exitCode: 0 };
      }
    });

    assert.equal(result.executed, true);
    assert.equal(result.dryRun, false);
    assert.deepEqual(calls.map((call) => call.bin), ['uv', 'opencode', 'kilo']);
    assert.deepEqual(calls[0].args, ['self', 'update']);
    assert.deepEqual(calls[1].args, ['upgrade']);
    assert.deepEqual(calls[0].options, { shell: false });

    assert.deepEqual(result.results.map((entry) => [entry.id, entry.ok, entry.exitCode]), [
      ['a', true, 0],
      ['b', false, 3],
      ['c', true, 0]
    ]);
    assert.equal(result.results[1].error, null);
  });

  test('captures spawn failures and thrown errors as failed results', async () => {
    const plan = {
      dryRun: true,
      steps: [
        { id: 'a', tool: 'uv', bin: 'uv', args: ['self', 'update'] },
        { id: 'b', tool: 'kilo', bin: 'kilo', args: ['upgrade'] }
      ]
    };

    const result = await executeToolchainUpdatePlan(plan, {
      apply: true,
      spawnFn: async (bin) => {
        if (bin === 'uv') throw new Error('spawn ENOENT');
        return { ok: false, exitCode: null, error: 'spawn ENOENT' };
      }
    });

    assert.equal(result.results.length, 2);
    assert.deepEqual(result.results[0], {
      id: 'a', tool: 'uv', ok: false, exitCode: null, error: 'spawn ENOENT'
    });
    assert.deepEqual(result.results[1], {
      id: 'b', tool: 'kilo', ok: false, exitCode: null, error: 'spawn ENOENT'
    });
  });
});

describe('toolchain-update.mjs / CLI', () => {
  function isolatedEnv() {
    const dir = mkdtempSync(join(tmpdir(), 'toolchain-cli-'));
    return {
      dir,
      env: { ...process.env, PATH: dir, HOME: dir }
    };
  }

  test('emits a dry-run JSON plan and exits 0 when nothing is installed', async () => {
    const { dir, env } = isolatedEnv();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_PATH, '--json', '--dry-run'],
        { env, encoding: 'utf8', timeout: 30000 }
      );
      const output = JSON.parse(stdout);

      assert.equal(output.schemaVersion, TOOLCHAIN_UPDATE_PLAN_SCHEMA_VERSION);
      assert.equal(output.platform, process.platform);
      assert.equal(output.dryRun, true);
      assert.deepEqual(output.steps, []);
      assert.equal(output.scheduler.kind, expectedSchedulerKind(process.platform));
      assert.equal(output.cliArtifactBoundary.mergeNativeArtifacts, false);
      assert.equal('execution' in output, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prints a text dry-run summary that schedules no execution', async () => {
    const { dir, env } = isolatedEnv();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [CLI_PATH],
        { env, encoding: 'utf8', timeout: 30000 }
      );

      assert.ok(stdout.startsWith('Toolchain update plan (toolchain-update-plan/v1.0)'));
      assert.match(stdout, new RegExp(`^platform: ${process.platform}$`, 'm'));
      assert.match(stdout, /^dry-run: true$/m);
      assert.match(stdout, /^steps: 0$/m);
      assert.match(stdout, new RegExp(`^Scheduler: ${expectedSchedulerKind(process.platform)}$`, 'm'));
      assert.ok(!stdout.includes('Execution results:'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
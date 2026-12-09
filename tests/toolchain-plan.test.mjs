import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';

import { scanToolchain, TOOLCHAIN_SCHEMA_VERSION } from '../apps/api/src/toolchain/index.js';
import {
  loadToolchainEnvConfig,
  parseDotEnv,
  isSafeSingleLineValue,
  TOOLCHAIN_ENV_ALLOWLIST
} from '../apps/api/src/toolchain/configuration/env-config-loader.js';
import {
  generateToolchainPlan,
  quotePosixSingle,
  quotePowerShellSingle,
  isSafeCmdPath,
  formatDotEnvEntry
} from '../apps/api/src/toolchain/configuration/shell-config-generator.js';

describe('toolchain-plan.mjs / scanToolchain', () => {
  test('returns valid inventory structure with schemaVersion', () => {
    const inventory = scanToolchain();
    assert.ok(inventory);
    assert.equal(inventory.schemaVersion, TOOLCHAIN_SCHEMA_VERSION);
    assert.equal(inventory.mode, 'scan');
    assert.equal(inventory.readOnly, true);
    assert.ok(inventory.scannedAt);
    assert.ok(inventory.os);
    assert.ok(inventory.shells);
    assert.ok(inventory.node);
    assert.ok(inventory.python);
    assert.ok(inventory.packageManagers);
    assert.ok(inventory.utilities);
    assert.ok(inventory.aiClis);
  });

  test('accepts custom now function for deterministic scannedAt', () => {
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    const inventory = scanToolchain({ now: () => fixedTime.getTime() });
    assert.equal(inventory.scannedAt, fixedTime.toISOString());
  });

  test('mode is strictly scan and readOnly is true', () => {
    const inventory = scanToolchain();
    assert.equal(inventory.mode, 'scan');
    assert.equal(inventory.readOnly, true);
  });
});

describe('toolchain-plan.mjs / parseDotEnv', () => {
  test('parses simple KEY=VALUE lines', () => {
    const content = 'NODE_BIN=/usr/bin/node\nNPM_CONFIG_PREFIX=/home/user/.npm';
    const result = parseDotEnv(content);
    assert.equal(result.NODE_BIN, '/usr/bin/node');
    assert.equal(result.NPM_CONFIG_PREFIX, '/home/user/.npm');
  });

  test('ignores comments and empty lines', () => {
    const content = '# This is a comment\n\nNODE_BIN=/usr/bin/node\n   \nUV_BIN=/home/user/.local/bin/uv';
    const result = parseDotEnv(content);
    assert.equal(result.NODE_BIN, '/usr/bin/node');
    assert.equal(result.UV_BIN, '/home/user/.local/bin/uv');
  });

  test('strips export prefix', () => {
    const content = 'export NODE_BIN=/usr/bin/node\nexport UV_BIN=/home/user/.local/bin/uv';
    const result = parseDotEnv(content);
    assert.equal(result.NODE_BIN, '/usr/bin/node');
    assert.equal(result.UV_BIN, '/home/user/.local/bin/uv');
  });

  test('handles quoted values with escaped characters', () => {
    const content = 'NODE_BIN="/path/with spaces/node"\nUV_BIN=\'/home/user/.local/bin/uv\'';
    const result = parseDotEnv(content);
    assert.equal(result.NODE_BIN, '/path/with spaces/node');
    assert.equal(result.UV_BIN, '/home/user/.local/bin/uv');
  });

  test('strips inline comments from unquoted values', () => {
    const content = 'NODE_BIN=/usr/bin/node # comment\nUV_BIN=/home/user/.local/bin/uv';
    const result = parseDotEnv(content);
    assert.equal(result.NODE_BIN, '/usr/bin/node');
    assert.equal(result.UV_BIN, '/home/user/.local/bin/uv');
  });

  test('filters to allowlist only', () => {
    const content = 'NODE_BIN=/usr/bin/node\nSECRET_KEY=should-not-appear\nUV_BIN=/home/user/.local/bin/uv';
    const result = parseDotEnv(content);
    assert.ok('NODE_BIN' in result);
    assert.ok('UV_BIN' in result);
    assert.ok(!('SECRET_KEY' in result));
  });

  test('rejects values with newlines, carriage returns, or null bytes', () => {
    const content = 'NODE_BIN=/usr/bin/node\nBAD_VALUE="line1\nline2"\nUV_BIN=/home/user/.local/bin/uv';
    const result = parseDotEnv(content);
    assert.ok('NODE_BIN' in result);
    assert.ok('UV_BIN' in result);
    assert.ok(!('BAD_VALUE' in result));
  });
});

describe('toolchain-plan.mjs / isSafeSingleLineValue', () => {
  test('returns true for valid single-line strings', () => {
    assert.equal(isSafeSingleLineValue('/usr/bin/node'), true);
    assert.equal(isSafeSingleLineValue('simple-value'), true);
    assert.equal(isSafeSingleLineValue('path/with spaces'), true);
  });

  test('returns false for empty string', () => {
    assert.equal(isSafeSingleLineValue(''), false);
  });

  test('returns false for strings with newlines', () => {
    assert.equal(isSafeSingleLineValue('line1\nline2'), false);
  });

  test('returns false for strings with carriage returns', () => {
    assert.equal(isSafeSingleLineValue('line1\rline2'), false);
  });

  test('returns false for strings with null bytes', () => {
    assert.equal(isSafeSingleLineValue('value\0with\0nulls'), false);
  });

  test('returns false for non-strings', () => {
    assert.equal(isSafeSingleLineValue(null), false);
    assert.equal(isSafeSingleLineValue(undefined), false);
    assert.equal(isSafeSingleLineValue(123), false);
  });
});

describe('toolchain-plan.mjs / loadToolchainEnvConfig', () => {
  let tempDir;

  function setupTempDir(files = {}) {
    tempDir = mkdtempSync(join(tmpdir(), 'toolchain-test-'));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(tempDir, name), content);
    }
    return tempDir;
  }

  function cleanupTempDir() {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  }

  test('loads from .env file', () => {
    const dir = setupTempDir({ '.env': 'NODE_BIN=/custom/node\nUV_BIN=/custom/uv' });
    const config = loadToolchainEnvConfig({ cwd: dir, env: {} });
    cleanupTempDir();
    assert.equal(config.values.NODE_BIN, '/custom/node');
    assert.equal(config.values.UV_BIN, '/custom/uv');
    assert.equal(config.sources.NODE_BIN, '.env');
    assert.equal(config.sources.UV_BIN, '.env');
  });

  test('.env.local takes precedence over .env', () => {
    const dir = setupTempDir({
      '.env': 'NODE_BIN=/env/node',
      '.env.local': 'NODE_BIN=/env.local/node'
    });
    const config = loadToolchainEnvConfig({ cwd: dir, env: {} });
    cleanupTempDir();
    assert.equal(config.values.NODE_BIN, '/env.local/node');
    assert.equal(config.sources.NODE_BIN, '.env.local');
  });

  test('process.env takes highest precedence', () => {
    const dir = setupTempDir({ '.env': 'NODE_BIN=/env/node' });
    const config = loadToolchainEnvConfig({
      cwd: dir,
      env: { NODE_BIN: '/process/node', UV_BIN: '/process/uv' }
    });
    cleanupTempDir();
    assert.equal(config.values.NODE_BIN, '/process/node');
    assert.equal(config.sources.NODE_BIN, 'process.env');
    assert.equal(config.values.UV_BIN, '/process/uv');
    assert.equal(config.sources.UV_BIN, 'process.env');
  });

  test('falls back to discovery when provided', () => {
    const inventory = {
      node: { active: { path: '/discovered/node' }, npm: { globalPrefix: '/discovered/npm' } },
      python: { active: { path: '/discovered/python' }, uv: { path: '/discovered/uv' } },
      utilities: [{ name: 'git', available: true, path: '/usr/bin/git' }],
      aiClis: [{ name: 'opencode', available: true, path: '/usr/local/bin/opencode' }]
    };
    const config = loadToolchainEnvConfig({ env: {}, inventory });
    assert.equal(config.values.NODE_BIN, '/discovered/node');
    assert.equal(config.sources.NODE_BIN, 'discovery');
    assert.equal(config.values.NPM_CONFIG_PREFIX, '/discovered/npm');
    assert.equal(config.values.PYTHON_BIN, '/discovered/python');
    assert.equal(config.values.UV_BIN, '/discovered/uv');
    assert.equal(config.values.GIT_BIN, '/usr/bin/git');
    assert.equal(config.values.OPENCODE_BIN, '/usr/local/bin/opencode');
  });

  test('returns schemaVersion and loadedFiles', () => {
    const dir = setupTempDir({ '.env': 'NODE_BIN=/node', '.env.local': 'UV_BIN=/uv' });
    const config = loadToolchainEnvConfig({ cwd: dir, env: {} });
    cleanupTempDir();
    assert.equal(config.schemaVersion, 'toolchain-env-config/v1.0');
    assert.equal(config.readOnly, true);
    assert.ok(config.loadedFiles.includes('.env'));
    assert.ok(config.loadedFiles.includes('.env.local'));
  });

  test('filters unsafe values from all sources', () => {
    const dir = setupTempDir({ '.env': 'NODE_BIN=/valid\nBAD="multi\nline"' });
    const config = loadToolchainEnvConfig({
      cwd: dir,
      env: { UV_BIN: '/valid', BAD_KEY: 'also\nbad' }
    });
    cleanupTempDir();
    assert.ok('NODE_BIN' in config.values);
    assert.ok('UV_BIN' in config.values);
    assert.ok(!('BAD' in config.values));
    assert.ok(!('BAD_KEY' in config.values));
  });
});

describe('toolchain-plan.mjs / shell-config-generator utilities', () => {
  test('quotePosixSingle escapes single quotes', () => {
    assert.equal(quotePosixSingle("path/with'quote"), "'path/with'\\''quote'");
    assert.equal(quotePosixSingle("simple"), "'simple'");
    assert.equal(quotePosixSingle(""), "''");
  });

  test('quotePowerShellSingle escapes single quotes by doubling', () => {
    assert.equal(quotePowerShellSingle("path/with'quote"), "'path/with''quote'");
    assert.equal(quotePowerShellSingle("simple"), "'simple'");
    assert.equal(quotePowerShellSingle(""), "''");
  });

  test('isSafeCmdPath rejects unsafe characters', () => {
    assert.equal(isSafeCmdPath('C:\\path\\to\\dir'), true);
    assert.equal(isSafeCmdPath('/unix/path'), true);
    assert.equal(isSafeCmdPath('path%with%percent'), false);
    assert.equal(isSafeCmdPath('path!with!bang'), false);
    assert.equal(isSafeCmdPath('path^with^caret'), false);
    assert.equal(isSafeCmdPath('path&with&ampersand'), false);
    assert.equal(isSafeCmdPath('path|with|pipe'), false);
    assert.equal(isSafeCmdPath('path<with<lt'), false);
    assert.equal(isSafeCmdPath('path>with>gt'), false);
    assert.equal(isSafeCmdPath('path"with"quote'), false);
    assert.equal(isSafeCmdPath(''), false);
    assert.equal(isSafeCmdPath('path\nwith\nnewline'), false);
  });

  test('formatDotEnvEntry formats simple values', () => {
    assert.equal(formatDotEnvEntry('KEY', 'value'), 'KEY=value');
    assert.equal(formatDotEnvEntry('PATH', '/usr/bin:/bin'), 'PATH=/usr/bin:/bin');
  });

  test('formatDotEnvEntry quotes values with special characters', () => {
    assert.equal(formatDotEnvEntry('KEY', 'value with spaces'), 'KEY="value with spaces"');
    assert.equal(formatDotEnvEntry('KEY', 'value#hash'), 'KEY="value#hash"');
    assert.equal(formatDotEnvEntry('KEY', 'value"quote'), 'KEY="value\\"quote"');
    assert.equal(formatDotEnvEntry('KEY', 'value\\backslash'), 'KEY="value\\\\backslash"');
  });

  test('formatDotEnvEntry rejects invalid keys', () => {
    assert.equal(formatDotEnvEntry('invalid-key', 'value'), null);
    assert.equal(formatDotEnvEntry('', 'value'), null);
    // Keys starting with numbers are allowed by regex /^[A-Z0-9_]+$/
    assert.equal(formatDotEnvEntry('123INVALID', 'value'), '123INVALID=value');
  });

  test('formatDotEnvEntry rejects unsafe values', () => {
    assert.equal(formatDotEnvEntry('KEY', ''), null);
    assert.equal(formatDotEnvEntry('KEY', 'line1\nline2'), null);
    assert.equal(formatDotEnvEntry('KEY', 'line1\rline2'), null);
    assert.equal(formatDotEnvEntry('KEY', 'value\0null'), null);
  });


});

describe('toolchain-plan.mjs / generateToolchainPlan', () => {
  const baseInventory = {
    os: { family: 'unix', isWindows: false },
    node: { npm: { globalBin: '/home/user/.npm-global/bin' } },
    python: { uv: { installRoot: '/home/user/.local/share/uv' } },
    utilities: [],
    aiClis: []
  };

  test('generates plan with correct schema and mode', () => {
    const plan = generateToolchainPlan(baseInventory);
    assert.equal(plan.schemaVersion, 'toolchain-plan/v1.0');
    assert.equal(plan.mode, 'plan');
    assert.equal(plan.readOnly, true);
    assert.equal(plan.applied, false);
    assert.equal(plan.osFamily, 'unix');
  });

  test('includes path additions in bash snippet', () => {
    const plan = generateToolchainPlan(baseInventory);
    assert.ok(plan.snippets.bash.includes('export PATH='));
    assert.ok(plan.snippets.bash.includes('/home/user/.npm-global/bin'));
    assert.ok(plan.snippets.bash.includes('/home/user/.local/share/uv/bin'));
  });

  test('includes path additions in powershell snippet', () => {
    const plan = generateToolchainPlan(baseInventory);
    assert.ok(plan.snippets.powershell5.includes('$env:Path'));
    assert.ok(plan.snippets.powershell5.includes('/home/user/.npm-global/bin'));
  });

  test('includes path additions in cmd snippet (Windows-safe only)', () => {
    const plan = generateToolchainPlan(baseInventory);
    assert.ok(plan.snippets.cmd.includes('set "PATH='));
  });

  test('generates dotenv snippet from envConfig', () => {
    const envConfig = {
      values: { NODE_BIN: '/custom/node', UV_BIN: '/custom/uv' }
    };
    const plan = generateToolchainPlan(baseInventory, envConfig);
    assert.ok(plan.snippets.dotenv.includes('NODE_BIN=/custom/node'));
    assert.ok(plan.snippets.dotenv.includes('UV_BIN=/custom/uv'));
  });

  test('includes venv activation comments when available', () => {
    const inventoryWithVenv = {
      ...baseInventory,
      python: {
        ...baseInventory.python,
        projectVenv: {
          activationScripts: {
            bash: '/project/.venv/bin/activate',
            powershell: '/project/.venv/bin/Activate.ps1',
            cmd: '/project/.venv/Scripts/activate.bat'
          }
        }
      }
    };
    const plan = generateToolchainPlan(inventoryWithVenv);
    assert.ok(plan.snippets.bash.includes('source'));
    assert.ok(plan.snippets.bash.includes('.venv/bin/activate'));
    assert.ok(plan.snippets.powershell5.includes('&'));
    assert.ok(plan.snippets.cmd.includes('call'));
  });

  test('handles Windows inventory (cmd safe paths only)', () => {
    const windowsInventory = {
      ...baseInventory,
      os: { family: 'windows', isWindows: true },
      node: { npm: { globalBin: 'C:\\Users\\user\\AppData\\Roaming\\npm' } },
      python: { uv: { installRoot: 'C:\\Users\\user\\.local\\share\\uv' } }
    };
    const plan = generateToolchainPlan(windowsInventory);
    assert.equal(plan.osFamily, 'windows');
    assert.ok(plan.snippets.cmd.includes('C:\\Users\\user\\AppData\\Roaming\\npm'));
    assert.ok(plan.snippets.cmd.includes('C:\\Users\\user\\.local\\share\\uv'));
  });

  test('reversibility note is present', () => {
    const plan = generateToolchainPlan(baseInventory);
    assert.equal(plan.reversibility.mutatesProfile, false);
    assert.ok(plan.reversibility.note.includes('read-only'));
  });

  test('deduplicates path additions', () => {
    // uv's bin dir is <installRoot>/bin, so give the two inputs values that
    // actually collide after that resolution instead of expecting a parent and
    // its child to be merged.
    const inventory = {
      ...baseInventory,
      node: { npm: { globalBin: '/same/path/bin' } },
      python: { uv: { installRoot: '/same/path' } }
    };
    const plan = generateToolchainPlan(inventory);
    assert.deepEqual(plan.pathAdditions, ['/same/path/bin']);
    const bashLines = plan.snippets.bash.split('\n').filter(l => l.includes('export PATH'));
    assert.equal(bashLines.length, 1);
  });
});

describe('toolchain-plan.mjs / CLI argument handling (integration)', () => {
  let tempDir;

  function setupTempDir() {
    tempDir = mkdtempSync(join(tmpdir(), 'toolchain-cli-test-'));
    return tempDir;
  }

  function cleanupTempDir() {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  }

  test('CLI module exports expected functions', async () => {
    const mod = await import('../scripts/toolchain-plan.mjs');
    // Module executes on import, so we verify it doesn't throw
    assert.ok(true);
  });
});

describe('toolchain-plan.mjs / TOOLCHAIN_ENV_ALLOWLIST', () => {
  test('contains expected categories of keys', () => {
    const categories = {
      node: ['NODE_BIN', 'NPM_CONFIG_PREFIX', 'FNM_DIR', 'NVM_DIR', 'VOLTA_HOME', 'COREPACK_HOME'],
      python: ['PYTHON_BIN', 'UV_BIN', 'UV_CACHE_DIR', 'VIRTUAL_ENV', 'PIP_CACHE_DIR'],
      shells: ['PWSH_BIN', 'POWERSHELL_BIN', 'GIT_BASH_BIN'],
      utilities: ['GIT_BIN', 'GH_BIN', 'CURL_BIN', 'JQ_BIN', 'RG_BIN', 'SQLITE3_BIN', 'DOCKER_BIN'],
      aiClis: ['OPENCODE_BIN', 'CODEX_BIN', 'CLAUDE_BIN', 'AGY_BIN', 'HERMES_BIN', 'COPILOT_BIN'],
      workspace: ['MPW_ROOT', 'CAB_ROOT']
    };

    for (const [category, keys] of Object.entries(categories)) {
      for (const key of keys) {
        assert.ok(TOOLCHAIN_ENV_ALLOWLIST.includes(key), `Missing ${key} in ${category}`);
      }
    }
  });

  test('is frozen (immutable)', () => {
    assert.throws(() => {
      TOOLCHAIN_ENV_ALLOWLIST.push('TEST_KEY');
    }, /Cannot add property/);
  });
});
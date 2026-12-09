import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildCliEnvironmentInventory,
  CLI_ENVIRONMENT_INVENTORY_SCHEMA_VERSION
} from '../apps/api/src/toolchain/discovery/cli-locations/cli-environment-inventory.js';
import { CLI_LOCATION_SCHEMA_VERSION } from '../apps/api/src/toolchain/discovery/cli-locations/index.js';
import { SESSION_CORRELATION_SCHEMA_VERSION } from '../apps/api/src/toolchain/discovery/cli-locations/session-correlator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'toolchain-cli-inventory.mjs');

const tempDirs = [];
function makeTempDir(prefix = 'cli-inventory-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('toolchain-cli-inventory.mjs / cli-environment-inventory', () => {
  test('buildCliEnvironmentInventory returns expected top-level read-only schema and deterministic timestamp', () => {
    const homeDir = makeTempDir();
    const fixedMs = Date.UTC(2026, 10, 20, 12, 0, 0);
    const inventory = buildCliEnvironmentInventory({
      homeDir,
      env: { HOME: homeDir },
      platform: 'linux',
      now: () => fixedMs
    });

    assert.equal(inventory.schemaVersion, CLI_ENVIRONMENT_INVENTORY_SCHEMA_VERSION);
    assert.equal(inventory.schemaVersion, 'cli-environment-inventory/v1.0');
    assert.equal(inventory.mode, 'scan');
    assert.equal(inventory.readOnly, true);
    assert.equal(inventory.observedAt, '2026-11-20T12:00:00.000Z');
    assert.equal(inventory.cliLocations.schemaVersion, CLI_LOCATION_SCHEMA_VERSION);
    assert.equal(inventory.cliLocations.platform, 'linux');
    assert.equal(inventory.sessionCorrelations.schemaVersion, SESSION_CORRELATION_SCHEMA_VERSION);
    assert.equal(inventory.sessionCorrelations.correlatedAt, '2026-11-20T12:00:00.000Z');
    assert.deepEqual(inventory.sessionCorrelations.correlations, []);
  });

  test('buildCliEnvironmentInventory discovers all 8 expected CLI adapters', () => {
    const homeDir = makeTempDir();
    const inventory = buildCliEnvironmentInventory({
      homeDir,
      env: { HOME: homeDir },
      platform: 'linux'
    });

    const cliNames = inventory.cliLocations.clis.map((entry) => entry.cli);
    assert.deepEqual(cliNames, [
      'agy',
      'claude',
      'codex',
      'opencode',
      'hermes',
      'copilot',
      'cline',
      'vibe'
    ]);
  });

  test('buildCliEnvironmentInventory marks seeded temp directory paths as verified', () => {
    const homeDir = makeTempDir();
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });

    const inventory = buildCliEnvironmentInventory({
      homeDir,
      env: { HOME: homeDir },
      platform: 'linux'
    });

    const claude = inventory.cliLocations.clis.find((c) => c.cli === 'claude');
    const codex = inventory.cliLocations.clis.find((c) => c.cli === 'codex');
    assert.ok(claude, 'claude entry should exist');
    assert.ok(codex, 'codex entry should exist');

    const claudeStatuses = Object.values(claude.locations).flat().map((loc) => loc.status);
    const codexStatuses = Object.values(codex.locations).flat().map((loc) => loc.status);
    assert.ok(claudeStatuses.includes('verified'), 'seeded .claude dir should produce a verified location');
    assert.ok(codexStatuses.includes('verified'), 'seeded .codex dir should produce a verified location');
  });

  test('buildCliEnvironmentInventory correlates known and unknown CLI sessions with appropriate warnings', () => {
    const homeDir = makeTempDir();
    const inventory = buildCliEnvironmentInventory({
      homeDir,
      env: { HOME: homeDir },
      platform: 'linux',
      sessions: [
        { cli: 'claude', sessionId: 'sess-1', role: 'implementer', cacheState: 'warm_observed', status: 'active' },
        { cli: 'mystery-cli', sessionId: 'sess-2', role: 'reviewer', status: 'idle' }
      ]
    });

    const { correlations } = inventory.sessionCorrelations;
    assert.equal(correlations.length, 2);

    const [known, unknown] = correlations;
    assert.equal(known.compositeKey, 'claude:sess-1');
    assert.equal(known.cliMatched, true);
    assert.equal(known.observed.cacheState, 'warm_observed');
    assert.ok(known.warnings.includes('no_verified_runtime_location'));
    assert.ok(!known.warnings.includes('cache_state_unverified'));

    assert.equal(unknown.compositeKey, 'mystery-cli:sess-2');
    assert.equal(unknown.cliMatched, false);
    assert.equal(unknown.observed.cacheState, 'unknown');
    assert.ok(unknown.warnings.includes('cli_not_in_manifest:mystery-cli'));
    assert.ok(unknown.warnings.includes('cache_state_unverified'));
  });

  test('buildCliEnvironmentInventory sanitizes invalid cacheState values to unknown', () => {
    const homeDir = makeTempDir();
    const inventory = buildCliEnvironmentInventory({
      homeDir,
      env: { HOME: homeDir },
      platform: 'linux',
      sessions: [
        { cli: 'codex', sessionId: 's-valid', cacheState: 'cold_observed' },
        { cli: 'codex', sessionId: 's-invalid', cacheState: 'bogus_state' }
      ]
    });

    const [valid, invalid] = inventory.sessionCorrelations.correlations;
    assert.equal(valid.observed.cacheState, 'cold_observed');
    assert.equal(invalid.observed.cacheState, 'unknown');
    assert.ok(invalid.warnings.includes('cache_state_unverified'));
  });

  test('CLI script --json outputs valid JSON matching cli-environment-inventory/v1.0 schema', () => {
    const homeDir = makeTempDir();
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, '--json'], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config'), XDG_DATA_HOME: path.join(homeDir, '.local', 'share') },
      encoding: 'utf8'
    });

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.schemaVersion, CLI_ENVIRONMENT_INVENTORY_SCHEMA_VERSION);
    assert.equal(parsed.mode, 'scan');
    assert.equal(parsed.readOnly, true);
    assert.ok(Array.isArray(parsed.cliLocations.clis));
    assert.equal(parsed.cliLocations.clis.length, 8);
    assert.deepEqual(parsed.sessionCorrelations.correlations, []);
  });

  test('CLI script human-readable output includes header, per-CLI lines, and session count', () => {
    const homeDir = makeTempDir();
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config'), XDG_DATA_HOME: path.join(homeDir, '.local', 'share') },
      encoding: 'utf8'
    });

    const lines = stdout.trim().split('\n');
    assert.match(lines[0], /^CLI Environment Inventory \(cli-environment-inventory\/v1\.0, read-only\) observed /);
    for (const cli of ['agy', 'claude', 'codex', 'opencode', 'hermes', 'copilot', 'cline', 'vibe']) {
      assert.ok(
        lines.some((line) => line.startsWith(`- ${cli}: verified=`)),
        `expected summary line for ${cli}`
      );
    }
    assert.equal(lines[lines.length - 1], 'Sessions correlated: 0');
  });

  test('CLI script is strictly read-only and does not create files in isolated HOME', () => {
    const homeDir = makeTempDir();
    const before = fs.readdirSync(homeDir);

    execFileSync(process.execPath, [SCRIPT_PATH, '--json'], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, '.config'), XDG_DATA_HOME: path.join(homeDir, '.local', 'share') },
      encoding: 'utf8'
    });

    const afterEntries = fs.readdirSync(homeDir);
    assert.deepEqual(afterEntries, before);
  });
});

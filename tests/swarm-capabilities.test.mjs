import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilityManifest, CAPABILITY_MANIFEST_SCHEMA, CAPABILITY_MANIFEST_OWNER } from '../apps/api/src/toolchain/dispatch/capability-manifest.js';
import { CLI_COMMAND_SPECS, CLI_VERIFIED_AT } from '../apps/api/src/toolchain/dispatch/cli-commands.js';
import { DEFAULT_FIVE_HOUR_CAPS } from '../apps/api/src/toolchain/dispatch/burn-rate-pacer.js';

describe('swarm-capabilities.mjs / capability-manifest', () => {
  test('buildCapabilityManifest returns expected top-level structure', () => {
    const manifest = buildCapabilityManifest();

    assert.ok(manifest, 'manifest should be defined');
    assert.equal(manifest.schemaVersion, CAPABILITY_MANIFEST_SCHEMA);
    assert.equal(manifest.owner, CAPABILITY_MANIFEST_OWNER);
    assert.equal(manifest.verifiedAt, CLI_VERIFIED_AT);
    assert.ok(Array.isArray(manifest.burnOrder), 'burnOrder should be an array');
    assert.ok(manifest.fiveHourWindowCaps, 'fiveHourWindowCaps should be defined');
    assert.ok(manifest.cliArtifactBoundary, 'cliArtifactBoundary should be defined');
    assert.ok(manifest.clis, 'clis should be defined');
  });

  test('burnOrder matches canonical tier sequence', () => {
    const manifest = buildCapabilityManifest();

    assert.deepEqual(manifest.burnOrder, [
      'localResourceGated',
      'dailyOrRollingRateLimited',
      'monthlyPool',
      'weeklyPools',
      'remoteGpuPools'
    ]);
  });

  test('fiveHourWindowCaps references DEFAULT_FIVE_HOUR_CAPS', () => {
    const manifest = buildCapabilityManifest();

    // DEFAULT_FIVE_HOUR_CAPS is an empty object (uncapped policy)
    assert.deepEqual(manifest.fiveHourWindowCaps, DEFAULT_FIVE_HOUR_CAPS);
  });

  test('cliArtifactBoundary enforces mergeNativeArtifacts: false', () => {
    const manifest = buildCapabilityManifest();

    assert.equal(manifest.cliArtifactBoundary.mergeNativeArtifacts, false);
    assert.equal(manifest.cliArtifactBoundary.allowReadOnlyContextReference, true);
  });

  test('clis object contains all verified CLI entries', () => {
    const manifest = buildCapabilityManifest();
    const cliNames = Object.keys(manifest.clis);

    // Should have all 7 CLIs from CLI_COMMAND_SPECS
    assert.equal(cliNames.length, Object.keys(CLI_COMMAND_SPECS).length);

    const expectedClis = ['agy', 'opencode', 'cline', 'vibe', 'hermes', 'kilo', 'copilot'];
    for (const cli of expectedClis) {
      assert.ok(cliNames.includes(cli), `missing CLI: ${cli}`);
    }
  });

  test('each CLI entry has required properties with correct values', () => {
    const manifest = buildCapabilityManifest();

    for (const [cliName, cliSpec] of Object.entries(CLI_COMMAND_SPECS)) {
      const entry = manifest.clis[cliName];
      assert.ok(entry, `CLI entry for ${cliName} should exist`);

      assert.equal(entry.bin, cliSpec.bin, `bin mismatch for ${cliName}`);
      assert.deepEqual(entry.requiredFlags, [...cliSpec.requiredFlags], `requiredFlags mismatch for ${cliName}`);
      assert.equal(entry.headlessSupported, true, `headlessSupported should be true for ${cliName}`);
      assert.equal(entry.mergeNativeArtifacts, false, `mergeNativeArtifacts should be false for ${cliName}`);
    }
  });

  test('CLI entries are independent copies (not shared references)', () => {
    const manifest = buildCapabilityManifest();

    // Mutate one entry's requiredFlags
    const firstCli = Object.keys(manifest.clis)[0];
    manifest.clis[firstCli].requiredFlags.push('__test_mutation__');

    // Original CLI_COMMAND_SPECS should be unchanged
    const originalSpec = CLI_COMMAND_SPECS[firstCli];
    assert.ok(!originalSpec.requiredFlags.includes('__test_mutation__'),
      'CLI_COMMAND_SPECS should not be mutated by manifest changes');
  });

  test('manifest is deterministic (same input produces same output)', () => {
    const manifest1 = buildCapabilityManifest();
    const manifest2 = buildCapabilityManifest();

    assert.deepEqual(manifest1, manifest2);
  });

  test('schemaVersion is capability-manifest/v1.0', () => {
    const manifest = buildCapabilityManifest();

    assert.equal(manifest.schemaVersion, 'capability-manifest/v1.0');
  });

  test('owner is multi-project-workspace', () => {
    const manifest = buildCapabilityManifest();

    assert.equal(manifest.owner, 'multi-project-workspace');
  });

  test('verifiedAt matches CLI_VERIFIED_AT constant', () => {
    const manifest = buildCapabilityManifest();

    assert.equal(manifest.verifiedAt, '2026-11-20');
  });
});
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPENCODE_PROVIDERS,
  OPENCODE_PROVIDER_ORDER,
  AGY_POOLS,
  AGY_POOL_ORDER,
  AGY_MODELS,
  GEMINI_API_MODELS
} from '../scripts/rotate-model.mjs';

const scriptPath = fileURLToPath(new URL('../scripts/rotate-model.mjs', import.meta.url));
const repoEnvPath = fileURLToPath(new URL('../.env', import.meta.url));
const today = Math.floor(Date.now() / 86400000);

function makeTmpDir() {
  return join(tmpdir(), `rotate-model-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, WORKSPACE_TMP_DIR: cwd }
  });
}

function readState(cwd) {
  return JSON.parse(readFileSync(join(cwd, 'rotation-state.json'), 'utf8'));
}

function writeState(cwd, state) {
  writeFileSync(join(cwd, 'rotation-state.json'), JSON.stringify(state, null, 2));
}

function writeModel(cwd, state) {
  writeState(cwd, {
    day: today,
    providerIndex: 0,
    indices: Object.fromEntries(OPENCODE_PROVIDER_ORDER.map((provider) => [provider, 0])),
    agyDay: today,
    agyPoolIndex: 0,
    agyIndices: Object.fromEntries(AGY_POOL_ORDER.map((pool) => [pool, 0])),
    geminiApiDay: today,
    geminiApiIndex: 0,
    ...state
  });
}

function readEnvValue(name) {
  const content = readFileSync(repoEnvPath, 'utf8');
  return content.split(/\r?\n/).find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
}

let tmpDir;
let repoEnvSnapshot;

function prepareTmpDir() {
  tmpDir = makeTmpDir();
  mkdirSync(tmpDir, { recursive: true });
}

function snapshotRepoEnv() {
  repoEnvSnapshot = existsSync(repoEnvPath) ? readFileSync(repoEnvPath) : null;
}

function restoreRepoEnv() {
  if (repoEnvSnapshot === null) {
    rmSync(repoEnvPath, { force: true });
  } else {
    writeFileSync(repoEnvPath, repoEnvSnapshot);
  }
}

describe('rotate-model.mjs - exported constants', () => {
  test('OPENCODE_PROVIDER_ORDER has the four providers in order', () => {
    assert.deepEqual([...OPENCODE_PROVIDER_ORDER], [
      'console-groq',
      'console-nvidia',
      'console-openrouter',
      'opencode'
    ]);
  });

  test('every opencode provider has models prefixed with its name', () => {
    for (const provider of OPENCODE_PROVIDER_ORDER) {
      const models = OPENCODE_PROVIDERS[provider];
      assert.ok(Array.isArray(models) && models.length > 0, `Provider ${provider} should have models`);
      for (const model of models) {
        assert.ok(model.startsWith(`${provider}/`), `Model ${model} should be prefixed with ${provider}/`);
      }
    }
  });

  test('AGY_POOL_ORDER has the two pools', () => {
    assert.deepEqual([...AGY_POOL_ORDER], ['gemini', 'claude-gpt']);
  });

  test('every agy pool has models', () => {
    for (const pool of AGY_POOL_ORDER) {
      assert.ok(AGY_POOLS[pool].length > 0, `Pool ${pool} should have models`);
    }
  });

  test('AGY_MODELS flattens all pools in order', () => {
    assert.deepEqual(AGY_MODELS, AGY_POOL_ORDER.flatMap((pool) => AGY_POOLS[pool]));
  });

  test('GEMINI_API_MODELS is a non-empty array of strings', () => {
    assert.ok(Array.isArray(GEMINI_API_MODELS));
    assert.ok(GEMINI_API_MODELS.length > 0);
    for (const model of GEMINI_API_MODELS) {
      assert.equal(typeof model, 'string');
    }
  });
});

describe('rotate-model.mjs - --list via CLI', () => {
  beforeEach(prepareTmpDir);
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  test('lists every opencode provider and model by default', () => {
    const result = runCli(['--list'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    for (const provider of OPENCODE_PROVIDER_ORDER) {
      assert.ok(result.stdout.includes(provider), `Should list ${provider}`);
      for (const model of OPENCODE_PROVIDERS[provider]) {
        assert.ok(result.stdout.includes(model), `Should list model ${model}`);
      }
    }
  });

  test('lists only the selected opencode provider', () => {
    const result = runCli(['--list', '--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('console-groq'));
    for (const model of OPENCODE_PROVIDERS['console-groq']) {
      assert.ok(result.stdout.includes(model));
    }
    for (const provider of OPENCODE_PROVIDER_ORDER.filter((entry) => entry !== 'console-groq')) {
      assert.ok(!result.stdout.includes(provider), `Should not list ${provider}`);
    }
  });

  test('lists both agy pools', () => {
    const result = runCli(['--list', '--backend', 'agy'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    for (const pool of AGY_POOL_ORDER) {
      assert.ok(result.stdout.includes(`agy weekly pool [${pool}]`));
      for (const model of AGY_POOLS[pool]) {
        assert.ok(result.stdout.includes(model));
      }
    }
  });

  test('lists only the selected agy pool', () => {
    const result = runCli(['--list', '--backend', 'agy', '--pool', 'gemini'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('agy weekly pool [gemini]'));
    assert.ok(!result.stdout.includes('claude-gpt'));
    for (const model of AGY_POOLS.gemini) {
      assert.ok(result.stdout.includes(model));
    }
  });

  test('lists the gemini-api Free-tier roster', () => {
    const result = runCli(['--list', '--backend', 'gemini-api'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('gemini-api (keyring Free-tier roster):'));
    for (const model of GEMINI_API_MODELS) {
      assert.ok(result.stdout.includes(model));
    }
  });
});

describe('rotate-model.mjs - CLI rotation and .env writes', () => {
  beforeEach(() => {
    prepareTmpDir();
    snapshotRepoEnv();
  });

  afterEach(() => {
    restoreRepoEnv();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('first run advances to the next provider and writes state and .env', () => {
    const result = runCli(['--provider', 'console-nvidia'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const expectedModel = OPENCODE_PROVIDERS['console-nvidia'][1];
    assert.ok(result.stdout.includes(`Rotated to console-nvidia model: ${expectedModel}`));

    const state = readState(tmpDir);
    assert.equal(state.day, today);
    assert.equal(state.providerIndex, 0);
    assert.equal(state.indices['console-nvidia'], 1);

    assert.equal(readEnvValue('OPENCODE_AI_MODEL'), expectedModel);
  });

  test('new day advances the provider and model index', () => {
    writeModel(tmpDir, { day: today - 1, providerIndex: 0 });

    const result = runCli([], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.day, today);
    assert.equal(state.providerIndex, 1);
    assert.equal(state.indices['console-nvidia'], 1);
    assert.equal(state.indices['console-groq'], 0);
    assert.ok(result.stdout.includes('Rotated to console-nvidia model:'));
  });

  test('explicit provider keeps the provider index and model index', () => {
    writeModel(tmpDir, { day: today, providerIndex: 0, indices: { 'console-nvidia': 2 } });

    const result = runCli(['--provider', 'console-nvidia'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.providerIndex, 0);
    assert.equal(state.indices['console-nvidia'], 2);
    assert.ok(result.stdout.includes(`Rotated to console-nvidia model: ${OPENCODE_PROVIDERS['console-nvidia'][2]}`));
  });

  test('new day advances the agy pool and model index', () => {
    writeModel(tmpDir, { agyDay: today - 1, agyPoolIndex: 0 });

    const result = runCli(['--backend', 'agy'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.agyDay, today);
    assert.equal(state.agyPoolIndex, 1);
    assert.equal(state.agyIndices['claude-gpt'], 1);
    assert.ok(result.stdout.includes(`agy [claude-gpt] model: ${AGY_POOLS['claude-gpt'][1]}`));
  });

  test('explicit agy pool keeps the pool index and advances the model in that pool', () => {
    writeModel(tmpDir, { agyDay: today, agyPoolIndex: 0, agyIndices: { gemini: 2 } });

    const result = runCli(['--backend', 'agy', '--pool', 'gemini'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.agyPoolIndex, 0);
    assert.equal(state.agyIndices['gemini'], 2);
    assert.ok(result.stdout.includes(`agy [gemini] model: ${AGY_POOLS.gemini[2]}`));
  });

  test('new day advances the gemini-api model index', () => {
    writeModel(tmpDir, { geminiApiDay: today - 1, geminiApiIndex: 0 });

    const result = runCli(['--backend', 'gemini-api'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.geminiApiDay, today);
    assert.equal(state.geminiApiIndex, 1);
    assert.ok(result.stdout.includes(`gemini-api model: ${GEMINI_API_MODELS[1]}`));
  });

  test('explicit gemini-api model sets the index without advancing', () => {
    writeModel(tmpDir, { geminiApiDay: today, geminiApiIndex: 0 });
    const model = GEMINI_API_MODELS[2];

    const result = runCli(['--backend', 'gemini-api', '--model', model], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.geminiApiIndex, 2);
    assert.equal(state.geminiApiDay, today);
    assert.ok(result.stdout.includes(`gemini-api model: ${model}`));
  });

  test('creates .env with OPENCODE_AI_MODEL when absent', () => {
    if (existsSync(repoEnvPath)) rmSync(repoEnvPath, { force: true });
    assert.equal(existsSync(repoEnvPath), false, 'Expected .env to be absent before this test');
    writeModel(tmpDir, {});

    const result = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const content = readFileSync(repoEnvPath, 'utf8');
    assert.equal(content.trim(), `OPENCODE_AI_MODEL=${OPENCODE_PROVIDERS['console-groq'][0]}`);
  });

  test('updates an existing key and preserves unrelated lines', () => {
    writeModel(tmpDir, {});
    writeFileSync(repoEnvPath, 'EXISTING=old\nOPENCODE_AI_MODEL=old-value\n');

    const result = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const content = readFileSync(repoEnvPath, 'utf8');
    assert.ok(content.includes('EXISTING=old'));
    assert.ok(!content.includes('OPENCODE_AI_MODEL=old-value'));
    assert.equal(readEnvValue('OPENCODE_AI_MODEL'), OPENCODE_PROVIDERS['console-groq'][0]);
  });

  test('appends the key when .env has no trailing newline', () => {
    writeFileSync(repoEnvPath, 'EXISTING=value');

    const result = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const content = readFileSync(repoEnvPath, 'utf8');
    assert.ok(content.startsWith('EXISTING=value\nOPENCODE_AI_MODEL='));
  });

  test('handles an empty .env file', () => {
    writeModel(tmpDir, {});
    writeFileSync(repoEnvPath, '');

    const result = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    assert.equal(readFileSync(repoEnvPath, 'utf8').trim(), `OPENCODE_AI_MODEL=${OPENCODE_PROVIDERS['console-groq'][0]}`);
  });

  test('writes AGY_AI_MODEL for the agy backend', () => {
    writeModel(tmpDir, { agyDay: today, agyPoolIndex: 0, agyIndices: { gemini: 0 } });

    const result = runCli(['--backend', 'agy', '--pool', 'gemini'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    assert.equal(readEnvValue('AGY_AI_MODEL'), AGY_POOLS.gemini[0]);
  });

  test('writes GEMINI_API_MODEL for the gemini-api backend', () => {
    const model = GEMINI_API_MODELS[0];

    const result = runCli(['--backend', 'gemini-api', '--model', model], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    assert.equal(readEnvValue('GEMINI_API_MODEL'), model);
  });

  test('preserves unrelated state fields across backends', () => {
    writeModel(tmpDir, { customMarker: 'keep-me' });

    const first = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(first.status, 0, first.stderr);

    const second = runCli(['--backend', 'agy', '--pool', 'gemini'], tmpDir);
    assert.equal(second.status, 0, second.stderr);

    const state = readState(tmpDir);
    assert.equal(state.customMarker, 'keep-me');
    assert.ok('day' in state && 'agyDay' in state);
    assert.ok('indices' in state && 'agyIndices' in state);
  });

  test('handles a corrupted state file gracefully', () => {
    writeFileSync(join(tmpDir, 'rotation-state.json'), 'invalid json{');

    const result = runCli(['--provider', 'console-groq'], tmpDir);
    assert.equal(result.status, 0, result.stderr);

    const state = readState(tmpDir);
    assert.equal(state.day, today);
    assert.equal(state.providerIndex, 0); // explicit provider does not advance
    assert.equal(state.indices['console-groq'], 1);
  });
});

describe('rotate-model.mjs - dry-run is side-effect free', () => {
  beforeEach(() => {
    prepareTmpDir();
    snapshotRepoEnv();
  });

  afterEach(() => {
    restoreRepoEnv();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('prints the rotation without writing state or .env', () => {
    const result = runCli(['--dry-run'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith('[dry-run] Would rotate to '));
    assert.ok(!existsSync(join(tmpDir, 'rotation-state.json')));
    assert.equal(existsSync(repoEnvPath), repoEnvSnapshot !== null);
  });

  test('leaves an existing state file untouched', () => {
    writeModel(tmpDir, {});
    const before = readFileSync(join(tmpDir, 'rotation-state.json'), 'utf8');

    const result = runCli(['--provider', 'console-groq', '--dry-run'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      result.stdout.includes(
        `[dry-run] Would rotate to console-groq model: ${OPENCODE_PROVIDERS['console-groq'][0]}`
      )
    );
    assert.equal(readFileSync(join(tmpDir, 'rotation-state.json'), 'utf8'), before);
  });
});

describe('rotate-model.mjs - CLI validation', () => {
  beforeEach(prepareTmpDir);
  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

  test('rejects an unknown backend', () => {
    const result = runCli(['--backend', 'unknown', '--dry-run'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unsupported backend "unknown"/);
  });

  test('rejects an unknown opencode provider', () => {
    const result = runCli(['--backend', 'opencode', '--provider', 'invalid'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown OpenCode provider "invalid"/);
  });

  test('rejects an unknown agy pool', () => {
    const result = runCli(['--backend', 'agy', '--pool', 'invalid'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown Antigravity weekly pool "invalid"/);
  });

  test('rejects a pro-only gemini-api model', () => {
    const result = runCli(['--backend', 'gemini-api', '--model', 'gemini-4-argon'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires a paid tier and is blocked on the Free-tier gemini-api lane/);
  });

  test('rejects an unknown gemini-api model', () => {
    const result = runCli(['--backend', 'gemini-api', '--model', 'invalid-model'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown gemini-api Free-tier model "invalid-model"/);
  });

  test('rejects an unknown option', () => {
    const result = runCli(['--unknown'], tmpDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option: --unknown/);
  });

  test('treats --provider agy as the agy backend', () => {
    const result = runCli(['--provider', 'agy', '--dry-run'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Would rotate agy [claude-gpt] model:'));
  });

  test('accepts --pool as an override for the agy backend', () => {
    const result = runCli(['--backend', 'agy', '--pool=claude-gpt', '--dry-run'], tmpDir);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`agy [claude-gpt] model: ${AGY_POOLS['claude-gpt'][1]}`));
  });
});

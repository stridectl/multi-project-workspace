import { test, describe } from 'node:test';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ROOT_DIR,
  DEFAULT_ENV_FILE,
  DEFAULT_DATABASE_PATH,
  resolveDatabasePath,
  workspaceTmpDir,
  loadWorkspaceEnv,
  resolveDefaultProject,
  ENV_CONTRACT,
  ENV_CONTRACT_V1,
  ENV_CONTRACT_V2,
  ENV_CONTRACT_V3,
  ENV_CONTRACT_V4,
  ENV_CONTRACT_MIGRATION,
  ENV_CONTRACT_VERSION,
  parseEnvContractVersion,
  validateEnvContract,
  loadEnvContract,
  selectEnvContractVersion,
  resolveEnvContractSource,
  loadActiveEnvContract,
  resolveEnvFilePath
} from '../scripts/env.mjs';

describe('scripts/env.mjs', () => {
  describe('constants', () => {
    test('ROOT_DIR points to workspace root', () => {
      assert.ok(ROOT_DIR.includes('multi-project-workspace'));
    });

    test('DEFAULT_ENV_FILE is .env at workspace root', () => {
      assert.equal(DEFAULT_ENV_FILE, join(ROOT_DIR, '.env'));
    });

    test('DEFAULT_DATABASE_PATH is apps/api/data/workspace.sqlite', () => {
      assert.equal(DEFAULT_DATABASE_PATH, join(ROOT_DIR, 'apps/api/data/workspace.sqlite'));
    });
  });

  describe('resolveDatabasePath', () => {
    test('returns fallback when DATABASE_PATH not set', () => {
      const result = resolveDatabasePath({ env: {} });
      assert.equal(result, DEFAULT_DATABASE_PATH);
    });

    test('returns absolute path as-is when DATABASE_PATH is absolute', () => {
      const absolutePath = '/custom/path/db.sqlite';
      const result = resolveDatabasePath({ env: { DATABASE_PATH: absolutePath } });
      assert.equal(result, absolutePath);
    });

    test('resolves relative path against rootDir', () => {
      const result = resolveDatabasePath({ env: { DATABASE_PATH: 'data/custom.sqlite' }, rootDir: '/workspace' });
      assert.equal(result, '/workspace/data/custom.sqlite');
    });

    test('uses default rootDir when not provided', () => {
      const result = resolveDatabasePath({ env: { DATABASE_PATH: 'relative/path.sqlite' } });
      assert.equal(result, join(ROOT_DIR, 'relative/path.sqlite'));
    });
  });

  describe('workspaceTmpDir', () => {
    test('returns WORKSPACE_TMP_DIR when set', () => {
      const customTmp = '/custom/tmp/dir';
      const result = workspaceTmpDir({ env: { WORKSPACE_TMP_DIR: customTmp } });
      assert.equal(result, customTmp);
    });

    test('falls back to OS tmpdir/opencode when not set', () => {
      const result = workspaceTmpDir({ env: {} });
      assert.equal(result, join(tmpdir(), 'opencode'));
    });
  });

  describe('loadWorkspaceEnv', () => {
    test('returns empty object when .env and .env.enc both missing', async () => {
      const nonExistent = join(tmpdir(), 'non-existent-dir', '.env');
      const result = loadWorkspaceEnv({ env: {}, envFile: nonExistent });
      assert.deepEqual(result, {});
    });

    test('.env.local wins over .env, process.env wins over both', () => {
      const localPath = join(ROOT_DIR, '.env.local');
      assert.equal(existsSync(localPath), false, 'test requires no pre-existing .env.local');
      writeFileSync(localPath, 'PRECEDENCE_KEY=from-local\nLOCAL_ONLY=yes\n');
      try {
        const env = {};
        const result = loadWorkspaceEnv({ env });
        assert.equal(result.PRECEDENCE_KEY, 'from-local');
        assert.equal(result.LOCAL_ONLY, 'yes');
        assert.equal(env.PRECEDENCE_KEY, 'from-local');
        const env2 = { PRECEDENCE_KEY: 'from-process' };
        const result2 = loadWorkspaceEnv({ env: env2 });
        assert.equal(env2.PRECEDENCE_KEY, 'from-process');
      } finally {
        unlinkSync(localPath);
      }
    });
  });

  describe('resolveDefaultProject', () => {
    test('returns SWARM_DEFAULT_PROJECT when set', () => {
      const result = resolveDefaultProject({ SWARM_DEFAULT_PROJECT: 'my-project' });
      assert.equal(result, 'my-project');
    });

    test('returns WORKSPACE_DEFAULT_PROJECT when SWARM_DEFAULT_PROJECT not set', () => {
      const result = resolveDefaultProject({ WORKSPACE_DEFAULT_PROJECT: 'workspace-project' });
      assert.equal(result, 'workspace-project');
    });

    test('defaults to curl-ai-bridge when neither set', () => {
      const result = resolveDefaultProject({});
      assert.equal(result, 'curl-ai-bridge');
    });

    test('trims whitespace from values', () => {
      const result = resolveDefaultProject({ SWARM_DEFAULT_PROJECT: '  trimmed  ' });
      assert.equal(result, 'trimmed');
    });

    test('falls back to default when value is empty string', () => {
      const result = resolveDefaultProject({ SWARM_DEFAULT_PROJECT: '' });
      assert.equal(result, 'curl-ai-bridge');
    });
  });
});
describe('env contract versioning (v1/v2 migration)', () => {
  const v2Contract = () => ({
    ...ENV_CONTRACT,
    schemaVersion: ENV_CONTRACT_V2,
    migration: { reconciled: false, removedAliases: [] }
  });
  const writeContract = (contract) => {
    const path = join(tmpdir(), `env-contract-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify(contract));
    return path;
  };

  test('active workspace contract is v4 and reconciled', () => {
    assert.equal(ENV_CONTRACT_VERSION, 'v4');
    assert.equal(ENV_CONTRACT_MIGRATION.activeVersion, 'v4');
    assert.equal(ENV_CONTRACT_MIGRATION.targetVersion, 'v4');
    assert.equal(ENV_CONTRACT_MIGRATION.dualVersionSupported, true);
    assert.equal(ENV_CONTRACT_MIGRATION.reconciled, true);
  });

  test('parseEnvContractVersion tags v1, v2 and unknown documents', () => {
    assert.equal(parseEnvContractVersion({ schemaVersion: ENV_CONTRACT_V1 }), 'v1');
    assert.equal(parseEnvContractVersion({ schemaVersion: ENV_CONTRACT_V2 }), 'v2');
    assert.equal(parseEnvContractVersion({ schemaVersion: ENV_CONTRACT_V3 }), 'v3');
    assert.equal(parseEnvContractVersion({ schemaVersion: ENV_CONTRACT_V4 }), 'v4');
    assert.equal(parseEnvContractVersion({ schemaVersion: 'workspace-env-name-aliases/v9' }), null);
    assert.equal(parseEnvContractVersion({}), null);
  });

  test('validateEnvContract accepts both v1 and v2 documents', () => {
    const v1Doc = { ...ENV_CONTRACT, schemaVersion: ENV_CONTRACT_V1 };
    delete v1Doc.migration;
    assert.equal(validateEnvContract(v1Doc).version, 'v1');
    assert.equal(validateEnvContract(v2Contract()).version, 'v2');
  });

  test('v2 requires a valid migration block', () => {
    const noMig = { ...ENV_CONTRACT, schemaVersion: ENV_CONTRACT_V2 };
    delete noMig.migration;
    assert.throws(
      () => validateEnvContract(noMig),
      /invalid_migration_block/
    );
    assert.throws(
      () => validateEnvContract({ ...v2Contract(), migration: { reconciled: 'soon' } }),
      /invalid_migration_reconciled/
    );
    assert.throws(
      () => validateEnvContract({ ...v2Contract(), migration: { reconciled: true, removedAliases: ['bad name'] } }),
      /invalid_removed_alias/
    );
  });

  test('unknown schema versions are rejected', () => {
    assert.throws(
      () => validateEnvContract({ ...ENV_CONTRACT, schemaVersion: 'workspace-env-name-aliases/v9' }),
      /schema_version/
    );
  });

  test('v3 documents validate tuple pool bindings', () => {
    const binding = { pool: 'vercel', cli: 'aider', gateway: 'vercel', aggregator: 'vercel', legacy: 'vercel-aider' };
    const v3Doc = {
      ...ENV_CONTRACT, schemaVersion: ENV_CONTRACT_V3,
      migration: { reconciled: false, removedAliases: [] },
      poolBindings: [binding]
    };
    assert.equal(validateEnvContract(v3Doc).version, 'v3');
    assert.throws(
      () => validateEnvContract({ ...v3Doc, poolBindings: [binding, { ...binding }] }),
      /duplicate_pool_binding/
    );
    assert.throws(
      () => validateEnvContract({ ...v3Doc, poolBindings: [{ ...binding, cli: 'a|b' }] }),
      /invalid_pool_binding_value/
    );
    assert.equal(resolveEnvContractSource({ env: { SWARM_ENV_CONTRACT_VERSION: 'v3' } }).version, 'v3');
    const selected = selectEnvContractVersion({ env: { SWARM_ENV_CONTRACT_VERSION: 'v3' } });
    assert.equal(selected.active, 'v3');
    assert.deepEqual(selected.diagnostics, [{ type: 'version_unavailable', requested: 'v3', available: 'v4' }]);
  });

  test('poolAliases reject duplicate, self, and canonical-colliding aliases', () => {
    const base = v2Contract();
    assert.throws(
      () => validateEnvContract({ ...base, poolAliases: { 'pool-a': ['shared'], 'pool-b': ['shared'] } }),
      /pool_alias_collision:shared:pool-a:pool-b/
    );
    assert.throws(
      () => validateEnvContract({ ...base, poolAliases: { 'pool-a': ['pool-a'] } }),
      /pool_self_alias:pool-a/
    );
    assert.throws(
      () => validateEnvContract({ ...base, poolAliases: { 'pool-a': ['pool-b'], 'pool-b': [] } }),
      /pool_canonical_alias_collision:pool-b:pool-a/
    );
  });

  test('selectEnvContractVersion defaults to v4 after reconciliation', () => {
    assert.deepEqual(selectEnvContractVersion({ env: {} }), {
      active: 'v4', available: 'v4', pinned: false, diagnostics: []
    });
  });

  test('workflows can pin v1 (with a diagnostic while the default doc is v4)', () => {
    const result = selectEnvContractVersion({ env: { SWARM_ENV_CONTRACT_VERSION: 'v1' } });
    assert.equal(result.active, 'v1');
    assert.equal(result.pinned, true);
    assert.deepEqual(result.diagnostics, [{ type: 'version_unavailable', requested: 'v1', available: 'v4' }]);
  });

  test('v2 pin on a v4 document reports version_unavailable; v4 pin is clean', () => {
    const v2pin = selectEnvContractVersion({ env: { SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    assert.equal(v2pin.active, 'v2');
    assert.deepEqual(v2pin.diagnostics, [{ type: 'version_unavailable', requested: 'v2', available: 'v4' }]);
    const result = selectEnvContractVersion({ env: { SWARM_ENV_CONTRACT_VERSION: 'v4' } });
    assert.equal(result.active, 'v4');
    assert.deepEqual(result.diagnostics, []);
    assert.equal(resolveEnvContractSource({ env: { SWARM_ENV_CONTRACT_VERSION: 'v4' } }).version, 'v4');
  });

  test('invalid pins fall back to the default with a diagnostic', () => {
    const result = selectEnvContractVersion({ env: { SWARM_ENV_CONTRACT_VERSION: 'v9' } });
    assert.equal(result.active, 'v4');
    assert.equal(result.pinned, false);
    assert.equal(result.diagnostics[0].type, 'invalid_version_pin');
  });

  test('loadEnvContract reads a v2 document for migrated workflows', () => {
    const path = writeContract(v2Contract());
    const loaded = loadEnvContract(path, { env: { SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    assert.equal(loaded.version, 'v2');
    assert.deepEqual(loaded.diagnostics, []);
    unlinkSync(path);
  });

  test('loadEnvContract reports version_unavailable across versions during migration', () => {
    const v2Path = writeContract(v2Contract());
    const loadedV2 = loadEnvContract(v2Path, { env: { SWARM_ENV_CONTRACT_VERSION: 'v1' } });
    assert.equal(loadedV2.version, 'v2');
    assert.equal(loadedV2.diagnostics[0].type, 'version_unavailable');

    const loadedDefault = loadEnvContract(v2Path, { env: {} });
    assert.equal(loadedDefault.version, 'v2');
    assert.deepEqual(loadedDefault.diagnostics, []);
    unlinkSync(v2Path);
  });
});

describe('v2 contract document migration path', () => {
  test('the v2 document ships valid and reconciled as v2', () => {
    const loaded = loadActiveEnvContract({ env: { SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    assert.equal(loaded.version, 'v2');
    assert.equal(loaded.reason, 'pinned_v2_document');
    assert.deepEqual(loaded.diagnostics, []);
    assert.equal(loaded.contract.migration.reconciled, true);
    assert.equal(loaded.contract.aliases.SWARM_STATE_DIR[0], 'SWARM_STATE_ROOT');
  });

  test('default resolution uses the reconciled v4 document', () => {
    const source = resolveEnvContractSource({ env: {} });
    assert.equal(source.version, 'v4');
    const loaded = loadActiveEnvContract({ env: {} });
    assert.equal(loaded.version, 'v4');
    assert.equal(loaded.schemaVersion, ENV_CONTRACT_V4);
    assert.equal(loaded.contract.poolBindings.length, 27);
  });

  test('SWARM_ENV_CONTRACT_FILE override wins over the version pin', () => {
    const path = join(tmpdir(), `env-contract-override-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify({ ...ENV_CONTRACT }));
    const source = resolveEnvContractSource({ env: { SWARM_ENV_CONTRACT_FILE: path, SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    assert.equal(source.reason, 'file_override');
    assert.equal(source.path, path);
    unlinkSync(path);
  });

  test('v1 and v2 documents resolve loader profiles identically', () => {
    const loadedV2 = loadActiveEnvContract({ env: { SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    const v1Path = resolveEnvFilePath('workspace', { baseDir: ROOT_DIR, env: {} });
    const v2Path = resolveEnvFilePath('workspace', { baseDir: ROOT_DIR, env: {}, contract: loadedV2.contract });
    assert.equal(v1Path, v2Path);
  });

  test('loadWorkspaceEnv works unchanged under the v2 contract', () => {
    const loadedV2 = loadActiveEnvContract({ env: { SWARM_ENV_CONTRACT_VERSION: 'v2' } });
    const nonExistent = join(tmpdir(), 'no-such-dir', '.env');
    const result = loadWorkspaceEnv({ env: {}, envFile: nonExistent, contract: loadedV2.contract });
    assert.deepEqual(result, {});
  });
});

describe('env contract poolAliases (v2)', () => {
  const v2Contract = () => ({
    ...ENV_CONTRACT,
    schemaVersion: ENV_CONTRACT_V2,
    migration: { reconciled: false, removedAliases: [] },
    poolAliases: { groq: ['console-groq'] }
  });

  test('valid poolAliases pass v2 validation', () => {
    assert.equal(validateEnvContract(v2Contract()).version, 'v2');
  });

  test('malformed poolAliases fail v2 validation', () => {
    assert.throws(
      () => validateEnvContract({ ...v2Contract(), poolAliases: 'groq=console-groq' }),
      /pool_aliases_not_object/
    );
    assert.throws(
      () => validateEnvContract({ ...v2Contract(), poolAliases: { groq: 'console-groq' } }),
      /pool_aliases_not_array:groq/
    );
    assert.throws(
      () => validateEnvContract({ ...v2Contract(), poolAliases: { groq: ['bad name'] } }),
      /invalid_pool_alias_name:groq/
    );
  });

  test('the shipped v2 document carries the pool rename aliases', () => {
    const loaded = loadEnvContract(
      new URL('../scripts/env-name-aliases.v2.json', import.meta.url), { env: {} }
    );
    assert.equal(loaded.version, 'v2');
    assert.deepEqual(loaded.contract.poolAliases, {
      'mistral-vibe': ['free'],
      'opencode-opencode': ['opencode', 'free-cli-opencode', 'console-opencode', 'opencode-console-opencode'],
      'openai-codex': ['chatgpt-codex'],
      'groq-opencode': ['groq', 'console-groq'],
      'nvidia-opencode': ['nvidia-nim', 'console-nvidia'],
      'openrouter-opencode': ['openrouter', 'console-openrouter'],
      'vercel-aider': ['vercel', 'vercel-ai-gateway', 'aider'],
      'nous-hermes': ['hermes', 'nous-hermes-free'],
      'cloudflare-direct': ['cloudflare-worker', 'cloudflare-workers-ai'],
      'cline-pi': ['cline', 'cline-free', 'cline-pi-free'],
      'kilo-pi': ['kilo', 'kilo-pi-free'],
      'radius-pi': ['radius'],
      'gemini-agy': ['agy-gemini'],
      'claude-agy': ['agy-claude-gpt'],
      'gemini-api': [],
      'github-copilot': [],
      'vercel-fx': [],
      'kaggle-remote': ['kaggle', 'kaggle-ai-models', 'kaggle-tpu'],
      'colab-remote': ['colab', 'remote-gpu'],
      'openrouter-direct': [],
      'groq-direct': [],
      'nvidia-direct': [],
      'kilo-direct': [],
      'cline-direct': [],
      'vercel-direct': []
    });
  });
});

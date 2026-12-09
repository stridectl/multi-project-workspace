import { test, describe } from 'node:test';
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
  resolveDefaultProject
} from '../scripts/env.mjs';

describe('scripts/env.mjs', () => {
  describe('constants', () => {
    test('ROOT_DIR points to workspace root', () => {
      assert.ok(ROOT_DIR.endsWith('multi-project-workspace/.worktrees/implementer-db-m4'));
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
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  describeError,
  describeQuotaLimiter,
  checkQuotaConfiguration,
  checkAgySyncCalibration,
  checkServerlessConfiguration,
  runDoctorChecks,
  checkToolchainHealth
} from '../scripts/ai-doctor-checks.mjs';
import { createModelRegistry } from '../apps/api/src/modelRegistryHost.js';
import { resolveQuotaProfiles } from '../apps/api/src/modelBudget.js';
import { modelQuotaProfiles } from '../apps/api/src/modelRegistry.js';
import { AGY_POOL_DEFAULT_MODELS, AGY_QUOTA_POOLS } from '../apps/api/src/modelRegistry.js';
import { createDatabase } from '../apps/api/src/database.js';
import { collectSyncAuditWarnings, resolveLimitsForScope } from '../apps/api/src/modelBudget.js';
import { createModelBudget } from '../apps/api/src/modelBudgetAdapter.js';
import { ROOT_DIR } from '../scripts/env.mjs';

const DEFAULT_DATABASE_PATH = resolve(ROOT_DIR, 'apps/api/data/workspace.sqlite');

function createMockModels(overrides = {}) {
  const baseModels = [
    {
      id: 'local-0.5b',
      label: 'Qwen2.5-Coder 0.5B (local)',
      provider: 'local',
      execution: 'live',
      backend: 'http',
      callable: true,
      remote: false,
      resourceGated: true,
      limitKind: 'resource',
      autoSelect: true,
      billingCategory: 'free'
    },
    {
      id: 'local-1.5b',
      label: 'Qwen2.5-Coder 1.5B (local)',
      provider: 'local',
      execution: 'live',
      backend: 'http',
      callable: true,
      remote: false,
      resourceGated: true,
      limitKind: 'resource',
      autoSelect: true,
      billingCategory: 'free'
    },
    {
      id: 'colab-3b',
      label: 'Qwen2.5-Coder 3B (Colab)',
      provider: 'colab',
      execution: 'live',
      backend: 'colab-cli',
      callable: true,
      remote: true,
      limitKind: 'compute_utilization',
      autoSelect: false,
      billingCategory: 'free',
      cli: { session: 'workspace-qwen', requireGpu: true }
    },
    {
      id: 'kaggle-3b',
      label: 'Qwen2.5-Coder 3B (Kaggle)',
      provider: 'kaggle',
      execution: 'batch',
      backend: 'kaggle-cli',
      callable: true,
      remote: true,
      limitKind: 'compute_utilization',
      autoSelect: false,
      billingCategory: 'free',
      cli: { cancelFallback: 'none' }
    },
    {
      id: 'agy',
      label: 'Antigravity headless',
      provider: 'agy',
      execution: 'live',
      backend: 'agy-cli',
      callable: true,
      remote: true,
      limitKind: 'provider_model',
      autoSelect: false,
      billingCategory: 'free',
      quotaPools: ['gemini', 'claude-gpt'],
      quotaWindow: 'week',
      cli: { model: 'gemini-3.8-flash-medium' }
    },
    {
      id: 'serverless',
      label: 'Serverless API model',
      provider: 'serverless',
      execution: 'live',
      backend: 'http',
      callable: true,
      remote: true,
      limitKind: 'provider_model',
      autoSelect: false,
      billingCategory: 'payg',
      apiModel: 'gpt-4',
      apiKey: 'test-key',
      apiKeyEnv: 'SERVERLESS_AI_API_KEY',
      supportsJsonMode: true,
      chatPath: '/v1/chat/completions',
      healthPath: '/v1/models',
      autoSelect: false
    }
  ];
  return baseModels.map(model => ({ ...model, ...overrides[model.id] }));
}

function createMockEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    AGY_AI_MAX_REQUESTS_PER_5H: '100',
    AGY_AI_MAX_REQUESTS_PER_WEEK: '500',
    AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '50',
    AGY_AI_GEMINI_MAX_TOKENS_PER_5H: '100000',
    AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '200',
    AGY_AI_GEMINI_MAX_TOKENS_PER_WEEK: '500000',
    AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H: '50',
    AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_5H: '100000',
    AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '200',
    AGY_AI_CLAUDE_GPT_MAX_TOKENS_PER_WEEK: '500000',
    COLAB_AI_MAX_COMPUTE_SECONDS_PER_SESSION: '43200',
    COLAB_AI_MAX_COMPUTE_SECONDS_PER_DAY: '86400',
    COLAB_AI_MAX_REQUESTS_PER_DAY: '100',
    COLAB_AI_AUTO_SELECT: 'true',
    COLAB_AI_AUDIT_DIR: '/tmp/workspace-colab-audit',
    KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_WEEK: '302400',
    KAGGLE_AI_MAX_COMPUTE_SECONDS_PER_DAY: '43200',
    KAGGLE_AI_MAX_REQUESTS_PER_DAY: '100',
    OPENCODE_AI_MAX_REQUESTS_PER_DAY: '1000',
    SERVERLESS_AI_URL: 'https://api.example.com',
    SERVERLESS_AI_API_KEY: 'test-key',
    SERVERLESS_AI_MODEL: 'gpt-4',
    ...overrides
  };
}

describe('ai-doctor-checks.mjs exports', () => {
  describe('describeError', () => {
    test('returns error message for Error objects', () => {
      const error = new Error('test error message');
      assert.equal(describeError(error), 'test error message');
    });

    test('returns string representation for non-Error objects', () => {
      assert.equal(describeError('string error'), 'string error');
      assert.equal(describeError({ message: 'custom message' }), 'custom message');
      assert.equal(describeError(null), 'null');
      assert.equal(describeError(undefined), 'undefined');
    });
  });

  describe('describeQuotaLimiter', () => {
    test('formats usd_micros limits with session window', () => {
      const limit = {
        unit: 'usd_micros',
        limit: 5000000,
        window: 'session',
        windowMs: 18000000,
        reset: 'fixed',
        timezone: 'UTC'
      };
      const result = describeQuotaLimiter(limit);
      assert.ok(result.includes('$5.00 USD'));
      assert.ok(result.includes('per 5h session'));
    });

    test('formats usd_micros limits with pool reset', () => {
      const limit = {
        unit: 'usd_micros',
        limit: 10000000,
        window: 'none',
        reset: 'pool',
        timezone: 'UTC'
      };
      const result = describeQuotaLimiter(limit);
      assert.equal(result, '$10.00 USD in a depleting pool');
    });

    test('formats compute_seconds limits', () => {
      const limit = {
        unit: 'compute_seconds',
        limit: 3600,
        window: 'hour',
        reset: 'fixed',
        timezone: 'UTC'
      };
      const result = describeQuotaLimiter(limit);
      assert.ok(result.includes('3600 compute seconds'));
      assert.ok(result.includes('per fixed hour'));
    });

    test('formats requests limits with day window', () => {
      const limit = {
        unit: 'requests',
        limit: 100,
        window: 'day',
        reset: 'fixed',
        timezone: 'America/Los_Angeles'
      };
      const result = describeQuotaLimiter(limit);
      assert.ok(result.includes('100 requests'));
      assert.ok(result.includes('per fixed day (America/Los_Angeles)'));
    });
  });

  describe('checkQuotaConfiguration', () => {
    test('returns ok for models with quota profiles', () => {
      const models = createMockModels();
      const env = createMockEnv();
      const checks = checkQuotaConfiguration(models, { env });
      
      const okChecks = checks.filter(c => c.level === 'ok');
      assert.ok(okChecks.length > 0, 'Should have ok checks for models with quota');
    });

    test('returns warn for remote models without quota profiles', () => {
      const models = createMockModels({
        'serverless': { quotaLimits: undefined, apiKey: undefined }
      });
      const env = createMockEnv({ SERVERLESS_AI_API_KEY: undefined });
      const checks = checkQuotaConfiguration(models, { env });
      
      const warnChecks = checks.filter(c => c.level === 'warn');
      assert.ok(warnChecks.some(c => c.message.includes('no quota profile')), 'Should warn about missing quota');
    });

    test('includes billing category in messages', () => {
      const models = createMockModels({
        'serverless': { billingCategory: 'payg' }
      });
      const env = createMockEnv();
      const checks = checkQuotaConfiguration(models, { env });
      
      const serverlessCheck = checks.find(c => c.message.includes('Serverless'));
      assert.ok(serverlessCheck?.message.includes('Billing: payg'), 'Should include billing category');
    });

    test('returns error for invalid quota configuration', () => {
      const models = createMockModels();
      const env = { ...createMockEnv(), AI_QUOTA_PROFILES: 'invalid json' };
      const checks = checkQuotaConfiguration(models, { env });
      
      const errorChecks = checks.filter(c => c.level === 'error');
      assert.ok(errorChecks.some(c => c.message.includes('Quota configuration is invalid')), 'Should error on invalid config');
    });
  });

  describe('checkAgySyncCalibration', () => {
    test('returns empty array when database does not exist', () => {
      const models = createMockModels();
      const checks = checkAgySyncCalibration(models, { 
        databasePath: '/nonexistent/path.sqlite' 
      });
      assert.deepEqual(checks, []);
    });

    test('returns empty array when no pools are calibrated', () => {
      const models = createMockModels();
      const env = createMockEnv();
      const checks = checkAgySyncCalibration(models, { 
        env,
        databasePath: '/tmp/test-nonexistent.sqlite'
      });
      assert.deepEqual(checks, []);
    });
  });

  describe('checkServerlessConfiguration', () => {
    test('warns when apiModel is missing', () => {
      const models = createMockModels({
        'serverless': { apiModel: undefined }
      });
      const checks = checkServerlessConfiguration(models);
      
      const warnChecks = checks.filter(c => c.level === 'warn');
      assert.ok(warnChecks.some(c => c.message.includes('no apiModel configured')), 'Should warn about missing apiModel');
    });

    test('warns when apiKey is missing', () => {
      const models = createMockModels({
        'serverless': { apiKey: undefined, apiKeyEnv: 'TEST_KEY' }
      });
      const checks = checkServerlessConfiguration(models);
      
      const warnChecks = checks.filter(c => c.level === 'warn');
      assert.ok(warnChecks.some(c => c.message.includes('TEST_KEY is not set')), 'Should warn about missing API key');
    });

    test('warns when apiKey and apiKeyEnv are both missing', () => {
      const models = createMockModels({
        'serverless': { apiKey: undefined, apiKeyEnv: undefined }
      });
      const checks = checkServerlessConfiguration(models);
      
      const warnChecks = checks.filter(c => c.level === 'warn');
      assert.ok(warnChecks.some(c => c.message.includes('no API key or apiKeyEnv configured')), 'Should warn about missing key config');
    });

    test('returns ok with configuration details when properly configured', () => {
      const models = createMockModels();
      const checks = checkServerlessConfiguration(models);
      
      const okChecks = checks.filter(c => c.level === 'ok');
      assert.ok(okChecks.some(c => c.message.includes('chat /v1/chat/completions')), 'Should include chat path');
      assert.ok(okChecks.some(c => c.message.includes('health /v1/models')), 'Should include health path');
      assert.ok(okChecks.some(c => c.message.includes('JSON mode enabled')), 'Should include JSON mode status');
    });
  });

  describe('runDoctorChecks', () => {
    test('runs all checks and returns collected entries', async () => {
      const env = createMockEnv();
      const modelClient = { 
        probe: mock.fn(async () => ({ ok: true }))
      };
      
      const result = await runDoctorChecks({ env, modelClient, offline: true });
      
      assert.ok(result.checks);
      assert.ok(Array.isArray(result.checks));
      assert.ok(result.checks.length > 0);
      
      const areas = new Set(result.checks.map(c => c.area));
      assert.ok(areas.has('node'));
      assert.ok(areas.has('database'));
      assert.ok(areas.has('quota'));
      assert.ok(areas.has('serverless'));
      assert.ok(areas.has('selection'));
      assert.ok(areas.has('safety'));
      assert.ok(areas.has('probing'));
    });

    test('skips probing when offline is true', async () => {
      const env = createMockEnv();
      const modelClient = { 
        probe: mock.fn(async () => ({ ok: true }))
      };
      
      const result = await runDoctorChecks({ env, modelClient, offline: true });
      
      assert.ok(result.checks.some(c => c.level === 'info' && c.area === 'probing' && c.message.includes('skipped')));
      assert.equal(modelClient.probe.mock.callCount(), 0);
    });

    test('records error when quota configuration is invalid', async () => {
      const env = { ...createMockEnv(), AI_QUOTA_PROFILES: 'invalid json{{' };
      
      const result = await runDoctorChecks({ env, offline: true });
      
      assert.ok(result.checks.some(c => c.level === 'error' && c.area === 'quota'));
    });
  });

  describe('checkToolchainHealth', () => {
    test('returns toolchain doctor checks', () => {
      const checks = checkToolchainHealth();
      
      assert.ok(Array.isArray(checks));
    });
  });

  describe('Integration with model registry and budget', () => {
    test('createModelRegistry produces models compatible with doctor checks', () => {
      const env = createMockEnv();
      const models = createModelRegistry({ env });
      
      assert.ok(Array.isArray(models));
      assert.ok(models.length > 0);
      
      for (const model of models) {
        assert.ok(model.id);
        assert.ok(model.label);
        assert.ok(model.provider);
        assert.ok(typeof model.remote === 'boolean');
      }
    });

    test('resolveQuotaProfiles works with registry models', () => {
      const env = createMockEnv();
      const models = createModelRegistry({ env });
      const profiles = modelQuotaProfiles(models);
      const resolved = resolveQuotaProfiles({ env, profiles });
      
      assert.ok(resolved instanceof Map);
    });

    test('checkQuotaConfiguration works with real registry models', () => {
      const env = createMockEnv();
      const models = createModelRegistry({ env });
      const checks = checkQuotaConfiguration(models, { env });
      
      assert.ok(Array.isArray(checks));
      assert.ok(checks.length > 0);
    });
  });
});
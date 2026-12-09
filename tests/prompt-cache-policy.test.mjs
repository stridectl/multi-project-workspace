import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { POOL_CACHE_PROFILES, cacheAdvisory } from '../scripts/prompt-cache-policy.mjs';

describe('prompt-cache-policy.mjs / POOL_CACHE_PROFILES', () => {
  test('is a frozen object', () => {
    assert.equal(Object.isFrozen(POOL_CACHE_PROFILES), true);
  });

  test('contains expected pool keys', () => {
    const keys = Object.keys(POOL_CACHE_PROFILES);
    assert.ok(keys.includes('console-groq'));
    assert.ok(keys.includes('opencode-console-groq'));
    assert.ok(keys.includes('cloudflare-workers-ai'));
    assert.equal(keys.length, 3);
  });

  test('console-groq profile has correct structure', () => {
    const profile = POOL_CACHE_PROFILES['console-groq'];
    assert.equal(profile.provider, 'groq');
    assert.equal(profile.cacheable, true);
    assert.equal(profile.ttlMs, 2 * 60 * 60 * 1000);
    assert.equal(profile.sliding, true);
    assert.equal(profile.discount, 0.5);
    assert.ok(profile.cacheableModelPattern instanceof RegExp);
    assert.equal(Object.isFrozen(profile), true);
  });

  test('opencode-console-groq profile mirrors console-groq', () => {
    const profile = POOL_CACHE_PROFILES['opencode-console-groq'];
    assert.equal(profile.provider, 'groq');
    assert.equal(profile.cacheable, true);
    assert.equal(profile.ttlMs, 2 * 60 * 60 * 1000);
    assert.equal(profile.sliding, true);
    assert.equal(profile.discount, 0.5);
    assert.ok(profile.cacheableModelPattern instanceof RegExp);
    assert.equal(Object.isFrozen(profile), true);
  });

  test('cloudflare-workers-ai profile is explicitly non-cacheable', () => {
    const profile = POOL_CACHE_PROFILES['cloudflare-workers-ai'];
    assert.equal(profile.provider, 'cloudflare');
    assert.equal(profile.cacheable, false);
    assert.equal(profile.reason, 'pool_no_published_cache_contract');
    assert.equal(Object.isFrozen(profile), true);
  });

  test('cacheableModelPattern matches only gpt-oss models', () => {
    const pattern = POOL_CACHE_PROFILES['console-groq'].cacheableModelPattern;

    assert.ok(pattern.test('gpt-oss-20b'));
    assert.ok(pattern.test('gpt-oss-120b'));
    assert.ok(pattern.test('gpt-oss-safeguard-20b'));

    assert.ok(!pattern.test('gpt-oss-70b'));
    assert.ok(!pattern.test('gpt-4'));
    assert.ok(!pattern.test('llama-3.1-70b'));
    assert.ok(!pattern.test(''));
    assert.ok(!pattern.test('gpt-oss-20b-extra'));
  });
});

describe('prompt-cache-policy.mjs / cacheAdvisory', () => {
  describe('basic cacheEligible / cacheUnknown logic', () => {
    test('returns cacheEligible=true for console-groq with eligible model', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.pool, 'console-groq');
      assert.equal(result.model, 'gpt-oss-20b');
      assert.equal(result.ttlMs, 2 * 60 * 60 * 1000);
      assert.equal(result.sliding, true);
      assert.equal(result.discount, 0.5);
    });

    test('returns cacheEligible=true for opencode-console-groq with eligible model', () => {
      const result = cacheAdvisory({ pool: 'opencode-console-groq', model: 'gpt-oss-120b' });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.pool, 'opencode-console-groq');
      assert.equal(result.model, 'gpt-oss-120b');
    });

    test('returns cacheEligible=true for safeguard model', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-oss-safeguard-20b' });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.cacheUnknown, false);
    });

    test('returns cacheEligible=false with reason for console-groq with ineligible model', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'llama-3.1-70b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.pool, 'console-groq');
      assert.equal(result.model, 'llama-3.1-70b');
    });

    test('returns cacheUnknown=true for cloudflare-workers-ai', () => {
      const result = cacheAdvisory({ pool: 'cloudflare-workers-ai', model: 'any-model' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.reason, 'pool_no_published_cache_contract');
      assert.equal(result.pool, 'cloudflare-workers-ai');
    });

    test('returns cacheUnknown=true for pool not in POOL_CACHE_PROFILES', () => {
      const result = cacheAdvisory({ pool: 'nous-hermes-free', model: 'some-model' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, 'nous-hermes-free');
      assert.ok(!('reason' in result));
    });

    test('returns cacheUnknown=true for vercel-ai-gateway', () => {
      const result = cacheAdvisory({ pool: 'vercel-ai-gateway', model: 'any' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });

    test('returns cacheUnknown=true for gemini-api-key', () => {
      const result = cacheAdvisory({ pool: 'gemini-api-key', model: 'gemini-1.5-pro' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });

    test('returns cacheUnknown=true for agy-gemini', () => {
      const result = cacheAdvisory({ pool: 'agy-gemini', model: 'gemini-1.5-pro' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });

    test('returns cacheUnknown=true for github-copilot', () => {
      const result = cacheAdvisory({ pool: 'github-copilot', model: 'gpt-4' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });

    test('returns cacheUnknown=true for local-llama-cpp', () => {
      const result = cacheAdvisory({ pool: 'local-llama-cpp', model: 'llama-3.1-8b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });
  });

  describe('null/undefined pool handling', () => {
    test('handles undefined pool', () => {
      const result = cacheAdvisory({ pool: undefined, model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null);
      assert.equal(result.model, 'gpt-oss-20b');
    });

    test('handles null pool', () => {
      const result = cacheAdvisory({ pool: null, model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null);
      assert.equal(result.model, 'gpt-oss-20b');
    });

    test('handles empty string pool', () => {
      const result = cacheAdvisory({ pool: '', model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null); // '' || null = null
      assert.equal(result.model, 'gpt-oss-20b');
    });

    test('handles missing pool argument entirely', () => {
      const result = cacheAdvisory({ model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null);
      assert.equal(result.model, 'gpt-oss-20b');
    });

    test('handles completely empty arguments', () => {
      const result = cacheAdvisory({});
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null);
      assert.equal(result.model, null);
    });

    test('handles no arguments at all', () => {
      const result = cacheAdvisory();
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.equal(result.pool, null);
      assert.equal(result.model, null);
    });
  });

  describe('null/undefined model handling', () => {
    test('handles undefined model for cacheable pool', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: undefined });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.model, null);
    });

    test('handles null model for cacheable pool', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: null });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.model, null);
    });

    test('handles empty string model for cacheable pool', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: '' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.model, null); // '' || null = null
    });

    test('handles missing model for cacheable pool', () => {
      const result = cacheAdvisory({ pool: 'console-groq' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.model, null);
    });
  });

  describe('warmReturnWithinTtl logic', () => {
    const now = '2026-12-09T12:00:00.000Z';
    const ttlMs = 2 * 60 * 60 * 1000; // 2 hours

    test('returns warmReturnWithinTtl=true when lastAttemptAt is within TTL', () => {
      const lastAttemptAt = '2026-12-09T11:00:00.000Z'; // 1 hour ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt,
        now
      });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.warmReturnWithinTtl, true);
      assert.equal(result.lastAttemptAt, lastAttemptAt);
    });

    test('returns warmReturnWithinTtl=false when lastAttemptAt is past TTL', () => {
      const lastAttemptAt = '2026-12-09T09:00:00.000Z'; // 3 hours ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt,
        now
      });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.warmReturnWithinTtl, false);
      assert.equal(result.lastAttemptAt, lastAttemptAt);
    });

    test('returns warmReturnWithinTtl=true at exactly TTL boundary (less than TTL)', () => {
      const lastAttemptAt = '2026-12-09T10:00:00.001Z'; // 1 hour 59 min 59.999 sec ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt,
        now
      });
      assert.equal(result.warmReturnWithinTtl, true);
    });

    test('returns warmReturnWithinTtl=false at exactly TTL boundary (equal to TTL)', () => {
      const lastAttemptAt = '2026-12-09T10:00:00.000Z'; // exactly 2 hours ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt,
        now
      });
      assert.equal(result.warmReturnWithinTtl, false);
    });

    test('returns warmReturnWithinTtl=null for non-cacheable pool', () => {
      const result = cacheAdvisory({
        pool: 'cloudflare-workers-ai',
        model: 'any',
        lastAttemptAt: '2026-12-09T11:00:00.000Z',
        now
      });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.ok(!('warmReturnWithinTtl' in result));
    });

    test('returns warmReturnWithinTtl=null for unknown pool', () => {
      const result = cacheAdvisory({
        pool: 'nous-hermes-free',
        model: 'any',
        lastAttemptAt: '2026-12-09T11:00:00.000Z',
        now
      });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
      assert.ok(!('warmReturnWithinTtl' in result));
    });

    test('returns warmReturnWithinTtl for cacheable pool with ineligible model (pool is cacheable)', () => {
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'llama-3.1-70b',
        lastAttemptAt: '2026-12-09T11:00:00.000Z',
        now
      });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      // warmReturnWithinTtl is added because pool profile is cacheable, regardless of model eligibility
      assert.ok('warmReturnWithinTtl' in result);
      assert.equal(typeof result.warmReturnWithinTtl, 'boolean');
    });

    test('handles missing now parameter (uses Date.now implicitly)', () => {
      const lastAttemptAt = new Date(Date.now() - 30 * 60 * 1000).toISOString(); // 30 min ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt
      });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.warmReturnWithinTtl, true);
    });

    test('handles past TTL with missing now parameter', () => {
      const lastAttemptAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(); // 3 hours ago
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt
      });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.warmReturnWithinTtl, false);
    });

    test('handles invalid lastAttemptAt string', () => {
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt: 'not-a-date',
        now: '2026-12-09T12:00:00.000Z'
      });
      assert.equal(result.warmReturnWithinTtl, null);
    });

    test('handles invalid now string', () => {
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt: '2026-12-09T11:00:00.000Z',
        now: 'not-a-date'
      });
      assert.equal(result.warmReturnWithinTtl, null);
    });

    test('handles both invalid lastAttemptAt and now', () => {
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt: 'not-a-date',
        now: 'also-not-a-date'
      });
      assert.equal(result.warmReturnWithinTtl, null);
    });
  });

  describe('opencode-console-groq specific tests', () => {
    test('returns cacheEligible=true for eligible model', () => {
      const result = cacheAdvisory({ pool: 'opencode-console-groq', model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, true);
      assert.equal(result.cacheUnknown, false);
    });

    test('returns cacheEligible=false for ineligible model', () => {
      const result = cacheAdvisory({ pool: 'opencode-console-groq', model: 'gpt-4' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
    });

    test('warmReturnWithinTtl works for opencode-console-groq', () => {
      const now = '2026-12-09T12:00:00.000Z';
      const result = cacheAdvisory({
        pool: 'opencode-console-groq',
        model: 'gpt-oss-120b',
        lastAttemptAt: '2026-12-09T11:00:00.000Z',
        now
      });
      assert.equal(result.warmReturnWithinTtl, true);
    });
  });

  describe('case sensitivity and edge cases', () => {
    test('pool keys are case sensitive', () => {
      const result = cacheAdvisory({ pool: 'CONSOLE-GROQ', model: 'gpt-oss-20b' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.cacheUnknown, true);
    });

    test('model matching is case sensitive', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'GPT-OSS-20B' });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
    });

    test('model string conversion handles non-string input', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 123 });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
      assert.equal(result.model, 123);
    });

    test('model string conversion handles object input', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: { name: 'gpt-oss-20b' } });
      assert.equal(result.cacheEligible, false);
      assert.equal(result.reason, 'model_not_in_cacheable_set');
    });
  });

  describe('return value structure consistency', () => {
    test('always includes pool and model fields', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-oss-20b' });
      assert.ok('pool' in result);
      assert.ok('model' in result);
    });

    test('includes ttlMs, sliding, discount when cacheable', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-oss-20b' });
      assert.ok('ttlMs' in result);
      assert.ok('sliding' in result);
      assert.ok('discount' in result);
    });

    test('does not include ttlMs, sliding, discount when not cacheable', () => {
      const result = cacheAdvisory({ pool: 'nous-hermes-free', model: 'any' });
      assert.ok(!('ttlMs' in result));
      assert.ok(!('sliding' in result));
      assert.ok(!('discount' in result));
    });

    test('does not include ttlMs, sliding, discount for non-cacheable pool', () => {
      const result = cacheAdvisory({ pool: 'cloudflare-workers-ai', model: 'any' });
      assert.ok(!('ttlMs' in result));
      assert.ok(!('sliding' in result));
      assert.ok(!('discount' in result));
    });

    test('includes ttlMs, sliding, discount for ineligible model on cacheable pool (pool profile is cacheable)', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-4' });
      assert.ok('ttlMs' in result);
      assert.ok('sliding' in result);
      assert.ok('discount' in result);
      assert.equal(result.ttlMs, 2 * 60 * 60 * 1000);
      assert.equal(result.sliding, true);
      assert.equal(result.discount, 0.5);
    });

    test('includes lastAttemptAt when provided', () => {
      const result = cacheAdvisory({
        pool: 'console-groq',
        model: 'gpt-oss-20b',
        lastAttemptAt: '2026-12-09T11:00:00.000Z'
      });
      assert.equal(result.lastAttemptAt, '2026-12-09T11:00:00.000Z');
    });

    test('does not include lastAttemptAt when not provided', () => {
      const result = cacheAdvisory({ pool: 'console-groq', model: 'gpt-oss-20b' });
      assert.ok(!('lastAttemptAt' in result));
    });
  });
});
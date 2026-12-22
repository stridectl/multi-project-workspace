import { test, describe, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDurationSeconds,
  formatDuration,
  parsePercent,
  parseCliArgs,
  summarizePool,
  hasExplicitConsoleGoogleConfig,
  buildQuotaReport
} from '../scripts/ai-quota.mjs';
import { collectSyncAuditWarnings } from '../apps/api/src/modelBudget.js';
import { createModelBudget } from '../apps/api/src/modelBudgetAdapter.js';
import { createDatabase } from '../apps/api/src/database.js';

describe('ai-quota.mjs', () => {
  describe('parseDurationSeconds', () => {
    test('parses plain seconds', () => {
      assert.equal(parseDurationSeconds('900'), 900);
      assert.equal(parseDurationSeconds('0'), 0);
    });

    test('parses seconds with "s" suffix', () => {
      assert.equal(parseDurationSeconds('900s'), 900);
      assert.equal(parseDurationSeconds('30s'), 30);
    });

    test('parses minutes', () => {
      assert.equal(parseDurationSeconds('15m'), 900);
      assert.equal(parseDurationSeconds('1m'), 60);
    });

    test('parses hours', () => {
      assert.equal(parseDurationSeconds('1h'), 3600);
      assert.equal(parseDurationSeconds('2h'), 7200);
    });

    test('parses days', () => {
      assert.equal(parseDurationSeconds('1d'), 86400);
      assert.equal(parseDurationSeconds('2d'), 172800);
    });

    test('parses compound durations', () => {
      assert.equal(parseDurationSeconds('1h 30m'), 5400);
      assert.equal(parseDurationSeconds('163h 15m'), 587700);
      assert.equal(parseDurationSeconds('2d 3h 4m 5s'), 183845);
    });

    test('handles whitespace and case insensitivity', () => {
      assert.equal(parseDurationSeconds('  1H  30M  '), 5400);
      assert.equal(parseDurationSeconds('1h30m'), 5400);
    });

    test('returns undefined for empty/undefined input', () => {
      assert.equal(parseDurationSeconds(undefined), undefined);
      assert.equal(parseDurationSeconds(''), undefined);
      assert.equal(parseDurationSeconds(null), undefined);
    });

    test('throws on invalid format', () => {
      assert.throws(() => parseDurationSeconds('invalid'), /Invalid duration/);
      assert.throws(() => parseDurationSeconds('1x'), /Invalid duration/);
    });
  });

  describe('formatDuration', () => {
    test('returns "ready" for non-positive seconds', () => {
      assert.equal(formatDuration(0), 'ready');
      assert.equal(formatDuration(-1), 'ready');
      assert.equal(formatDuration(NaN), 'ready');
    });

    test('formats seconds', () => {
      assert.equal(formatDuration(30), '30s');
      assert.equal(formatDuration(59), '59s');
    });

    test('formats minutes', () => {
      assert.equal(formatDuration(60), '1m');
      assert.equal(formatDuration(90), '1m');
      assert.equal(formatDuration(3599), '59m');
    });

    test('formats hours and minutes', () => {
      assert.equal(formatDuration(3600), '1h 0m');
      assert.equal(formatDuration(5400), '1h 30m');
      assert.equal(formatDuration(7200), '2h 0m');
    });
  });

  describe('parsePercent', () => {
    test('parses valid percentages', () => {
      assert.equal(parsePercent('50'), 50);
      assert.equal(parsePercent('0'), 0);
      assert.equal(parsePercent('100'), 100);
      assert.equal(parsePercent('33.3'), 33.3);
    });

    test('returns undefined for undefined input', () => {
      assert.equal(parsePercent(undefined), undefined);
    });

    test('throws on out of range', () => {
      assert.throws(() => parsePercent('-1', '--test'), /must be a percentage between 0 and 100/);
      assert.throws(() => parsePercent('101', '--test'), /must be a percentage between 0 and 100/);
    });

    test('throws on non-numeric', () => {
      assert.throws(() => parsePercent('abc', '--test'), /must be a percentage between 0 and 100/);
    });
  });

  describe('parseCliArgs', () => {
    test('parses positional arguments', () => {
      const result = parseCliArgs(['status', 'arg1', 'arg2']);
      assert.deepEqual(result.positionals, ['status', 'arg1', 'arg2']);
      assert.deepEqual(result.options, {});
    });

    test('parses flag options', () => {
      const result = parseCliArgs(['--json', '--help']);
      assert.deepEqual(result.options, { '--json': true, '--help': true });
      assert.deepEqual(result.positionals, []);
    });

    test('parses value options with space', () => {
      const result = parseCliArgs(['--database', '/path/to/db']);
      assert.deepEqual(result.options, { '--database': '/path/to/db' });
    });

    test('parses value options with equals', () => {
      const result = parseCliArgs(['--database=/path/to/db']);
      assert.deepEqual(result.options, { '--database': '/path/to/db' });
    });

    test('parses mixed arguments', () => {
      const result = parseCliArgs(['sync', '--json', '--gemini-weekly', '50', 'extra']);
      assert.deepEqual(result.positionals, ['sync', 'extra']);
      assert.deepEqual(result.options, { '--json': true, '--gemini-weekly': '50' });
    });

    test('throws on unknown option', () => {
      assert.throws(() => parseCliArgs(['--unknown']), /Unknown option/);
    });

    test('throws on missing value', () => {
      assert.throws(() => parseCliArgs(['--database']), /requires a value/);
    });
  });

  describe('hasExplicitConsoleGoogleConfig', () => {
    test('returns true when OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY is set', () => {
      const env = { OPENCODE_AI_GOOGLE_MAX_REQUESTS_PER_DAY: '100' };
      assert.equal(hasExplicitConsoleGoogleConfig(env), true);
    });

    test('returns true when OPENCODE_AI_MODEL starts with console-google/', () => {
      const env = { OPENCODE_AI_MODEL: 'console-google/gemini-3.8-flash' };
      assert.equal(hasExplicitConsoleGoogleConfig(env), true);
    });

    test('returns true when AI_QUOTA_PROFILES includes console-google', () => {
      const env = { AI_QUOTA_PROFILES: '{"console-google": []}' };
      assert.equal(hasExplicitConsoleGoogleConfig(env), true);
    });

    test('returns false when no relevant config is set', () => {
      const env = {};
      assert.equal(hasExplicitConsoleGoogleConfig(env), false);
    });

    test('returns false for unrelated configs', () => {
      const env = { OPENCODE_AI_GROQ_MAX_REQUESTS_PER_DAY: '100' };
      assert.equal(hasExplicitConsoleGoogleConfig(env), false);
    });
  });

  describe('summarizePool', () => {
    let mockBudget;
    let mockDb;

    before(async () => {
      mockDb = createDatabase(':memory:');
      // Create a mock budget with controlled snapshot responses
      mockBudget = createModelBudget({
        env: {
          AGY_AI_MAX_REQUESTS_PER_WEEK: '100',
          AGY_AI_MAX_REQUESTS_PER_5H: '20',
          AGY_AI_SESSION_HOURS: '5'
        },
        repository: mockDb,
        now: () => Date.now()
      });
    });

    after(() => {
      mockDb.close();
    });

    test('returns configured pool summary with weekly and session limiters', () => {
      const result = summarizePool(mockBudget, 'agy', 'gemini', 'Test Pool');

      assert.ok(result);
      assert.equal(result.target, 'agy@gemini');
      assert.equal(result.label, 'Test Pool');
      assert.ok(typeof result.ok === 'boolean');
      assert.ok(typeof result.configured === 'boolean');
      assert.ok(typeof result.aheadOfPace === 'boolean');
      assert.ok(typeof result.behindPace === 'boolean');
      assert.ok(typeof result.harvestableSession === 'boolean');
      assert.ok(typeof result.pacedHeadroom === 'number');
      assert.ok(typeof result.roleAdvice === 'string');

      if (result.weekly) {
        assert.ok(typeof result.weekly.remainingPct === 'number');
        assert.ok(typeof result.weekly.used === 'number');
        assert.ok(typeof result.weekly.limit === 'number');
        assert.ok(typeof result.weekly.resetsIn === 'string');
      }

      if (result.session5h) {
        assert.ok(typeof result.session5h.remainingPct === 'number');
        assert.ok(typeof result.session5h.used === 'number');
        assert.ok(typeof result.session5h.limit === 'number');
        assert.ok(typeof result.session5h.resetsIn === 'string');
      }
    });

    test('handles unconfigured pool', () => {
      const result = summarizePool(mockBudget, 'unknown', 'nonexistent', 'Unknown Pool');
      assert.equal(result.configured, false);
      assert.equal(result.ok, true);
    });

    test('includes syncAudit when available', () => {
      // Sync the pool to create audit data
      mockBudget.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 50,
        sessionRemainingPercent: 50
      });

      const result = summarizePool(mockBudget, 'agy', 'gemini', 'Test Pool');
      assert.ok(result.syncAudit);
      assert.ok(typeof result.syncAudit.syncAgeSeconds === 'number');
      assert.ok(typeof result.syncAudit.staleCalibration === 'boolean');
    });
  });

  describe('buildQuotaReport', () => {
    let mockBudget;
    let mockDb;

    before(async () => {
      mockDb = createDatabase(':memory:');
      mockBudget = createModelBudget({
        env: {
          AGY_AI_MAX_REQUESTS_PER_WEEK: '100',
          AGY_AI_MAX_REQUESTS_PER_5H: '20',
          AGY_AI_SESSION_HOURS: '5',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '80',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '15',
          AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_WEEK: '60',
          AGY_AI_CLAUDE_GPT_MAX_REQUESTS_PER_5H: '10'
        },
        repository: mockDb,
        now: () => Date.now()
      });
    });

    after(() => {
      mockDb.close();
    });

    test('returns complete report structure', () => {
      const report = buildQuotaReport(mockBudget);

      assert.ok(report);
      assert.ok(Array.isArray(report.agyPools));
      assert.equal(report.agyPools.length, 2);
      assert.ok(Array.isArray(report.geminiApiModels));
      assert.ok(Array.isArray(report.otherBackends));
      assert.ok(report.strategy);
      assert.ok(typeof report.strategy.suggestedSwarmCommand === 'string');
      assert.ok(Array.isArray(report.strategy.conservePools));
      assert.ok(report.driftAudit);
    });

    test('agyPools contain gemini and claude-gpt entries', () => {
      const report = buildQuotaReport(mockBudget);
      const targets = report.agyPools.map(p => p.target);
      assert.ok(targets.includes('agy@gemini-4-neon-medium') || targets.some(t => t.includes('gemini')));
      assert.ok(targets.some(t => t.includes('claude')));
    });

    test('strategy includes workerPrimary and reviewerPrimary', () => {
      const report = buildQuotaReport(mockBudget);
      assert.ok(typeof report.strategy.workerPrimary === 'string' || report.strategy.workerPrimary === null);
      assert.ok(typeof report.strategy.reviewerPrimary === 'string' || report.strategy.reviewerPrimary === null);
    });

    test('driftAudit has expected structure', () => {
      const report = buildQuotaReport(mockBudget);
      const audit = report.driftAudit;
      assert.ok(typeof audit.needsSync === 'boolean');
      assert.ok(Array.isArray(audit.warnings));
      assert.ok(Array.isArray(audit.expiredResets));
      assert.ok(Array.isArray(audit.stalePools));
      assert.ok(Array.isArray(audit.details));
    });
  });

  describe('syncPoolState integration', () => {
    let mockBudget;
    let mockDb;

    before(async () => {
      mockDb = createDatabase(':memory:');
      mockBudget = createModelBudget({
        env: {
          AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '100',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '20',
          AGY_AI_SESSION_HOURS: '5',
          GEMINI_API_PAID_MAX_TOKENS: '100000',
          GEMINI_API_PAID_MAX_USD: '100'
        },
        repository: mockDb,
        now: () => Date.now()
      });
    });

    after(() => {
      mockDb.close();
    });

    test('syncPoolState calibrates weekly and session buckets', () => {
      const before = mockBudget.snapshot('agy', 'gemini');
      const weeklyBefore = before.limiters.find(l => l.window === 'week');
      const sessionBefore = before.limiters.find(l => l.window === 'session');

      mockBudget.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 75,
        sessionRemainingPercent: 50
      });

      const after = mockBudget.snapshot('agy', 'gemini');
      const weeklyAfter = after.limiters.find(l => l.window === 'week');
      const sessionAfter = after.limiters.find(l => l.window === 'session');

      // Weekly: 75% remaining = 25 used out of 100
      assert.equal(weeklyAfter.used, 25);
      // Session: 50% remaining = 10 used out of 20
      assert.equal(sessionAfter.used, 10);
    });

    test('syncPoolState sets synced-at and synced-week-reset markers', () => {
      mockBudget.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 50,
        weeklyResetSeconds: 3600 // 1 hour
      });

      const after = mockBudget.snapshot('agy', 'gemini');
      assert.ok(after.syncAudit);
      assert.ok(typeof after.syncAudit.lastSyncedAt === 'number');
      assert.ok(typeof after.syncAudit.syncedResetAt === 'number');
      assert.equal(after.syncAudit.syncedWeekResetExpired, false);
    });

    test('syncPoolState with resetPool clears pool limiters', () => {
      mockBudget.syncPoolState('gemini-api-paid', {
        scope: 'gemini-4-argon',
        resetPool: true,
        poolUsdSpent: 5.50,
        poolTokensUsed: 10000
      });

      const after = mockBudget.snapshot('gemini-api-paid', 'gemini-4-argon');
      const usdPool = after.limiters.find(l => l.unit === 'usd_micros' && l.reset === 'pool');
      const tokenPool = after.limiters.find(l => l.unit === 'tokens' && l.reset === 'pool');

      if (usdPool) {
        assert.equal(usdPool.usedUsd, 5.50);
      }
      if (tokenPool) {
        assert.equal(tokenPool.used, 10000);
      }
    });
  });

  describe('collectSyncAuditWarnings integration', () => {
    let mockBudget;
    let mockDb;

    before(async () => {
      mockDb = createDatabase(':memory:');
      mockBudget = createModelBudget({
        env: {
          AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '100',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '20',
          AGY_AI_SESSION_HOURS: '5'
        },
        repository: mockDb,
        now: () => Date.now()
      });
    });

    after(() => {
      mockDb.close();
    });

    test('reports no warnings for freshly calibrated pools', () => {
      mockBudget.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 50,
        sessionRemainingPercent: 50
      });

      const targets = [{
        id: 'agy',
        scope: 'gemini',
        target: 'agy@gemini',
        label: 'AGY Gemini'
      }];

      const audit = collectSyncAuditWarnings(mockBudget, targets);
      assert.equal(audit.needsSync, false);
      assert.equal(audit.warnings.length, 0);
    });

    test('reports stale calibration after 24h', () => {
      // Use a fixed time that's 25 hours in the past
      const oldTime = Date.now() - (25 * 3600 * 1000);
      const budgetWithOldTime = createModelBudget({
        env: {
          AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '100',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '20',
          AGY_AI_SESSION_HOURS: '5'
        },
        repository: mockDb,
        now: () => oldTime
      });

      budgetWithOldTime.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 50,
        sessionRemainingPercent: 50
      });

      // Now check with current time
      const targets = [{
        id: 'agy',
        scope: 'gemini',
        target: 'agy@gemini',
        label: 'AGY Gemini'
      }];

      const audit = collectSyncAuditWarnings(mockBudget, targets);
      assert.equal(audit.needsSync, true);
      assert.ok(audit.warnings.length > 0);
    });
  });

  describe('edge cases and error handling', () => {
    test('parseDurationSeconds handles decimal values', () => {
      assert.equal(parseDurationSeconds('1.5h'), 5400);
      assert.equal(parseDurationSeconds('0.5m'), 30);
    });

    test('formatDuration handles exact boundaries', () => {
      assert.equal(formatDuration(3599), '59m');
      assert.equal(formatDuration(3600), '1h 0m');
      assert.equal(formatDuration(3601), '1h 0m');
    });

    test('summarizePool handles blocked pools', () => {
      const mockDb = createDatabase(':memory:');
      const mockBudget = createModelBudget({
        env: {
          AGY_AI_GEMINI_MAX_REQUESTS_PER_WEEK: '10',
          AGY_AI_GEMINI_MAX_REQUESTS_PER_5H: '2',
          AGY_AI_SESSION_HOURS: '5'
        },
        repository: mockDb,
        now: () => Date.now()
      });

      // Exhaust the quota
      mockBudget.syncPoolState('agy', {
        scope: 'gemini',
        weeklyRemainingPercent: 0,
        sessionRemainingPercent: 0
      });

      const result = summarizePool(mockBudget, 'agy', 'gemini', 'Blocked Pool');
      assert.equal(result.ok, false);
      assert.ok(result.roleAdvice.includes('Blocked'));
      assert.ok(typeof result.retryAfter === 'number' || typeof result.retryAfter === 'string');

      mockDb.close();
    });
  });
});
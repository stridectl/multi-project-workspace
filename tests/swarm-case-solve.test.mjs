import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  evaluateOpenCase,
  isUnrecoverableOption,
  solveCaseWithSandbox,
  solveOpenCases
} from '../scripts/swarm-case-solve.mjs';
import { readCase, readCases, writeCase } from '../apps/api/src/toolchain/dispatch/case-registry.js';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/swarm-case-solve.mjs', import.meta.url));

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeCaseFile(dir, fileName, record) {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, fileName);
  writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`);
  return filePath;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function openCase(overrides = {}) {
  return {
    id: 'case-1',
    state: 'open_case',
    title: 'Test case',
    options: [
      { id: 'safe-a', label: 'Run the test suite', command: 'npm test' },
      { id: 'safe-b', label: 'Update the documentation', command: 'npm run docs' }
    ],
    findings: {
      'safe-a': { ok: true, score: 40 },
      'safe-b': { ok: true, score: 80 }
    },
    ...overrides
  };
}

describe('isUnrecoverableOption', () => {
  test('flags destructive billing/force-push/reset/drop/gcloud/rm-rf text in id, label or notes', () => {
    const flagged = [
      { id: 'billing-refund', label: 'Issue a credit', notes: 'billing adjustment' },
      { id: 'force-push', label: 'Force push the main branch' },
      { id: 'hard-reset', label: 'Reset --hard to origin/main' },
      { id: 'drop-table', label: 'Drop table users' },
      { id: 'gcloud-delete', label: 'gcloud delete project demo' },
      { id: 'scrub', label: 'Scrub build output', notes: 'rm -rf dist' }
    ];

    for (const option of flagged) {
      assert.equal(isUnrecoverableOption(option), true, `expected unrecoverable: ${JSON.stringify(option)}`);
    }
  });

  test('does not flag benign options without destructive text', () => {
    assert.equal(isUnrecoverableOption({ id: 'opt-1', label: 'Run the test suite', notes: 'npm test' }), false);
    assert.equal(isUnrecoverableOption({ id: 'opt-2', label: 'Review the budget' }), false);
    assert.equal(isUnrecoverableOption({}), false);
  });
});

describe('evaluateOpenCase', () => {
  test('skips cases with no options', () => {
    assert.deepEqual(evaluateOpenCase({}), { action: 'skip', reason: 'no_options' });
    assert.deepEqual(evaluateOpenCase({ options: [] }), { action: 'skip', reason: 'no_options' });
    assert.deepEqual(evaluateOpenCase({ options: null }), { action: 'skip', reason: 'no_options' });
  });

  test('excludes an unrecoverable top-scored option and selects the best safe option', () => {
    const decision = evaluateOpenCase(openCase({
      options: [
        { id: 'safe-a', label: 'Run the test suite' },
        { id: 'force-push', label: 'Force push origin main', command: 'git push --force' }
      ],
      findings: {
        'safe-a': { ok: true, score: 10 },
        'force-push': { ok: true, score: 99 }
      }
    }));

    assert.equal(decision.action, 'resolve');
    assert.equal(decision.selectedOption, 'safe-a');
    assert.equal(decision.score, 10);
    assert.equal(decision.reason, 'auto_resolved_highest_safe_option');
  });

  test('pauses when every option is unrecoverable', () => {
    const decision = evaluateOpenCase(openCase({
      options: [{ id: 'billing', label: 'Pay the outstanding billing invoice' }],
      findings: { billing: { ok: true, score: 99 } }
    }));

    assert.deepEqual(decision, { action: 'pause_operator', reason: 'all_options_unrecoverable' });
  });

  test('defaults missing or non-numeric scores to 50 and keeps the first safe option on a tie', () => {
    const tied = evaluateOpenCase(openCase({ findings: {} }));
    assert.equal(tied.action, 'resolve');
    assert.equal(tied.selectedOption, 'safe-a');
    assert.equal(tied.score, 50);

    const invalidScore = evaluateOpenCase(openCase({
      options: [
        { id: 'bad-score', label: 'Has a string score' },
        { id: 'good-score', label: 'Has a numeric score' }
      ],
      findings: { 'bad-score': { score: '90' }, 'good-score': { score: 70 } }
    }));
    assert.equal(invalidScore.selectedOption, 'good-score');
    assert.equal(invalidScore.score, 70);
  });
});

describe('solveOpenCases (legacy json)', () => {
  test('dry-run resolves in memory only and counts open cases without touching files', async (t) => {
    const caseDir = tmpDir(t, 'case-solve-dry-');
    const aPath = writeCaseFile(caseDir, 'a.json', openCase({
      id: 'a',
      findings: { 'safe-a': { ok: true, score: 10 }, 'safe-b': { ok: true, score: 80 } }
    }));
    writeCaseFile(caseDir, 'b.json', openCase({
      id: 'b',
      options: [{ id: 'pay', label: 'Pay the outstanding billing invoice' }],
      findings: { pay: { ok: true, score: 90 } }
    }));
    writeCaseFile(caseDir, 'c.json', openCase({ id: 'c', state: 'resolved' }));
    writeCaseFile(caseDir, 'd.json', openCase({ id: 'd', options: [] }));
    writeCaseFile(caseDir, 'seed.json', openCase({ id: 'seed', findings: { 'safe-b': { ok: true, score: 100 } } }));
    writeFileSync(join(caseDir, 'notes.txt'), 'ignore me\n');
    writeFileSync(join(caseDir, 'broken.json'), '{ not json');

    const before = readdirSync(caseDir).sort().map((name) => [name, readFileSync(join(caseDir, name), 'utf8')]);
    const result = await solveOpenCases(caseDir);

    assert.equal(result.ok, true);
    assert.equal(result.apply, false);
    assert.equal(result.scanned, 3); // a, b, and the no-options case below
    assert.deepEqual(result.resolved, [{ id: 'a', selectedOption: 'safe-b', score: 80 }]);
    assert.deepEqual(result.paused, [{ id: 'b', reason: 'all_options_unrecoverable' }]);

    const after = readdirSync(caseDir).sort().map((name) => [name, readFileSync(join(caseDir, name), 'utf8')]);
    assert.deepEqual(after, before, 'dry-run must not modify case files');
    assert.equal(readJson(aPath).state, 'open_case');
  });

  test('apply persists the resolution, appends history, keeps a recovery backup, and leaves paused cases untouched', async (t) => {
    const caseDir = tmpDir(t, 'case-solve-apply-');
    const aPath = writeCaseFile(caseDir, 'a.json', openCase({
      id: 'a',
      history: [{ event: 'manual_triage' }]
    }));
    const bPath = writeCaseFile(caseDir, 'b.json', openCase({
      id: 'b',
      options: [{ id: 'gcloud', label: 'gcloud delete project demo' }],
      findings: { gcloud: { ok: true, score: 95 } }
    }));
    const bBefore = readFileSync(bPath, 'utf8');

    const result = await solveOpenCases(caseDir, { apply: true });

    assert.equal(result.resolvedCount, 1);
    assert.equal(result.pausedCount, 1);
    assert.deepEqual(result.resolved, [{ id: 'a', selectedOption: 'safe-b', score: 80 }]);

    const a = readJson(aPath);
    assert.equal(a.state, 'resolved');
    assert.equal(a.selectedOption, 'safe-b');
    assert.equal(a.history.length, 2);
    assert.equal(a.history[0].event, 'manual_triage');
    assert.equal(a.history[1].event, 'auto_resolved_by_swarm');
    assert.equal(a.history[1].selectedOption, 'safe-b');
    assert.equal(a.history[1].score, 80);
    assert.ok(Number.isFinite(Date.parse(a.history[1].at)));

    const backups = readdirSync(join(caseDir, '.backups')).filter((name) => name.endsWith('.bak'));
    assert.equal(backups.length, 1);
    assert.match(readFileSync(join(caseDir, '.backups', backups[0]), 'utf8'), /"state": "open_case"/);

    assert.equal(readFileSync(bPath, 'utf8'), bBefore, 'paused case must not be rewritten');
  });

  test('--case scopes the run to one case and a missing id is a no-op', async (t) => {
    const caseDir = tmpDir(t, 'case-solve-scope-');
    const aPath = writeCaseFile(caseDir, 'a.json', openCase({ id: 'a' }));
    const bPath = writeCaseFile(caseDir, 'b.json', openCase({ id: 'b' }));
    const bBefore = readFileSync(bPath, 'utf8');

    const scoped = await solveOpenCases(caseDir, { caseId: 'a' });
    assert.equal(scoped.scanned, 1);
    assert.deepEqual(scoped.resolved.map((r) => r.id), ['a']);
    assert.equal(readJson(bPath).state, 'open_case');

    const miss = await solveOpenCases(caseDir, { caseId: 'does-not-exist' });
    assert.deepEqual(
      { scanned: miss.scanned, resolved: miss.resolvedCount, paused: miss.pausedCount },
      { scanned: 0, resolved: 0, paused: 0 }
    );
    assert.equal(readFileSync(bPath, 'utf8'), bBefore, 'ignored filter must not blanket-resolve other cases');
    assert.equal(readJson(aPath).state, 'open_case', 'missing case id must not resolve anything');
  });

  test('uses the canonical sqlite registry when no legacy json cases coexist', async (t) => {
    const caseDir = tmpDir(t, 'case-solve-registry-');
    writeCase(caseDir, openCase({ id: 'reg-1', findings: { 'safe-a': { ok: true, score: 20 }, 'safe-b': { ok: true, score: 85 } } }));
    assert.equal(readCases(caseDir).length, 1);

    const result = await solveOpenCases(caseDir, { apply: true });

    assert.equal(result.scanned, 1);
    assert.deepEqual(result.resolved, [{ id: 'reg-1', selectedOption: 'safe-b', score: 85 }]);
    const stored = readCase(caseDir, 'reg-1');
    assert.equal(stored.state, 'resolved');
    assert.equal(stored.selectedOption, 'safe-b');
    assert.equal(stored.findings['safe-b'].score, 85);
    assert.ok(stored.registry.revision >= 2);
    assert.deepEqual(readdirSync(caseDir).filter((name) => name.endsWith('.json')), []);
  });
});

describe('solveCaseWithSandbox', () => {
  test('selects the clear winner, records findings, and removes each temp sandbox', async (t) => {
    const caseDir = tmpDir(t, 'case-sandbox-win-');
    const reportsDir = join(caseDir, 'reports');
    const lessonsDir = join(caseDir, 'lessons');
    mkdirSync(reportsDir);
    mkdirSync(lessonsDir);

    const seen = [];
    const verdict = await solveCaseWithSandbox(openCase({
      id: 'sand-1',
      findings: {}
    }), {
      reportsDir,
      lessonsDir,
      runOption: async ({ option, sandboxDir }) => {
        seen.push({ id: option.id, sandboxDir, existed: existsSync(sandboxDir) });
        writeFileSync(join(sandboxDir, 'marker.txt'), 'ok');
        return { ok: true, score: option.id === 'safe-b' ? 90 : 30, notes: 'custom' };
      }
    });

    assert.equal(verdict.action, 'select_winner');
    assert.equal(verdict.selectedOption, 'safe-b');
    assert.deepEqual(seen.map((s) => s.id), ['safe-a', 'safe-b']);
    assert.ok(seen.every((s) => s.existed && s.sandboxDir.includes('case-sandbox-')));
    assert.ok(seen.every((s) => !existsSync(s.sandboxDir)), 'sandbox dirs must be cleaned up');

    const findings = verdict.caseRecord.findings;
    assert.equal(findings['safe-a'].score, 30);
    assert.equal(findings['safe-a'].ok, true);
    assert.equal(findings['safe-b'].score, 90);
    assert.equal(findings['safe-b'].notes, 'custom');
    assert.equal(findings['safe-b'].sandboxType, 'temp');
    assert.ok(findings['safe-b'].measuredAt);
  });

  test('pauses on no passing option, ambiguous tie, or an unrecoverable option before running', async (t) => {
    const caseDir = tmpDir(t, 'case-sandbox-pause-');
    const reportsDir = join(caseDir, 'reports');
    const lessonsDir = join(caseDir, 'lessons');
    mkdirSync(reportsDir);
    mkdirSync(lessonsDir);

    const failing = await solveCaseWithSandbox(openCase({ id: 'sand-fail', findings: {} }), {
      reportsDir,
      lessonsDir,
      runOption: async () => ({ ok: false, score: 0, notes: 'failed' })
    });
    assert.equal(failing.action, 'pause_operator');
    assert.equal(failing.reason, 'no_passing_option');
    assert.equal(failing.selectedOption, null);
    assert.ok(failing.results.every((r) => r.ok === false));

    const tied = await solveCaseWithSandbox(openCase({ id: 'sand-tie', findings: {} }), {
      reportsDir,
      lessonsDir,
      runOption: async ({ option }) => ({ ok: true, score: 50, notes: option.id })
    });
    assert.equal(tied.action, 'pause_operator');
    assert.match(tied.reason, /^ambiguous_tie:/);
    assert.equal(tied.selectedOption, null);

    let calls = 0;
    const unsafe = await solveCaseWithSandbox(openCase({
      id: 'sand-unsafe',
      options: [
        { id: 'safe', label: 'Run the test suite', command: 'npm test' },
        { id: 'bad', label: 'Force push origin main', command: 'git push --force' }
      ],
      findings: {}
    }), {
      reportsDir,
      lessonsDir,
      runOption: async () => { calls += 1; return { ok: true, score: 100 }; }
    });
    assert.equal(unsafe.action, 'pause_operator');
    assert.match(unsafe.reason, /^unrecoverable_option_detected:bad:git_force_push$/);
    assert.equal(calls, 0, 'unrecoverable options must short-circuit before any sandbox run');
  });
});

describe('swarm case-solve CLI', () => {
  test('dry-run is read-only and --apply resolves with a released lease; unknown flags exit 2', (t) => {
    const root = tmpDir(t, 'case-solve-cli-');
    const caseDir = join(root, 'cases');
    writeCaseFile(caseDir, 'a.json', openCase({
      id: 'a',
      findings: { 'safe-a': { ok: true, score: 10 }, 'safe-b': { ok: true, score: 80 } }
    }));
    const before = readFileSync(join(caseDir, 'a.json'), 'utf8');

    const env = {
      ...process.env,
      SWARM_STATE_DIR: join(root, 'state'),
      SWARM_STATE_LAYOUT: 'legacy',
      SWARM_ACTOR_ID: 'test-operator'
    };

    const dry = spawnSync(process.execPath, [SCRIPT_PATH, '--case-dir', caseDir, '--json'], {
      encoding: 'utf8',
      env,
      cwd: root
    });
    assert.equal(dry.status, 0, dry.stderr);
    const dryResult = JSON.parse(dry.stdout);
    assert.equal(dryResult.scanned, 1);
    assert.equal(dryResult.resolvedCount, 1);
    assert.equal(readFileSync(join(caseDir, 'a.json'), 'utf8'), before, 'dry-run must not write');

    const bad = spawnSync(process.execPath, [SCRIPT_PATH, '--case-dir', caseDir, '--bogus-flag'], {
      encoding: 'utf8',
      env,
      cwd: root
    });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown flag/);

    const applied = spawnSync(process.execPath, [SCRIPT_PATH, '--case-dir', caseDir, '--apply', '--json'], {
      encoding: 'utf8',
      env,
      cwd: root
    });
    assert.equal(applied.status, 0, applied.stderr);
    const appliedResult = JSON.parse(applied.stdout);
    assert.equal(appliedResult.resolvedCount, 1);
    assert.equal(appliedResult.resolved[0].selectedOption, 'safe-b');

    const after = readJson(join(caseDir, 'a.json'));
    assert.equal(after.state, 'resolved');
    assert.equal(after.selectedOption, 'safe-b');
    assert.equal(after.history.length, 1);
    assert.equal(existsSync(join(root, 'state', 'orchestrator.lock.json')), false, 'lease must be released on exit');
  });
});
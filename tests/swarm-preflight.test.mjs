import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_GLOSSARY,
  redactSecrets,
  translatePhrases,
  scanCodebaseMatches,
  getDefaultLogDirs,
  scanPromptHistory,
  runPreflight
} from '../scripts/swarm-preflight.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-preflight.mjs', import.meta.url));

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(t, updates) {
  const saved = {};
  for (const key of Object.keys(updates)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  t.after(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function writeFileWithTime(filePath, content, mtime) {
  writeFileSync(filePath, content);
  if (mtime !== undefined) {
    const ms = new Date(mtime).getTime();
    utimesSync(filePath, ms, ms);
  }
}

function makeFile(root, relPath, content, mtime) {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileWithTime(full, content, mtime);
}

function makeRepo(root, name, files) {
  for (const f of files) makeFile(root, join(name, f.relPath), f.content, f.mtime);
}

function spawnCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

const HIGH_SCORE_SCRIPT = '#!/usr/bin/env node\nconst k = process.env.FOO;\nconsole.log("--json");\n';

describe('redactSecrets', () => {
  test('redacts OpenAI-style sk- keys', () => {
    assert.equal(redactSecrets('key sk-abcdefghijklmnop done'), 'key [REDACTED] done');
  });

  test('redacts GitHub tokens (ghp/gho/ghs/ghu/ghr)', () => {
    for (const prefix of ['ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_']) {
      assert.equal(redactSecrets(`tok ${prefix}abcdefghijklmnop end`), 'tok [REDACTED] end');
    }
  });

  test('redacts Google API keys (AIza...)', () => {
    assert.equal(redactSecrets('key AIzaSYAbcdefghijklmnopqrstuvwxyz end'), 'key [REDACTED] end');
  });

  test('redacts Bearer tokens case-insensitively', () => {
    assert.equal(redactSecrets('auth Bearer abcdefghijklmnop'), 'auth [REDACTED]');
    assert.equal(redactSecrets('auth BEARER Abcdefghijklmnop'), 'auth [REDACTED]');
  });

  test('redacts key=value secrets keeping the prefix', () => {
    assert.equal(redactSecrets('api_key="abcdefgh"'), 'api_key="[REDACTED]"');
    assert.equal(redactSecrets('token: abcdefghijkl'), 'token: [REDACTED]');
    assert.equal(redactSecrets('password=abcdefgh'), 'password=[REDACTED]');
    assert.equal(redactSecrets('secret = abcdefghij'), 'secret = [REDACTED]');
    assert.equal(redactSecrets('API_KEY = abcdefgh'), 'API_KEY = [REDACTED]');
  });

  test('redacts multiple secrets in one string', () => {
    assert.equal(
      redactSecrets('sk-abcdefghijklmnop and ghp_abcdefghijklmnop'),
      '[REDACTED] and [REDACTED]'
    );
  });

  test('leaves short or non-secret tokens untouched', () => {
    assert.equal(redactSecrets('sk-short'), 'sk-short');
    assert.equal(redactSecrets('AIzaShort'), 'AIzaShort');
    assert.equal(redactSecrets('Bearer abc'), 'Bearer abc');
    assert.equal(redactSecrets('key=abc'), 'key=abc');
    assert.equal(redactSecrets('nothing secret here'), 'nothing secret here');
  });
});

describe('translatePhrases', () => {
  const TRIGGERS = [
    ['mechanical-verification', 'prove it works'],
    ['operator-auth-gate', 'destructive'],
    ['no-cron-baton', 'baton pass'],
    ['no-auto-daemon', 'opencode serve'],
    ['extend-canonical', 'split-brain'],
    ['graceful-stop-drain', 'graceful stop'],
    ['portable-relocate', 'relocate']
  ];

  for (const [id, phrase] of TRIGGERS) {
    test(`translates ${id}`, () => {
      const hits = translatePhrases(phrase);
      assert.ok(hits.some((h) => h.id === id), `expected ${id} in ${hits.map((h) => h.id).join(', ')}`);
    });
  }

  test('is case-insensitive', () => {
    const hits = translatePhrases('OPENCODE Serve');
    assert.ok(hits.some((h) => h.id === 'no-auto-daemon'));
  });

  test('returns no hits for unrelated queries', () => {
    assert.deepEqual(translatePhrases('completely unrelated query about nothing'), []);
  });

  test('returns multiple hits when several phrases match', () => {
    const hits = translatePhrases('opencode serve destructive baton pass');
    const ids = hits.map((h) => h.id);
    assert.ok(ids.includes('no-auto-daemon'));
    assert.ok(ids.includes('operator-auth-gate'));
    assert.ok(ids.includes('no-cron-baton'));
  });

  test('returns only safe summary fields (no raw patterns)', () => {
    const hits = translatePhrases('destructive opencode serve');
    assert.ok(hits.length >= 2);
    for (const h of hits) {
      assert.deepEqual(Object.keys(h).sort(), ['canonicalTerm', 'guidance', 'id', 'target']);
      assert.ok(h.id && h.canonicalTerm && h.target && h.guidance);
    }
  });

  test('mechanical-verification hit has the expected canonical translation', () => {
    const hit = translatePhrases('prove it works').find((h) => h.id === 'mechanical-verification');
    assert.ok(hit);
    assert.equal(hit.canonicalTerm, 'unit-test + live-probe verification');
    assert.equal(hit.target, 'apps/api/test/*.test.js + live CLI dry-run/probe');
    assert.equal(
      hit.guidance,
      'Verify with deterministic unit tests AND a live read-only/dry-run CLI probe before closing.'
    );
  });
});

describe('CANONICAL_GLOSSARY', () => {
  test('has seven entries with unique ids and complete fields', () => {
    assert.equal(CANONICAL_GLOSSARY.length, 7);
    const ids = CANONICAL_GLOSSARY.map((e) => e.id);
    assert.deepEqual([...new Set(ids)].sort(), ids.sort());
    const expected = [
      'mechanical-verification',
      'operator-auth-gate',
      'no-cron-baton',
      'no-auto-daemon',
      'extend-canonical',
      'graceful-stop-drain',
      'portable-relocate'
    ];
    assert.deepEqual(ids.sort(), expected.sort());
    for (const entry of CANONICAL_GLOSSARY) {
      assert.ok(Array.isArray(entry.patterns) && entry.patterns.length > 0);
      assert.ok(typeof entry.canonicalTerm === 'string' && entry.canonicalTerm.length > 0);
      assert.ok(typeof entry.target === 'string' && entry.target.length > 0);
      assert.ok(typeof entry.guidance === 'string' && entry.guidance.length > 0);
    }
  });
});

describe('scanCodebaseMatches', () => {
  test('scores and sorts repo/script matches, flagging cross-repo duplicates', (t) => {
    const root = tmpDir(t, 'preflight-scan-');
    makeRepo(root, 'repoA', [{ relPath: 'scripts/unit-test-probe.mjs', content: HIGH_SCORE_SCRIPT }]);
    makeRepo(root, 'repoB', [{ relPath: 'scripts/unit-test-probe.mjs', content: 'export function probe() {}' }]);

    const res = scanCodebaseMatches('unit test probe', root);
    assert.equal(res.scanError, null);
    assert.equal(res.matches.length, 2);
    assert.equal(res.matches[0].path, 'repoA/scripts/unit-test-probe.mjs');
    assert.equal(res.matches[0].stem, 'unit-test-probe');
    assert.equal(res.matches[0].kind, 'script');
    assert.deepEqual(res.matches[0].matchedTokens, ['unit', 'test', 'probe']);
    assert.equal(res.matches[0].score, 3);
    assert.equal(res.matches[1].path, 'repoB/scripts/unit-test-probe.mjs');
    assert.equal(res.matches[1].kind, 'duplicate-stem');
    assert.equal(res.matches[1].score, 3);
  });

  test('short-circuits when tokenize yields nothing (no scan spawned)', (t) => {
    const root = tmpDir(t, 'preflight-notokens-');
    const res = scanCodebaseMatches('the and for', join(root, 'does-not-exist'));
    assert.deepEqual(res, { matches: [], scanError: null });
  });

  test('treats a file rootDir as an empty scan', (t) => {
    const root = tmpDir(t, 'preflight-fileroot-');
    const file = join(root, 'not-a-directory');
    writeFileSync(file, 'some content');
    const res = scanCodebaseMatches('unit test probe', file);
    assert.deepEqual(res, { matches: [], scanError: null });
  });

  test('treats a missing rootDir as an empty scan', (t) => {
    const root = tmpDir(t, 'preflight-missing-');
    const res = scanCodebaseMatches('unit test probe', join(root, 'nope'));
    assert.deepEqual(res, { matches: [], scanError: null });
  });

  test('matches tokens contributed by translated terms', (t) => {
    const root = tmpDir(t, 'preflight-terms-');
    makeRepo(root, 'apps', [{ relPath: 'scripts/live-probe.mjs', content: HIGH_SCORE_SCRIPT }]);

    const query = 'prove it works';
    const res = scanCodebaseMatches(query, root, translatePhrases(query));
    assert.equal(res.scanError, null);
    assert.equal(res.matches.length, 1);
    assert.equal(res.matches[0].path, 'apps/scripts/live-probe.mjs');
    assert.ok(res.matches[0].matchedTokens.includes('apps'));
    assert.ok(res.matches[0].matchedTokens.includes('live'));
    assert.ok(res.matches[0].matchedTokens.includes('probe'));
    assert.equal(res.matches[0].score, 4);
  });

  test('caps matches at ten', (t) => {
    const root = tmpDir(t, 'preflight-cap-');
    for (let i = 0; i < 12; i += 1) {
      const repo = `rep${String(i).padStart(2, '0')}`;
      makeRepo(root, repo, [{ relPath: 'scripts/alpha-script.mjs', content: 'export function alpha() {}' }]);
    }

    const res = scanCodebaseMatches('script', root);
    assert.equal(res.scanError, null);
    assert.equal(res.matches.length, 10);
    for (const m of res.matches) {
      assert.ok(m.matchedTokens.includes('script'));
      assert.equal(m.score, 1);
    }
  });
});

describe('getDefaultLogDirs', () => {
  test('honors SWARM_PREFLIGHT_LOG_DIRS env override', (t) => {
    withEnv(t, { SWARM_PREFLIGHT_LOG_DIRS: '  /one:/two  :   :/three ' });
    assert.deepEqual(getDefaultLogDirs(), ['/one', '/two', '/three']);
  });

  test('empty env override yields an empty list', (t) => {
    withEnv(t, { SWARM_PREFLIGHT_LOG_DIRS: '' });
    assert.deepEqual(getDefaultLogDirs(), []);
  });

  test('default dirs are derived from homedir and the state root', (t) => {
    const state = tmpDir(t, 'preflight-state-');
    withEnv(t, { SWARM_STATE_DIR: state, SWARM_PREFLIGHT_LOG_DIRS: undefined });
    const dirs = getDefaultLogDirs();
    assert.deepEqual(dirs, [
      join(homedir(), '.vibe'),
      join(homedir(), '.codex'),
      join(homedir(), '.local', 'share', 'opencode'),
      join(state, 'sessions'),
      join(homedir(), '.gemini', 'antigravity-cli', 'brain')
    ]);
  });
});

describe('scanPromptHistory', () => {
  test('empty query returns empty without scanning', (t) => {
    const dir = tmpDir(t, 'preflight-hist-');
    makeFile(dir, 'a.jsonl', 'unit test probe');
    assert.deepEqual(scanPromptHistory('', [dir]), { scannedDirs: [], scannedFiles: 0, matches: [] });
    assert.deepEqual(scanPromptHistory('   ', [dir]), { scannedDirs: [], scannedFiles: 0, matches: [] });
  });

  test('skips missing dirs, filters extensions, skips empty files, and scans nested dirs', (t) => {
    const root = tmpDir(t, 'preflight-hist-');
    const existing = join(root, 'existing');
    makeFile(existing, 'a.jsonl', 'unit test probe', '2026-01-01T00:00:00Z');
    makeFile(existing, 'b.md', 'unit test probe', '2026-01-02T00:00:00Z');
    makeFile(existing, 'c.csv', 'unit test probe');
    makeFile(existing, 'd.log', '');
    makeFile(existing, 'sub/deep/e.txt', 'unit test probe');
    makeFile(existing, 'sub/deep/deeper/f.txt', 'unit test probe');

    const res = scanPromptHistory('unit test probe', [join(root, 'missing'), existing]);
    assert.deepEqual(res.scannedDirs, [existing]);
    assert.equal(res.scannedFiles, 4);
    assert.equal(res.matches.length, 4);
    assert.deepEqual(res.matches.map((m) => m.sourceDir), [existing, existing, existing, existing]);
    assert.deepEqual(res.matches.map((m) => m.matchedTokens), [
      ['unit', 'test', 'probe'],
      ['unit', 'test', 'probe'],
      ['unit', 'test', 'probe'],
      ['unit', 'test', 'probe']
    ]);
    for (const m of res.matches) {
      assert.equal(m.score, 3);
      assert.ok(m.snippet.includes('unit test probe'));
    }
    assert.equal(res.matches[0].file, join(existing, 'a.jsonl'));
  });

  test('only scans the most recent 15 files per dir ordered by mtime', (t) => {
    const dir = tmpDir(t, 'preflight-hist-cap-');
    const base = new Date('2026-01-01T00:00:00Z').getTime();
    for (let i = 0; i < 20; i += 1) {
      makeFile(dir, `f${String(i).padStart(2, '0')}.log`, 'unit test item', new Date(base + i * 60000));
    }

    const res = scanPromptHistory('unit', [dir]);
    assert.equal(res.scannedFiles, 15);
    assert.equal(res.matches.length, 10);
    for (const m of res.matches) {
      assert.deepEqual(m.matchedTokens, ['unit']);
      assert.equal(m.score, 1);
    }
  });

  test('scans only the tail of files larger than MAX_BYTES_PER_FILE', (t) => {
    const dir = tmpDir(t, 'preflight-hist-big-');
    const pad = 'x'.repeat(70 * 1024);
    makeFile(dir, 'big-tail.jsonl', `${pad}unit test probe at tail\n`);
    makeFile(dir, 'big-head.jsonl', `unit test probe at head\n${pad}`);

    const tailRes = scanPromptHistory('unit test probe', [dir]);
    assert.equal(tailRes.scannedFiles, 2);
    assert.equal(tailRes.matches.length, 1);
    assert.equal(tailRes.matches[0].file, join(dir, 'big-tail.jsonl'));
    assert.ok(tailRes.matches[0].snippet.includes('unit test probe at tail'));

    const headRes = scanPromptHistory('unit test probe', [join(dir, 'big-head.jsonl')]);
    assert.equal(headRes.matches.length, 0);
  });

  test('redacts secrets in snippets', (t) => {
    const dir = tmpDir(t, 'preflight-hist-secret-');
    makeFile(dir, 'a.jsonl', 'unit test probe sk-abcdefghijklmnopqrstuv end');
    const res = scanPromptHistory('unit test probe', [dir]);
    assert.equal(res.matches.length, 1);
    assert.ok(res.matches[0].snippet.includes('[REDACTED]'));
    assert.ok(!res.matches[0].snippet.includes('sk-abcdef'));
  });

  test('sorts matches by score desc then path asc', (t) => {
    const dir = tmpDir(t, 'preflight-hist-sort-');
    makeFile(dir, 'a.txt', 'unit');
    makeFile(dir, 'b.txt', 'unit test probe');
    makeFile(dir, 'c.txt', 'unit');

    const res = scanPromptHistory('unit test probe', [dir]);
    assert.equal(res.matches.length, 3);
    assert.equal(res.matches[0].score, 3);
    assert.ok(res.matches[0].file.endsWith('b.txt'));
    assert.equal(res.matches[1].score, 1);
    assert.ok(res.matches[1].file.endsWith('a.txt'));
    assert.equal(res.matches[2].score, 1);
    assert.ok(res.matches[2].file.endsWith('c.txt'));
  });

  test('caps overall matches at ten', (t) => {
    const dir = tmpDir(t, 'preflight-hist-matchcap-');
    for (let i = 0; i < 12; i += 1) {
      makeFile(dir, `m${String(i).padStart(2, '0')}.log`, 'unit test probe');
    }

    const res = scanPromptHistory('unit test probe', [dir]);
    assert.equal(res.scannedFiles, 12);
    assert.equal(res.matches.length, 10);
  });
});

describe('runPreflight', () => {
  test('returns the canonical v1 shape with new-artifact-ok when nothing matches', (t) => {
    const root = tmpDir(t, 'preflight-run-');
    const log = tmpDir(t, 'preflight-logs-');
    makeFile(log, 'session.jsonl', 'unrelated content here');

    const res = runPreflight('ziggity zaggity zoomba', { rootDir: root, logDirs: [log] });

    assert.equal(res.ok, true);
    assert.equal(res.schema, 'swarm.preflight/v1');
    assert.equal(res.query, 'ziggity zaggity zoomba');
    assert.equal(res.rootDir, resolve(root));
    assert.deepEqual(res.translatedTerms, []);
    assert.deepEqual(res.existingCodeMatches, []);
    assert.equal(res.codeScanError, null);
    assert.deepEqual(res.promptHistory, { scannedDirs: [log], scannedFiles: 1, matches: [] });
    assert.equal(res.recommendation, 'new-artifact-ok');
    assert.equal(res.llmTokensUsed, 0);
  });

  test('recommends extend-existing when a phrase translates', (t) => {
    const root = tmpDir(t, 'preflight-run-terms-');
    const res = runPreflight('prove it works', { rootDir: root, logDirs: [] });
    assert.equal(res.recommendation, 'extend-existing');
    assert.equal(res.translatedTerms.length, 1);
    assert.equal(res.translatedTerms[0].id, 'mechanical-verification');
    assert.deepEqual(res.promptHistory, { scannedDirs: [], scannedFiles: 0, matches: [] });
  });

  test('recommends extend-existing when the codebase has matches', (t) => {
    const root = tmpDir(t, 'preflight-run-code-');
    makeRepo(root, 'repoA', [{ relPath: 'scripts/unit-test-probe.mjs', content: HIGH_SCORE_SCRIPT }]);
    const res = runPreflight('unit test probe', { rootDir: root, logDirs: [] });
    assert.equal(res.recommendation, 'extend-existing');
    assert.equal(res.existingCodeMatches.length, 1);
    assert.equal(res.existingCodeMatches[0].path, 'repoA/scripts/unit-test-probe.mjs');
  });

  test('recommends extend-existing when prompt history has matches', (t) => {
    const root = tmpDir(t, 'preflight-run-hist-');
    const log = tmpDir(t, 'preflight-run-hist-log-');
    makeFile(log, 'session.jsonl', 'unit test probe session');
    const res = runPreflight('unit test probe', { rootDir: root, logDirs: [log] });
    assert.equal(res.recommendation, 'extend-existing');
    assert.deepEqual(res.promptHistory.scannedDirs, [log]);
    assert.equal(res.promptHistory.scannedFiles, 1);
    assert.equal(res.promptHistory.matches[0].sourceDir, log);
  });

  test('defaults rootDir from SWARM_WORKSPACE_ROOT', (t) => {
    const root = tmpDir(t, 'preflight-run-env-');
    makeRepo(root, 'repoA', [{ relPath: 'scripts/unit-test-probe.mjs', content: HIGH_SCORE_SCRIPT }]);
    makeRepo(root, 'repoB', [{ relPath: 'scripts/unit-test-probe.mjs', content: 'export function probe() {}' }]);
    withEnv(t, { SWARM_WORKSPACE_ROOT: root });
    const res = runPreflight('unit test probe');
    assert.equal(res.rootDir, resolve(root));
    assert.equal(res.recommendation, 'extend-existing');
    assert.ok(res.existingCodeMatches.length >= 1);
  });
});

describe('swarm-preflight.mjs CLI', () => {
  test('exits 2 with an error when no query is given', () => {
    const res = spawnCli([]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /query is required/);
  });

  test('--help exits 0 and prints usage', () => {
    const res = spawnCli(['-h']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Usage:/);
  });

  test('--json prints a v1 preflight report', (t) => {
    const root = tmpDir(t, 'preflight-cli-');
    makeRepo(root, 'repoA', [{ relPath: 'scripts/unit-test-probe.mjs', content: HIGH_SCORE_SCRIPT }]);
    makeRepo(root, 'repoB', [{ relPath: 'scripts/unit-test-probe.mjs', content: 'export function probe() {}' }]);
    const res = spawnCli(['--json', '--root', root, 'unit test probe']);
    assert.equal(res.status, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.schema, 'swarm.preflight/v1');
    assert.equal(report.query, 'unit test probe');
    assert.equal(report.rootDir, resolve(root));
    assert.equal(report.recommendation, 'extend-existing');
    assert.equal(report.llmTokensUsed, 0);
    assert.ok(report.existingCodeMatches.length >= 1);
    assert.equal(report.codeScanError, null);
  });

  test('human-readable output names the query, recommendation, and translations', (t) => {
    const root = tmpDir(t, 'preflight-cli-human-');
    const res = spawnCli(['--root', root, 'prove it works']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /swarm preflight: "prove it works" -> extend-existing/);
    assert.match(res.stdout, /unit-test \+ live-probe verification/);
  });
});

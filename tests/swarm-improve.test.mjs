import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * scripts/swarm-improve.mjs is a CLI-only module: it has no exports and only
 * runs when invoked as the main entrypoint (argv[1] ends with its filename).
 * These tests therefore drive it as a subprocess against a fully seeded,
 * throwaway SWARM_STATE_DIR (translation-usage.jsonl + relay-pipeline reports)
 * and assert on stdout JSON and on the lessons ledger it may append to.
 *
 * Behaviour under test (from the source):
 *  - dry-run by default; --apply appends `loop-improve` lessons (legacy layout
 *    via appendFileSync into lessons/, canonical via the dual resolver).
 *  - recent, evidence-backed relay failure classes produce adapterFixes +
 *    lessons; historical-only and evidence-less backfilled classes are
 *    reported as historicalFixes but never lessoned and never flip `healthy`.
 *  - --apply takes the shared orchestrator lease unless
 *    SWARM_ORCHESTRATOR_LEASE_PARENT is set; contention exits 3.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCRIPT = join(ROOT, 'scripts', 'swarm-improve.mjs');
const DAY_MS = 24 * 60 * 60 * 1000;
const STRIPPED_ENV = [
  'SWARM_STATE_DIR',
  'SWARM_STATE_ROOT',
  'SWARM_STATE_LAYOUT',
  'SWARM_ORCHESTRATOR_LEASE_PARENT',
  'SWARM_MIGRATION_MANIFEST_ROOT',
  'SWARM_MIGRATION_WITNESS_ROOT',
  'SWARM_MIGRATION_GENERATION'
];

function tmpRoot(t, prefix = 'swarm-improve-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function envFor(root, overrides = {}) {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV) delete env[key];
  env.SWARM_STATE_DIR = root;
  env.SWARM_STATE_LAYOUT = 'legacy';
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function runImprove(root, args = [], overrides = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: root,
    env: envFor(root, overrides),
    timeout: 30_000
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error };
}

function runOk(root, args = [], overrides = {}) {
  const res = runImprove(root, args, overrides);
  assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
  return { ...res, out: JSON.parse(res.stdout) };
}

function writeLines(path, lines) {
  mkdirSync(dirname(path), { recursive: true });
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n');
  writeFileSync(path, body ? `${body}\n` : '');
  return path;
}

function readJsonl(path) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Build `total` translation-usage rows for one adapter, the first `ok` passing. */
function usageRows(adapter, total, ok, kind = 'response') {
  return Array.from({ length: total }, (_, i) => ({ kind, adapter, ok: i < ok }));
}

function usagePathFor(root, layout = 'legacy') {
  return layout === 'canonical'
    ? join(root, 'ledger', 'translation-usage.jsonl')
    : join(root, 'translation-usage.jsonl');
}

function seedUsage(root, rows, layout = 'legacy') {
  return writeLines(usagePathFor(root, layout), rows);
}

function writeReport(root, name, doc, mtimeMs = Date.now()) {
  const dir = join(root, 'reports');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, typeof doc === 'string' ? doc : JSON.stringify(doc));
  const when = new Date(mtimeMs);
  utimesSync(path, when, when);
  return path;
}

function legacyLessonsPath(root) {
  return join(root, 'lessons', 'decision-lessons.jsonl');
}

function canonicalLessonsPath(root) {
  return join(root, 'active', 'lessons', 'decision-lessons.jsonl');
}

/** One failing adapter (cline 0/1) + one recent explicit relay failure. */
function seedFailing(root) {
  seedUsage(root, usageRows('cline', 1, 0));
  writeReport(root, 'relay-pipeline-recent.json', {
    attemptedModels: [{ status: 'failed', failureClass: 'rpm_throttled' }]
  });
}

function writeManualLock(root) {
  const now = Date.now();
  const payload = {
    schema: 'orchestrator-lock/v1',
    holder: 'test-holder',
    resource: 'orchestrator',
    runId: 'holder-run-1',
    pid: process.pid,
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
    expiresAtMs: now + 60 * 60 * 1000,
    generation: 1
  };
  const path = join(root, 'orchestrator.lock.json');
  mkdirSync(root, { recursive: true });
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(path, body);
  return { path, body, payload };
}

describe('swarm-improve module surface', () => {
  test('importing the module has no side effects and exports nothing', async () => {
    const mod = await import('../scripts/swarm-improve.mjs');
    assert.deepEqual(Object.keys(mod), []);
  });

  test('--help and -h print usage, exit 0, and emit no JSON result', (t) => {
    const root = tmpRoot(t);
    for (const flag of ['--help', '-h']) {
      const res = runImprove(root, [flag]);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Usage: node scripts\/swarm-improve\.mjs/);
      assert.match(res.stdout, /--apply/);
      assert.match(res.stdout, /--json/);
      assert.doesNotMatch(res.stdout, /"mode"/);
    }
  });

  test('--help takes precedence over --apply: no lessons are written', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const res = runImprove(root, ['--apply', '--help'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage:/);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
  });

  test('invocation via a relative script path still runs as main', (t) => {
    const root = tmpRoot(t);
    const res = spawnSync(process.execPath, ['scripts/swarm-improve.mjs'], {
      encoding: 'utf8',
      cwd: ROOT,
      env: envFor(root),
      timeout: 30_000
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.mode, 'dry-run');
  });
});

describe('swarm-improve dry-run evaluation', () => {
  test('empty state (no usage file, no reports dir) is healthy with the full output shape', (t) => {
    const root = tmpRoot(t);
    const before = Date.now();
    const { out } = runOk(root);
    const after = Date.now();
    assert.equal(out.ok, true);
    assert.equal(out.schema, 'progressive-loop/v1');
    assert.equal(out.mode, 'dry-run');
    assert.equal(out.healthy, true);
    assert.deepEqual(out.adapterFixes, []);
    assert.deepEqual(out.historicalFixes, []);
    assert.deepEqual(out.pruneCandidates, []);
    assert.deepEqual(out.lessons, []);
    assert.deepEqual(
      Object.keys(out).sort(),
      ['adapterFixes', 'evaluatedAt', 'healthy', 'historicalFixes', 'lessons', 'mode', 'ok', 'pruneCandidates', 'schema']
    );
    const evaluatedAt = Date.parse(out.evaluatedAt);
    assert.ok(Number.isFinite(evaluatedAt), `evaluatedAt not a timestamp: ${out.evaluatedAt}`);
    assert.ok(evaluatedAt >= before - 1000 && evaluatedAt <= after + 1000, 'evaluatedAt outside run window');
  });

  test('empty usage file and empty report document still evaluate healthy', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, []);
    writeReport(root, 'relay-pipeline-empty.json', {});
    const { out } = runOk(root);
    assert.equal(out.healthy, true);
    assert.deepEqual(out.lessons, []);
  });

  test('adapter fixes: sub-threshold ok-rates sorted worst-first, 0.8 boundary excluded, prune candidates need okRate 1 and volume >= 3', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, [
      ...usageRows('healthy-prune', 3, 3),
      ...usageRows('healthy-small', 2, 2),
      ...usageRows('borderline', 5, 4),
      ...usageRows('mid-a', 2, 1),
      ...usageRows('mid-b', 4, 2),
      ...usageRows('low', 2, 0)
    ]);
    const { out } = runOk(root);
    // mid-b and mid-a tie at 0.5; usage stats break the tie by total desc (4 > 2)
    // and the evaluator's stable sort preserves that order.
    assert.deepEqual(out.adapterFixes.map((f) => f.adapter), ['low', 'mid-b', 'mid-a']);
    assert.deepEqual(out.adapterFixes.map((f) => f.kind), ['response', 'response', 'response']);
    assert.deepEqual(out.adapterFixes.map((f) => f.total), [2, 4, 2]);
    assert.deepEqual(out.adapterFixes.map((f) => f.okRate), [0, 0.5, 0.5]);
    assert.ok(out.adapterFixes.every((f) => f.reason === 'ok_rate_below_0.8'));
    assert.deepEqual(out.pruneCandidates, ['response:healthy-prune']);
    assert.equal(out.healthy, false);
    assert.deepEqual(out.lessons.map((l) => l.id), [
      'improve:response:low',
      'improve:response:mid-b',
      'improve:response:mid-a'
    ]);
    assert.equal(
      out.lessons[0].text,
      'improve response/low: ok_rate_below_0.8 (observed 2, okRate 0.00)'
    );
  });

  test('healthy stays true when the only signals are prune candidates', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('hermes', 3, 3));
    const { out } = runOk(root);
    assert.equal(out.healthy, true);
    assert.deepEqual(out.adapterFixes, []);
    assert.deepEqual(out.lessons, []);
    assert.deepEqual(out.pruneCandidates, ['response:hermes']);
  });

  test('corrupt usage lines are skipped; field-less rows bucket as unknown/unknown', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, [
      { kind: 'response', adapter: 'cline', ok: false },
      'not json {',
      '',
      '   ',
      '"a bare json string"',
      {}
    ]);
    const { out } = runOk(root);
    const byAdapter = Object.fromEntries(out.adapterFixes.map((f) => [f.adapter, f]));
    assert.equal(byAdapter.cline.total, 1);
    assert.equal(byAdapter.cline.okRate, 0);
    // '"a bare json string"' and '{}' both miss kind/adapter/ok -> one unknown bucket, 2 failures.
    assert.equal(byAdapter.unknown.kind, 'unknown');
    assert.equal(byAdapter.unknown.total, 2);
  });

  test('--json flag still yields the same always-JSON dry-run output', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const { stdout, out } = runOk(root, ['--json']);
    assert.ok(stdout.trim().startsWith('{'));
    assert.equal(out.mode, 'dry-run');
    assert.equal(out.ok, true);
    assert.ok(out.lessons.length > 0);
  });

  test('unknown arguments are ignored (still a dry-run)', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const { out } = runOk(root, ['--bogus', 'extra-positional']);
    assert.equal(out.mode, 'dry-run');
    assert.equal(out.ok, true);
  });

  test('SWARM_STATE_ROOT is honoured when SWARM_STATE_DIR is unset', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const { out } = runOk(root, [], { SWARM_STATE_DIR: undefined, SWARM_STATE_ROOT: root });
    assert.ok(out.adapterFixes.some((f) => f.adapter === 'cline'));
  });

  test('SWARM_STATE_DIR takes precedence over SWARM_STATE_ROOT', (t) => {
    const dirRoot = tmpRoot(t, 'swarm-improve-dir-');
    const legacyRoot = tmpRoot(t, 'swarm-improve-root-');
    seedFailing(legacyRoot);
    const { out } = runOk(dirRoot, [], { SWARM_STATE_ROOT: legacyRoot });
    assert.equal(out.healthy, true);
    assert.deepEqual(out.adapterFixes, []);
  });

  test('layout value is trimmed and case-insensitive', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const { out } = runOk(root, [], { SWARM_STATE_LAYOUT: ' Legacy ' });
    assert.ok(out.adapterFixes.some((f) => f.adapter === 'cline'));
  });

  test('invalid layout fails closed before any output', (t) => {
    const root = tmpRoot(t);
    const res = runImprove(root, [], { SWARM_STATE_LAYOUT: 'bogus' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /state_layout_invalid:bogus/);
    assert.doesNotMatch(res.stdout, /"ok":true/);
  });

  test('blank SWARM_STATE_DIR fails closed', (t) => {
    const root = tmpRoot(t);
    const res = runImprove(root, [], { SWARM_STATE_DIR: '   ' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /state_root_invalid/);
    assert.doesNotMatch(res.stdout, /"ok":true/);
  });

  test('canonical layout reads usage from ledger/translation-usage.jsonl and ignores the legacy file', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('canon-adapter', 1, 0), 'canonical');
    seedUsage(root, usageRows('legacy-adapter', 1, 0), 'legacy');
    const { out } = runOk(root, [], { SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') });
    const adapters = out.adapterFixes.map((f) => f.adapter);
    assert.ok(adapters.includes('canon-adapter'));
    assert.ok(!adapters.includes('legacy-adapter'));
    assert.equal(existsSync(canonicalLessonsPath(root)), false, 'dry-run must not write lessons');
  });
});

describe('swarm-improve relay telemetry folding', () => {
  test('recent explicit failures from both report shapes aggregate by class; ok and ignored files contribute nothing', (t) => {
    const root = tmpRoot(t);
    writeReport(root, 'relay-pipeline-a.json', {
      attemptedModels: [
        { status: 'ok', model: 'agy-1' },
        { status: 'ok_no_findings', model: 'agy-1' },
        { status: 'failed', failureClass: 'rpm_throttled' }
      ]
    });
    writeReport(root, 'relay-pipeline-b.json', {
      windows: [{
        attemptedModels: [
          { status: 'failed', failureClass: 'rpm_throttled' },
          { status: 'failed', failureClass: 'auth_failure' }
        ]
      }]
    });
    writeReport(root, 'relay-pipeline-corrupt.json', 'not json {');
    writeReport(root, 'unrelated.json', {
      attemptedModels: [{ status: 'failed', failureClass: 'transient' }]
    });
    const { out } = runOk(root);
    assert.deepEqual(
      out.adapterFixes.map((f) => [f.adapter, f.total]),
      [['rpm_throttled', 2], ['auth_failure', 1]]
    );
    const rpm = out.adapterFixes[0];
    assert.equal(rpm.kind, 'relay');
    assert.equal(rpm.okRate, 0);
    assert.equal(rpm.reason, 'telemetry_failure_class:rpm_throttled');
    assert.match(rpm.remediation, /reduce concurrent windows/);
    const auth = out.adapterFixes[1];
    assert.match(auth.remediation, /rotate\/refresh the sibling API key/);
    assert.deepEqual(out.lessons.map((l) => l.id), ['improve:relay:rpm_throttled', 'improve:relay:auth_failure']);
    assert.equal(
      out.lessons[0].text,
      'improve relay/rpm_throttled: telemetry_failure_class:rpm_throttled (observed 2, okRate 0.00)'
    );
    assert.deepEqual(out.historicalFixes, []);
    assert.equal(out.healthy, false);
  });

  test('historical-only explicit failures and recent backfilled rows are reported, never lessoned, and keep healthy', (t) => {
    const root = tmpRoot(t);
    const old = Date.now() - 8 * DAY_MS;
    writeReport(root, 'relay-pipeline-old.json', {
      attemptedModels: [{ status: 'failed', failureClass: 'transient' }]
    }, old);
    writeReport(root, 'relay-pipeline-recent.json', {
      attemptedModels: [
        { status: 'exit_null', model: 'agy-1' },
        { status: 'exit_null', model: 'agy-1' },
        { status: 'exit_2', model: 'codex-1' },
        { status: 'exit_2', model: 'codex-1' },
        { status: 'exit_2', model: 'codex-1' }
      ]
    });
    const { out } = runOk(root);
    assert.equal(out.healthy, true);
    assert.deepEqual(out.adapterFixes, []);
    assert.deepEqual(out.lessons, []);
    assert.deepEqual(
      out.historicalFixes.map((f) => [f.adapter, f.total]),
      [['transient', 1], ['stall_killed', 2], ['legacy_exit_failure', 3]]
    );
    assert.ok(out.historicalFixes.every((f) => f.historical === true && f.kind === 'relay' && f.okRate === 0));
    assert.equal(out.historicalFixes[0].reason, 'historical_failure_class:transient');
    assert.match(out.historicalFixes[0].remediation, /retry the same window after a short backoff/);
    assert.match(out.historicalFixes[1].remediation, /--stall-kill-sec/);
    assert.match(out.historicalFixes[2].remediation, /re-run the sibling once/);
  });

  test('evidence-backed backfilled rows (429 / 401 / unclassified) stay live and generate lessons', (t) => {
    const root = tmpRoot(t);
    writeReport(root, 'relay-pipeline-recent.json', {
      attemptedModels: [
        { status: 'failed', stderrTail: 'Error 429: too many requests' },
        { status: 'failed', error: '401 Unauthorized: invalid api key' },
        { status: 'failed', stderrTail: 'something odd happened' }
      ]
    });
    const { out } = runOk(root);
    assert.deepEqual(
      out.adapterFixes.map((f) => f.adapter),
      ['rpm_throttled', 'auth_failure', 'unclassified']
    );
    assert.deepEqual(out.lessons.map((l) => l.id), [
      'improve:relay:rpm_throttled',
      'improve:relay:auth_failure',
      'improve:relay:unclassified'
    ]);
    assert.equal(out.healthy, false);
    assert.match(out.adapterFixes[2].remediation, /attempt carried no evidence/);
  });

  test('mixed recent + historical + backfilled: only recent evidence-backed classes lesson', (t) => {
    const root = tmpRoot(t);
    const old = Date.now() - 8 * DAY_MS;
    seedUsage(root, usageRows('hermes', 3, 3));
    writeReport(root, 'relay-pipeline-a-recent.json', {
      attemptedModels: [
        { status: 'failed', failureClass: 'rpm_throttled' },
        { status: 'failed', failureClass: 'auth_failure' }
      ]
    });
    writeReport(root, 'relay-pipeline-b-old.json', {
      attemptedModels: [
        { status: 'failed', failureClass: 'transient' },
        { status: 'failed', failureClass: 'transient' }
      ]
    }, old);
    writeReport(root, 'relay-pipeline-c-backfill.json', {
      attemptedModels: [{ status: 'exit_2' }]
    });
    const { out } = runOk(root);
    assert.deepEqual(out.adapterFixes.map((f) => f.adapter), ['rpm_throttled', 'auth_failure']);
    assert.deepEqual(
      out.historicalFixes.map((f) => [f.adapter, f.total]),
      [['transient', 2], ['legacy_exit_failure', 1]]
    );
    assert.deepEqual(out.lessons.map((l) => l.id), [
      'improve:relay:rpm_throttled',
      'improve:relay:auth_failure'
    ]);
    assert.deepEqual(out.pruneCandidates, ['response:hermes']);
    assert.equal(out.healthy, false);
  });

  test('a class present in the backfilled set is stripped from recent even when also explicit', (t) => {
    const root = tmpRoot(t);
    writeReport(root, 'relay-pipeline-recent.json', {
      attemptedModels: [
        { status: 'failed', failureClass: 'stall_killed' },
        { status: 'exit_null' }
      ]
    });
    const { out } = runOk(root);
    assert.deepEqual(out.adapterFixes, []);
    assert.deepEqual(out.lessons, []);
    assert.equal(out.healthy, true);
    assert.deepEqual(
      out.historicalFixes.map((f) => [f.adapter, f.total, f.historical]),
      [['stall_killed', 1, true]]
    );
  });

  test('unknown failure class gets the fallback remediation', (t) => {
    const root = tmpRoot(t);
    writeReport(root, 'relay-pipeline-recent.json', {
      attemptedModels: [{ status: 'failed', failureClass: 'mystery_class' }]
    });
    const { out } = runOk(root);
    assert.equal(out.adapterFixes.length, 1);
    assert.equal(
      out.adapterFixes[0].remediation,
      'unknown failure class \u2014 inspect the relay report directly'
    );
  });

  test('lessons are capped at 5 per run while adapterFixes keep every class', (t) => {
    const root = tmpRoot(t);
    const classes = [
      'auth_failure',
      'transient',
      'rpm_throttled',
      'real_failure',
      'model_unavailable',
      'cli_outcome_failed',
      'mystery_class'
    ];
    writeReport(root, 'relay-pipeline-recent.json', {
      attemptedModels: classes.map((failureClass) => ({ status: 'failed', failureClass }))
    });
    const { out } = runOk(root);
    assert.deepEqual(out.adapterFixes.map((f) => f.adapter), classes);
    assert.equal(out.lessons.length, 5);
    assert.deepEqual(
      out.lessons.map((l) => l.id),
      classes.slice(0, 5).map((c) => `improve:relay:${c}`)
    );
  });
});

describe('swarm-improve --apply (legacy layout)', () => {
  test('appends loop-improve lesson records matching stdout, creating the file with 0600', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const { out } = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    assert.equal(out.mode, 'apply');
    assert.ok(out.lessons.length >= 2);
    const path = legacyLessonsPath(root);
    assert.equal(existsSync(path), true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const records = readJsonl(path);
    assert.equal(records.length, out.lessons.length);
    for (let i = 0; i < records.length; i++) {
      assert.deepEqual(Object.keys(records[i]).sort(), ['category', 'lessonId', 'recordedAt', 'text']);
      assert.equal(records[i].lessonId, out.lessons[i].id);
      assert.equal(records[i].category, 'loop-improve');
      assert.equal(records[i].text, out.lessons[i].text);
      assert.equal(records[i].recordedAt, out.evaluatedAt);
    }
  });

  test('appends to an existing lessons file without overwriting prior rows', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const path = legacyLessonsPath(root);
    writeLines(path, [{ sentinel: true }]);
    const { out } = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    const records = readJsonl(path);
    assert.deepEqual(records[0], { sentinel: true });
    assert.equal(records.length, 1 + out.lessons.length);
  });

  test('no lessons means no file is created, even in apply mode', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('hermes', 3, 3));
    const { out } = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    assert.equal(out.mode, 'apply');
    assert.equal(out.healthy, true);
    assert.deepEqual(out.lessons, []);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
  });

  test('dry-run never writes the lessons file', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const { out } = runOk(root);
    assert.ok(out.lessons.length > 0);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
  });

  test('apply with lessons but a missing lessons directory fails instead of writing', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const res = runImprove(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /ENOENT|no such file/i);
    assert.doesNotMatch(res.stdout, /"ok":true/);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
  });

  test('a second apply appends the same records again (no cross-run dedup in the CLI)', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const first = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' }).out;
    const second = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' }).out;
    const records = readJsonl(legacyLessonsPath(root));
    assert.equal(records.length, first.lessons.length + second.lessons.length);
    assert.deepEqual(
      records.slice(0, first.lessons.length).map((r) => r.lessonId),
      records.slice(first.lessons.length).map((r) => r.lessonId)
    );
  });
});

describe('swarm-improve orchestrator lease', () => {
  test('apply without a parent lease acquires and releases the lock', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const { out } = runOk(root, ['--apply']);
    assert.equal(out.mode, 'apply');
    assert.equal(existsSync(join(root, 'orchestrator.lock.json')), false, 'lock must be released on exit');
    assert.equal(existsSync(legacyLessonsPath(root)), true);
  });

  test('a live held lock makes --apply exit 3, write nothing, and leave the lock untouched', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const lock = writeManualLock(root);
    const res = runImprove(root, ['--apply']);
    assert.equal(res.status, 3, res.stderr);
    assert.match(res.stderr, /swarm improve: orchestrator_lock_held: orchestrator held by test-holder runId=holder-run-1/);
    assert.doesNotMatch(res.stdout, /"ok":true/);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
    assert.equal(readFileSync(lock.path, 'utf8'), lock.body);
  });

  test('SWARM_ORCHESTRATOR_LEASE_PARENT bypasses lock acquisition entirely', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    const lock = writeManualLock(root);
    const { out } = runOk(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '1' });
    assert.equal(out.mode, 'apply');
    assert.equal(existsSync(legacyLessonsPath(root)), true);
    assert.equal(readFileSync(lock.path, 'utf8'), lock.body, 'foreign lock must be untouched');
  });

  test('an empty SWARM_ORCHESTRATOR_LEASE_PARENT does not bypass the lock', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    mkdirSync(join(root, 'lessons'), { recursive: true });
    writeManualLock(root);
    const res = runImprove(root, ['--apply'], { SWARM_ORCHESTRATOR_LEASE_PARENT: '' });
    assert.equal(res.status, 3, res.stderr);
    assert.equal(existsSync(legacyLessonsPath(root)), false);
  });

  test('dry-run and --help never take the lock', (t) => {
    const root = tmpRoot(t);
    seedFailing(root);
    const lock = writeManualLock(root);
    const dry = runOk(root, []);
    assert.equal(dry.out.mode, 'dry-run');
    const help = runImprove(root, ['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);
    assert.equal(readFileSync(lock.path, 'utf8'), lock.body);
  });
});

describe('swarm-improve canonical layout apply', () => {
  test('apply with lessons fails closed without verified migration context (parent lease set)', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('cline', 1, 0), 'canonical');
    mkdirSync(join(root, 'active', 'lessons'), { recursive: true });
    const res = runImprove(root, ['--apply'], {
      SWARM_STATE_LAYOUT: 'canonical',
      SWARM_ORCHESTRATOR_LEASE_PARENT: '1'
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /generation2_state_pin_incomplete|canonical_migration_context_missing/);
    assert.doesNotMatch(res.stdout, /"ok":true/);
    assert.equal(existsSync(canonicalLessonsPath(root)), false);
  });

  test('apply with lessons fails closed on canonical lock acquisition without migration context', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('cline', 1, 0), 'canonical');
    mkdirSync(join(root, 'active', 'lessons'), { recursive: true });
    const res = runImprove(root, ['--apply'], { SWARM_STATE_LAYOUT: 'canonical' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /generation2_state_pin_incomplete|canonical_migration_context_missing/);
    assert.equal(existsSync(canonicalLessonsPath(root)), false);
  });

  test('canonical apply with no lessons succeeds without touching the resolver', (t) => {
    const root = tmpRoot(t);
    seedUsage(root, usageRows('hermes', 3, 3), 'canonical');
    const { out } = runOk(root, ['--apply'], {
      SWARM_STATE_LAYOUT: 'canonical',
      SWARM_MIGRATION_GENERATION: '2',
      SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'),
      SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness'),
      SWARM_ORCHESTRATOR_LEASE_PARENT: '1'
    });
    assert.equal(out.mode, 'apply');
    assert.equal(out.healthy, true);
    assert.deepEqual(out.lessons, []);
    assert.equal(existsSync(canonicalLessonsPath(root)), false);
  });
});

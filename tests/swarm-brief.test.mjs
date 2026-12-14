import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildExecutiveBrief } from '../scripts/swarm-brief.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-brief.mjs', import.meta.url));

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), 'swarm-brief-test-'));
}

function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function makeRepo() {
  const repo = tmpRoot();
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '--allow-empty', '-q', '-m', 'init']);
  return repo;
}

const SHARED_REPO = makeRepo();

function makeState({ tasks = [], cases = [] } = {}) {
  const root = tmpRoot();
  const handoffDir = join(root, 'handoffs');
  const activeDir = join(root, 'queue/active');
  const casesDir = join(root, 'queue/cases');
  mkdirSync(activeDir, { recursive: true });
  mkdirSync(casesDir, { recursive: true });
  for (const task of tasks) writeJson(join(activeDir, `${task.taskId}.json`), task);
  for (const c of cases) writeJson(join(casesDir, `${c.id}.json`), c);
  return { root, handoffDir, activeDir, casesDir };
}

function makeHome() {
  const home = tmpRoot();
  return { home };
}

function writeTranscript(homeHome, id, lines) {
  const dir = join(homeHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript.jsonl'), lines.map((line) => JSON.stringify({ role: 'user', content: line })).join('\n') + '\n');
}

describe('swarm brief: buildExecutiveBrief', () => {
  test('returns an empty brief with zero counts and unknown sha when git is unavailable', (t) => {
    const state = makeState();
    const home = makeHome();
    const binDir = tmpRoot();
    mkdirSync(join(binDir, 'bin'), { recursive: true });
    const fakeGit = join(binDir, 'bin', 'git');
    writeFileSync(fakeGit, '#!/bin/sh\nexit 1\n');
    chmodSync(fakeGit, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = join(binDir, 'bin');
    t.after(() => {
      process.env.PATH = originalPath;
      rmSync(binDir, { recursive: true, force: true });
    });
    t.after(() => {
      rmSync(state.root, { recursive: true, force: true });
      rmSync(home.home, { recursive: true, force: true });
    });

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.ok, true);
    assert.equal(res.goal, '');
    assert.equal(res.headSha, 'unknown');
    assert.equal(res.activeTaskCount, 0);
    assert.equal(res.openCaseCount, 0);
    assert.equal(res.handoffSessionId, null);
    assert.equal(res.historyMatchCount, 0);
    assert.match(res.markdown, /^# Swarm Executive Brief \(/);
    assert.match(res.markdown, /- goal: \(general status\)/);
    assert.match(res.markdown, /- mpw_head: unknown/);
    assert.match(res.markdown, /- active_tasks \(0\): none/);
    assert.match(res.markdown, /- open_cases \(0\): none/);
    assert.match(res.markdown, /## Latest Handoff\n- none/);
    assert.match(res.markdown, /## Historical Session Matches \(0\)\n- none/);
  });

  test('warmup mode omits transcript history and respects its character budget', (t) => {
    const state = makeState();
    const home = makeHome();
    writeTranscript(home.home, 'history-session', ['warmup-regression-query']);
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      goal: 'warmup-regression-query',
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO,
      maxChars: 900,
      includeHistory: false
    });

    assert.equal(res.historyIncluded, false);
    assert.equal(res.historyMatchCount, 0);
    assert.ok(res.chars <= 900);
    assert.ok(!res.markdown.includes('Historical Session Matches'));
  });

  test('lists active tasks with id, priority and state, ignoring malformed and non-json files', (t) => {
    const state = makeState({
      tasks: [
        { taskId: 'T1', priority: 'P1', state: 'running' },
        { taskId: 'T2', priority: 'P2', state: 'open' },
        { taskId: 'T3', priority: 'P3', state: 'queued' },
        { taskId: 'T4', priority: 'P1', state: 'running' },
        { taskId: 'T5', priority: 'P2', state: 'ready' },
        { taskId: 'T6', priority: 'P3', state: 'queued' },
        { taskId: 'T7', priority: 'P1', state: 'done' }
      ]
    });
    writeFileSync(join(state.activeDir, 'broken.json'), '{not json');
    writeFileSync(join(state.activeDir, 'notes.txt'), 'ignored');
    const home = makeHome();
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.activeTaskCount, 7);
    assert.match(res.markdown, /- active_tasks \(7\): T1\(P1,running\)/);
    assert.match(res.markdown, /T5\(P2,ready\)/);
    assert.doesNotMatch(res.markdown, /T6\(P3,queued\)/);
    assert.doesNotMatch(res.markdown, /broken\.json|notes\.txt/);
  });

  test('lists open cases with option counts and excludes non-open cases', (t) => {
    const state = makeState({
      cases: [
        { id: 'C1', state: 'open_case', options: ['a', 'b', 'c'] },
        { id: 'C2', state: 'open_case', options: [] },
        { id: 'C3', state: 'closed', options: ['x', 'y'] }
      ]
    });
    const home = makeHome();
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.openCaseCount, 2);
    assert.match(res.markdown, /- open_cases \(2\): C1\(3 opts\), C2\(0 opts\)/);
    assert.doesNotMatch(res.markdown, /C3/);
  });

  test('includes the latest handoff card and truncates it to 12 lines', (t) => {
    const lines = Array.from({ length: 20 }, (_, i) => `line_${i + 1}_padding_${'x'.repeat(20)}`);
    lines[0] = '# Session Handoff: s1';
    lines[11] = 'twelfth_line';
    lines[12] = 'THIRTEENTH_LINE';
    lines[19] = 'TAIL_MARKER';
    const state = makeState();
    mkdirSync(state.handoffDir, { recursive: true });
    writeFileSync(join(state.handoffDir, 's1.md'), `${lines.join('\n')}\n`);
    const home = makeHome();
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.handoffSessionId, 's1');
    assert.match(res.markdown, /# Session Handoff: s1/);
    assert.match(res.markdown, /twelfth_line/);
    assert.doesNotMatch(res.markdown, /THIRTEENTH_LINE/);
    assert.doesNotMatch(res.markdown, /TAIL_MARKER/);
  });

  test('truncates the whole brief at maxChars and appends an ellipsis', (t) => {
    const state = makeState();
    mkdirSync(state.handoffDir, { recursive: true });
    writeFileSync(join(state.handoffDir, 's1.md'), `# Session Handoff: s1\n${'padding '.repeat(80)}\n`);
    const home = makeHome();
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      goal: 'find the thing',
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO,
      maxChars: 160
    });

    assert.equal(res.chars, 160);
    assert.equal(res.markdown.length, 160);
    assert.match(res.markdown, /\.\.\.\n$/);
  });

  test('reports the real short head sha when mpwDir is a git repo', (t) => {
    const repo = makeRepo();
    const expected = execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    const state = makeState();
    const home = makeHome();
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: repo
    });

    assert.match(res.headSha, /^[0-9a-f]{7,40}$/);
    assert.equal(res.headSha, expected);
  });

  test('greps the goal across handoff cards and transcripts and labels matches', (t) => {
    const state = makeState();
    mkdirSync(state.handoffDir, { recursive: true });
    writeFileSync(join(state.handoffDir, 'alpha.md'), '- next: teardown checklist\n');
    const home = makeHome();
    writeTranscript(home.home, 'beta', ['checkpoint restore plan']);
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      goal: 'teardown checkpoint',
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.historyMatchCount, 2);
    const handoffHit = res.markdown.match(/\[([0-9a-z]+) handoff:(\d+)\] ([^\n]+)/);
    assert.ok(handoffHit, 'expected a handoff match line');
    assert.equal(handoffHit[1], 'alpha');
    assert.match(res.markdown, /\[([0-9a-z]+) transcript:\d+\](?: \[[^\]]+\])? checkpoint restore plan/);
  });

  test('skips history grep entirely when the goal is empty', (t) => {
    const state = makeState();
    const home = makeHome();
    writeTranscript(home.home, 'beta', ['checkpoint restore plan']);
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.equal(res.historyMatchCount, 0);
    assert.match(res.markdown, /## Historical Session Matches \(0\)/);
    assert.doesNotMatch(res.markdown, /checkpoint/i);
  });

  test('redacts credential-shaped values from transcript matches in the brief', (t) => {
    const state = makeState();
    mkdirSync(state.handoffDir, { recursive: true });
    writeFileSync(join(state.handoffDir, 'gamma.md'), '- next: checkpoint restore\n');
    const home = makeHome();
    writeTranscript(home.home, 'gamma', ['checkpoint config api_key=AKIAabcdefghijklmnopqrstuv']);
    t.after(() => rmSync(state.root, { recursive: true, force: true }));
    t.after(() => rmSync(home.home, { recursive: true, force: true }));

    const res = buildExecutiveBrief({
      goal: 'checkpoint config',
      stateRoot: state.root,
      handoffDir: state.handoffDir,
      homeDir: home.home,
      mpwDir: SHARED_REPO
    });

    assert.ok(res.historyMatchCount > 0);
    assert.doesNotMatch(res.markdown, /AKIAabcdefghijklmnopqrstuv/);
    assert.match(res.markdown, /\[REDACTED\]/);
  });
});

describe('swarm brief CLI', () => {
  function runCli(args, env) {
    return execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  }

  test('prints usage and exits successfully for --help and -h', () => {
    for (const flag of ['--help', '-h']) {
      const out = runCli([flag], { PATH: process.env.PATH });
      assert.match(out, /Usage: swarm brief "<goal>" \[--warmup\] \[--max-chars 4000\] \[--json\]/);
    }
  });

  test('--warmup omits transcript history and uses the smaller default bound', (t) => {
    const state = tmpRoot();
    const home = tmpRoot();
    t.after(() => rmSync(state, { recursive: true, force: true }));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const out = runCli(
      ['warmup', 'topic', '--warmup', '--json'],
      { ...process.env, HOME: home, SWARM_STATE_ROOT: state, SWARM_STATE_DIR: state, MPW_DIR: SHARED_REPO }
    );
    const res = JSON.parse(out);
    assert.equal(res.goal, 'warmup topic');
    assert.equal(res.historyIncluded, false);
    assert.equal(res.historyMatchCount, 0);
    assert.ok(res.chars <= 1600);
    assert.doesNotMatch(res.markdown, /Historical Session Matches/);
  });

  test('--json prints a bounded JSON payload with joined positionals', (t) => {
    const state = tmpRoot();
    const home = tmpRoot();
    t.after(() => rmSync(state, { recursive: true, force: true }));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const out = runCli(
      ['fix', 'the', 'thing', '--max-chars', '3000', '--json'],
      { ...process.env, HOME: home, SWARM_STATE_ROOT: state, SWARM_STATE_DIR: state, MPW_DIR: SHARED_REPO }
    );
    const res = JSON.parse(out);

    assert.equal(res.ok, true);
    assert.equal(res.goal, 'fix the thing');
    assert.equal(res.activeTaskCount, 0);
    assert.equal(res.openCaseCount, 0);
    assert.match(res.headSha, /^[0-9a-f]{7,40}$/);
    assert.equal(res.historyMatchCount, 0);
    assert.ok(res.chars <= 3000);
    assert.equal(res.markdown.length, res.chars);
  });

  test('markdown mode prints the bounded brief and honors --max-chars', (t) => {
    const state = tmpRoot();
    const home = tmpRoot();
    t.after(() => rmSync(state, { recursive: true, force: true }));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const env = { ...process.env, HOME: home, SWARM_STATE_ROOT: state, SWARM_STATE_DIR: state, MPW_DIR: SHARED_REPO };
    const out = runCli(['status', '--max-chars', '120'], env);

    assert.match(out, /^# Swarm Executive Brief \(/);
    assert.ok(out.length <= 120);
    assert.match(out, /\.\.\.\n?$/);

    const noGoal = runCli(['--max-chars', '80'], env);
    assert.match(noGoal, /- goal: \(general status\)/);
  });
});

test('buildExecutiveBrief uses only canonical Generation-2 queue and case directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-brief-gen2-'))
  try {
    writeJson(join(root, 'active', 'queue', 'active', 'canonical.json'), { taskId: 'canonical-task', priority: 'P1', state: 'todo' })
    writeJson(join(root, 'active', 'queue', 'cases', 'canonical.json'), { id: 'canonical-case', state: 'open_case', options: [{}] })
    writeJson(join(root, 'queue', 'active', 'legacy.json'), { taskId: 'legacy-task', priority: 'P0', state: 'todo' })
    writeJson(join(root, 'queue', 'cases', 'legacy.json'), { id: 'legacy-case', state: 'open_case', options: [{}, {}] })
    const env = { SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') }
    const brief = buildExecutiveBrief({ stateRoot: root, env, mpwDir: process.cwd() })
    assert.match(brief.markdown, /canonical-task/)
    assert.match(brief.markdown, /canonical-case/)
    assert.doesNotMatch(brief.markdown, /legacy-task|legacy-case/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildExecutiveBrief fails closed when canonical queue/cases directories are missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-brief-gen2-missing-'))
  try {
    const env = { SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') }
    assert.throws(() => buildExecutiveBrief({ stateRoot: root, env, mpwDir: process.cwd() }), /canonical_queue_or_cases_directory_missing/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

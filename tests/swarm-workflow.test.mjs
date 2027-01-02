import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BUILTIN_WORKFLOWS,
  WORKFLOW_SCHEMA,
  buildWorkflowPlan,
  commandStepRisk,
  listWorkflows,
  loadWorkflow,
  runWorkflow,
  resolveCommandForPlatform,
  validateWorkflow
} from '../scripts/swarm-workflow.mjs';

const SCRIPTS = resolve(new URL('../scripts/', import.meta.url).pathname);

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'swarm-workflow-test-'));
}

function workflow(steps, overrides = {}) {
  return { schema: WORKFLOW_SCHEMA, id: 'test-workflow', steps, ...overrides };
}

function safeCommand(exitCode = 0) {
  return [process.execPath, '-e', `process.exit(${exitCode})`];
}

function writeWorkflow(dir, def) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${def.id}.json`), JSON.stringify(def));
}

describe('swarm-workflow validateWorkflow', () => {
  test('accepts all built-in workflows and a minimal custom one', () => {
    for (const def of BUILTIN_WORKFLOWS) {
      const check = validateWorkflow(def);
      assert.equal(check.ok, true, `${def.id} should validate: ${check.reason}`);
    }

    const custom = workflow(
      [{ id: 'go', action: 'discover', args: ['--mode', 'discover'], when: 'any' }],
      { id: 'custom-cycle', title: 'Custom' }
    );
    assert.equal(validateWorkflow(custom).ok, true);
    assert.deepEqual(validateWorkflow(custom), { ok: true });
  });

  test('resolves Python commands for POSIX, Windows, and PYTHON overrides', () => {
    const command = { bin: 'python3', args: ['script.py'] };
    assert.equal(resolveCommandForPlatform(command, { platform: 'linux', env: {} }).bin, 'python3');
    assert.equal(resolveCommandForPlatform(command, { platform: 'win32', env: {} }).bin, 'py');
    assert.equal(
      resolveCommandForPlatform(command, { platform: 'win32', env: { PYTHON: 'C:/Python/python.exe' } }).bin,
      'C:/Python/python.exe'
    );
    assert.equal(resolveCommandForPlatform({ bin: 'node', args: [] }, { platform: 'win32', env: {} }).bin, 'node');
  });

  test('rejects malformed definitions with specific reasons', () => {
    const cases = [
      [null, 'workflow_not_an_object'],
      ['workflow/v1', 'workflow_not_an_object'],
      [{ id: 'x' }, 'invalid_schema:missing'],
      [{ schema: WORKFLOW_SCHEMA, id: 'Bad_ID', steps: [] }, 'invalid_workflow_id'],
      [{ schema: WORKFLOW_SCHEMA, id: 'no-steps', steps: [] }, 'no_steps'],
      [
        { schema: WORKFLOW_SCHEMA, id: 'dup', steps: [{ id: 'a', action: 'measure' }, { id: 'a', action: 'measure' }] },
        'duplicate_step_ids'
      ],
      [
        { schema: WORKFLOW_SCHEMA, id: 'bad-action', steps: [{ id: 'a', action: 'teleport' }] },
        'step_0_unknown_action:teleport'
      ],
      [
        { schema: WORKFLOW_SCHEMA, id: 'no-argv', steps: [{ id: 'a', action: 'command' }] },
        'step_0_command_requires_argv'
      ],
      [
        { schema: WORKFLOW_SCHEMA, id: 'bad-when', steps: [{ id: 'a', action: 'measure', when: 'sometimes' }] },
        'step_0_invalid_when:sometimes'
      ],
      [
        { schema: WORKFLOW_SCHEMA, id: 'bad-evidence', steps: [{ id: 'a', action: 'measure', evidence: 'none' }] },
        'step_0_invalid_evidence:none'
      ],
      [
        { schema: WORKFLOW_SCHEMA, id: 'no-step-id', steps: [{ action: 'measure' }] },
        'step_0_missing_id'
      ]
    ];

    for (const [def, reason] of cases) {
      const check = validateWorkflow(def);
      assert.equal(check.ok, false, `expected rejection for ${JSON.stringify(def)}`);
      assert.equal(check.reason, reason, `unexpected reason for ${JSON.stringify(def)}`);
    }
  });

  test('rejects command steps containing unrecoverable mutations', () => {
    const forcePush = {
      schema: WORKFLOW_SCHEMA,
      id: 'force-push',
      steps: [{ id: 'a', action: 'command', command: ['git', 'push', '--force', 'origin', 'main'] }]
    };
    assert.equal(validateWorkflow(forcePush).ok, false);
    assert.equal(validateWorkflow(forcePush).reason, 'step_0_blocked_unrecoverable_mutation:git_force_push');

    const hardReset = {
      schema: WORKFLOW_SCHEMA,
      id: 'hard-reset',
      steps: [{ id: 'a', action: 'command', command: ['git', 'reset', '--hard', 'HEAD'] }]
    };
    assert.equal(validateWorkflow(hardReset).reason, 'step_0_blocked_unrecoverable_mutation:git_hard_reset');

    const risk = commandStepRisk({ command: ['git', 'status'] });
    assert.equal(risk.allowed, true);
    assert.equal(risk.risk, 'recoverable');
  });

  test('buildWorkflowPlan resolves steps to node + entrypoint and preserves command steps', () => {
    const def = workflow([
      { id: 'discover', action: 'discover', args: ['--mode', 'discover'] },
      { id: 'solve', action: 'case-solve', args: ['--sandbox'], evidence: 'ledger' },
      { id: 'raw', action: 'command', command: safeCommand(0) }
    ]);

    const plan = buildWorkflowPlan(def);
    assert.equal(plan.ok, true);
    assert.equal(plan.workflowId, 'test-workflow');
    assert.equal(plan.steps.length, 3);

    assert.equal(plan.steps[0].action, 'discover');
    assert.equal(plan.steps[0].when, 'any', 'first step defaults to unconditional');
    assert.equal(plan.steps[0].skippedByGate, false);
    assert.equal(plan.steps[0].evidence, null);
    assert.equal(plan.steps[0].command.bin, process.execPath);
    assert.equal(plan.steps[0].command.args[0], join(SCRIPTS, 'swarm-discover.mjs'));
    assert.deepEqual(plan.steps[0].command.args.slice(1), ['--mode', 'discover']);

    assert.equal(plan.steps[1].when, 'ok', 'later steps default to when: ok');
    assert.equal(plan.steps[1].evidence, 'ledger');

    assert.deepEqual(plan.steps[2].command, { bin: process.execPath, args: ['-e', 'process.exit(0)'] },
      'command steps keep raw argv as bin + args');

    const again = buildWorkflowPlan(def);
    assert.deepEqual(again, plan, 'planner is deterministic/pure');
  });

  test('buildWorkflowPlan maps state dirs, rejects invalid input, and stays pure', () => {
    const dir = tempDir();
    try {
      const def = workflow([
        { id: 'a', action: 'measure' },
        { id: 'b', action: 'lessons', when: 'any' }
      ]);
      const plan = buildWorkflowPlan(def, { stateDir: dir });
      assert.equal(plan.steps[0].stateDirs.workflowsDir, join(dir, 'workflows'));
      assert.equal(plan.steps[0].stateDirs.casesDir, join(dir, 'queue/cases'));
      assert.equal(plan.steps[1].stateDirs.lessonsDir, join(dir, 'lessons'));
      assert.ok(plan.steps.every((s) => s.command && s.command.bin === process.execPath));

      const invalid = buildWorkflowPlan({ schema: WORKFLOW_SCHEMA, id: 'nope', steps: [] });
      assert.equal(invalid.ok, false);
      assert.equal(invalid.reason, 'no_steps');

      const invalidAction = buildWorkflowPlan(workflow([{ id: 'a', action: 'nope' }], { id: 'x' }));
      assert.equal(invalidAction.reason, 'step_0_unknown_action:nope');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('swarm-workflow runWorkflow', () => {
  test('dry-run by default: plans steps, spawns nothing, writes no ledger', () => {
    const dir = tempDir();
    const ledgerPath = join(dir, 'nested', 'run-ledger.jsonl');
    try {
      let calls = 0;
      const res = runWorkflow(BUILTIN_WORKFLOWS[0], {
        execute: false,
        runLedgerPath: ledgerPath,
        spawnFn: () => {
          calls += 1;
          throw new Error('dry-run must not spawn');
        }
      });

      assert.equal(res.mode, 'dry-run');
      assert.equal(res.ok, true);
      assert.equal(res.steps.length, 3);
      assert.ok(res.steps.every((s) => s.status === 'planned'));
      assert.equal(calls, 0);
      assert.equal(existsSync(ledgerPath), false, 'dry-run must not write a ledger');
      assert.match(res.runId, /^wf-full-cycle-/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('execute runs steps sequentially and appends one ledger row per step', () => {
    const dir = tempDir();
    const ledgerPath = join(dir, 'run-ledger.jsonl');
    try {
      const def = workflow([
        { id: 'a', action: 'measure', when: 'any' },
        { id: 'b', action: 'improve', when: 'any' },
        { id: 'c', action: 'lessons', when: 'any' }
      ]);

      const calls = [];
      const res = runWorkflow(def, {
        execute: true,
        stateDir: dir,
        runLedgerPath: ledgerPath,
        spawnFn: (bin, args) => {
          calls.push([bin, args]);
          return { status: 0 };
        },
        now: () => '2026-12-09T00:00:00.000Z'
      });

      assert.equal(res.mode, 'execute');
      assert.equal(res.ok, true);
      assert.deepEqual(calls.map(([, args]) => args[0]), [
        join(SCRIPTS, 'swarm-measure.mjs'),
        join(SCRIPTS, 'swarm-improve.mjs'),
        join(SCRIPTS, 'swarm-lesson-sync.mjs')
      ], 'steps execute in order with their resolved argv');
      assert.deepEqual(res.steps.map((s) => s.status), ['done', 'done', 'done']);

      const rows = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(rows.length, 3);
      for (const row of rows) {
        assert.equal(row.runId, res.runId);
        assert.equal(row.workflowId, 'test-workflow');
        assert.equal(row.status, 'done');
        assert.equal(row.exitCode, 0);
        assert.equal(row.at, '2026-12-09T00:00:00.000Z');
      }
      assert.deepEqual(rows.map((r) => r.stepId), ['a', 'b', 'c']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('execute records failures, chains ok-when steps as skipped and still runs when: any', () => {
    const def = workflow([
      { id: 'a', action: 'command', command: safeCommand(3), when: 'any' },
      { id: 'b', action: 'measure', when: 'ok' },
      { id: 'c', action: 'lessons', when: 'any' }
    ]);

    let call = 0;
    const res = runWorkflow(def, {
      execute: true,
      spawnFn: () => {
        call += 1;
        return { status: call === 1 ? 3 : 0 };
      }
    });

    assert.equal(res.ok, false);
    assert.deepEqual(res.steps.map((s) => s.status), ['failed', 'skipped_by_gate', 'done']);
    assert.equal(res.steps[0].exitCode, 3);
    assert.deepEqual(res.steps[1], { stepId: 'b', status: 'skipped_by_gate' },
      'skipped steps carry no command and no exit code');
  });

  test('execute uses repository cwd and derives a ledger for evidence steps', () => {
    const dir = tempDir();
    try {
      const def = workflow([
        { id: 'preflight', action: 'command', command: safeCommand(0), evidence: 'ledger' }
      ], { cwd: '.' });
      let spawnOptions;
      const res = runWorkflow(def, {
        execute: true,
        stateDir: dir,
        spawnFn: (bin, args, options) => {
          spawnOptions = options;
          return { status: 0 };
        }
      });

      assert.equal(res.ok, true);
      assert.equal(spawnOptions.cwd, resolve(SCRIPTS, '..'));
      const ledgerPath = join(dir, 'workflows', 'run-ledger.jsonl');
      assert.equal(existsSync(ledgerPath), true);
      const rows = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].stepId, 'preflight');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('command steps preserve caller cwd by default', () => {
    const def = workflow([{ id: 'raw', action: 'command', command: safeCommand(0) }]);
    let options = 'not-called';
    const res = runWorkflow(def, {
      execute: true,
      spawnFn: (bin, args, spawnOptions) => {
        options = spawnOptions;
        return { status: 0 };
      }
    });
    assert.equal(res.ok, true);
    assert.equal(options, undefined);
  });

  test('child processes receive the supplied state environment', () => {
    const dir = tempDir();
    try {
      const env = { ...process.env, SWARM_STATE_DIR: dir };
      let options;
      const def = workflow([{ id: 'raw', action: 'command', command: safeCommand(0) }]);
      const res = runWorkflow(def, {
        execute: true,
        stateDir: dir,
        env,
        spawnFn: (bin, args, spawnOptions) => {
          options = spawnOptions;
          return { status: 0 };
        }
      });
      assert.equal(res.ok, true);
      assert.equal(options.env.SWARM_STATE_DIR, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ledger derivation preserves canonical state layout', () => {
    const dir = tempDir();
    try {
      const def = workflow([{ id: 'measure', action: 'measure', evidence: 'ledger' }]);
      const env = {
        ...process.env,
        SWARM_STATE_DIR: dir,
        SWARM_STATE_LAYOUT: 'canonical',
        SWARM_MIGRATION_GENERATION: '2'
      };
      const res = runWorkflow(def, {
        execute: true,
        stateDir: dir,
        env,
        spawnFn: () => ({ status: 0 })
      });
      assert.equal(res.ok, true);
      assert.equal(existsSync(join(dir, 'active', 'workflows', 'run-ledger.jsonl')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('swarm-workflow registry (load/list)', () => {
  test('loadWorkflow prefers a valid file over builtins and falls back on corrupt json', () => {
    const dir = tempDir();
    const wfDir = join(dir, 'workflows');
    try {
      const builtin = loadWorkflow('full-cycle', { workflowsDir: wfDir });
      assert.equal(builtin.ok, true);
      assert.equal(builtin.source, 'builtin');
      assert.equal(builtin.def.id, 'full-cycle');
      assert.equal(builtin.def.steps.length, 3);

      const custom = { schema: WORKFLOW_SCHEMA, id: 'custom', steps: [{ id: 'a', action: 'measure' }] };
      writeWorkflow(wfDir, custom);
      const loaded = loadWorkflow('custom', { workflowsDir: wfDir });
      assert.equal(loaded.source, 'file');
      assert.deepEqual(loaded.def, custom);

      writeWorkflow(wfDir, { ...custom, id: 'full-cycle', steps: [{ id: 'only', action: 'measure' }] });
      const override = loadWorkflow('full-cycle', { workflowsDir: wfDir });
      assert.equal(override.source, 'file');
      assert.equal(override.def.steps.length, 1, 'file overrides builtin by id');

      writeFileSync(join(wfDir, 'full-cycle.json'), '{ not json');
      const corruptFallback = loadWorkflow('full-cycle', { workflowsDir: wfDir });
      assert.equal(corruptFallback.ok, true);
      assert.equal(corruptFallback.source, 'builtin', 'corrupt file falls back to builtin');

      const missing = loadWorkflow('does-not-exist', { workflowsDir: wfDir });
      assert.equal(missing.ok, false);
      assert.equal(missing.reason, 'workflow_not_found:does-not-exist');

      writeFileSync(join(wfDir, 'broken.json'), '{ not json');
      const brokenFile = loadWorkflow('broken', { workflowsDir: wfDir });
      assert.equal(brokenFile.ok, false);
      assert.equal(brokenFile.reason, 'workflow_not_found:broken');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('listWorkflows lists builtins, registers valid files, skips corrupt and overrides builtins', () => {
    const dir = tempDir();
    const wfDir = join(dir, 'workflows');
    try {
      assert.deepEqual(listWorkflows({ workflowsDir: wfDir }).map((w) => w.id),
        ['full-cycle', 'decide-measure', 'governed-cycle']);

      const extra = { schema: WORKFLOW_SCHEMA, id: 'extra', title: 'Extra', steps: [{ id: 'a', action: 'measure' }] };
      writeWorkflow(wfDir, extra);
      writeWorkflow(wfDir, { schema: WORKFLOW_SCHEMA, id: 'broken-id', steps: [] }); // invalid: no_steps
      writeFileSync(join(wfDir, 'corrupt.json'), 'not json');

      const items = listWorkflows({ workflowsDir: wfDir });
      assert.equal(items.length, 4);
      const extraEntry = items.find((w) => w.id === 'extra');
      assert.deepEqual(extraEntry, { id: 'extra', title: 'Extra', source: 'file', steps: 1 });
      assert.ok(items.every((w) => w.source === 'builtin' || w.source === 'file'));

      writeWorkflow(wfDir, { ...extra, id: 'decide-measure', steps: [{ id: 'only', action: 'measure' }] });
      const listed = listWorkflows({ workflowsDir: wfDir });
      const override = listed.find((w) => w.id === 'decide-measure');
      assert.equal(override.source, 'file');
      assert.equal(override.steps, 1, 'override replaces the builtin entry instead of duplicating it');
      assert.equal(listed.filter((w) => w.id === 'decide-measure').length, 1);
      assert.equal(listed.length, 4, 'corrupt/invalid entries never appear');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('swarm-workflow repository registration', () => {
  test('loads only explicitly registered repository workflows', () => {
    const dir = tempDir();
    const env = { ...process.env, SWARM_STATE_DIR: join(dir, 'state') };
    try {
      const loaded = loadWorkflow('l3-signing-preflight', { env });
      assert.equal(loaded.ok, true);
      assert.equal(loaded.source, 'file');
      assert.equal(loaded.def.registered, true);
      assert.equal(loadWorkflow('cadence-review-cycle', { env }).ok, false);

      const listed = listWorkflows({ env });
      assert.ok(listed.some((w) => w.id === 'l3-signing-preflight' && w.source === 'file'));
      assert.ok(!listed.some((w) => w.id === 'cadence-review-cycle'));

      const aliasDir = join(dir, 'alias-workflows');
      mkdirSync(aliasDir, { recursive: true });
      writeFileSync(join(aliasDir, 'alias.json'), JSON.stringify({
        schema: WORKFLOW_SCHEMA,
        id: 'actual-id',
        registered: true,
        steps: [{ id: 'a', action: 'measure' }]
      }));
      assert.equal(loadWorkflow('actual-id', { workflowsDir: aliasDir }).ok, false);
      assert.ok(!listWorkflows({ workflowsDir: aliasDir }).some((w) => w.id === 'actual-id'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('swarm-workflow CLI', () => {
  test('list --json, run dry-run, and error exits behave as specified', () => {
    const dir = tempDir();
    const script = resolve(SCRIPTS, 'swarm-workflow.mjs');
    const env = { ...process.env, SWARM_STATE_DIR: join(dir, 'state') };
    try {
      const listed = spawnSync(process.execPath, [script, 'list', '--json'], { env, encoding: 'utf8' });
      assert.equal(listed.status, 0, listed.stderr);
      const parsed = JSON.parse(listed.stdout);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.workflows.map((w) => w.id),
        ['full-cycle', 'decide-measure', 'governed-cycle', 'l3-signing-preflight']);

      const run = spawnSync(process.execPath, [script, 'run', 'full-cycle', '--state-dir', join(dir, 'state')], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /^workflow full-cycle \(dry-run\): discover=planned solve=planned measure=planned$/m);

      const runJson = spawnSync(process.execPath, [script, 'run', 'full-cycle', '--state-dir', join(dir, 'state'), '--json'], { env, encoding: 'utf8' });
      assert.equal(runJson.status, 0, runJson.stderr);
      const json = JSON.parse(runJson.stdout);
      assert.equal(json.mode, 'dry-run');
      assert.equal(json.steps[0].command.args[0], join(SCRIPTS, 'swarm-discover.mjs'));

      const missing = spawnSync(process.execPath, [script, 'run', 'nope', '--state-dir', join(dir, 'state')], { env, encoding: 'utf8' });
      assert.equal(missing.status, 2);
      assert.match(missing.stderr, /workflow_not_found:nope/);

      const badSub = spawnSync(process.execPath, [script, 'frobnicate'], { env, encoding: 'utf8' });
      assert.equal(badSub.status, 1);
      assert.match(badSub.stderr, /unknown subcommand 'frobnicate'/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('registered repository workflow dry-runs outside the repository cwd', () => {
    const dir = tempDir();
    const script = resolve(SCRIPTS, 'swarm-workflow.mjs');
    const stateDir = join(dir, 'state');
    try {
      const result = spawnSync(
        process.execPath,
        [script, 'run', 'l3-signing-preflight', '--state-dir', stateDir, '--json'],
        { cwd: dir, env: { ...process.env, SWARM_STATE_DIR: stateDir }, encoding: 'utf8' }
      );
      assert.equal(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.workflowId, 'l3-signing-preflight');
      assert.equal(parsed.mode, 'dry-run');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
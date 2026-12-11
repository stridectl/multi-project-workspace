import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateOperatorVerdict,
  requiresOperatorVerdict,
  toolchainPlanDigest,
  toolchainPlanRef
} from '../apps/api/src/toolchain/configuration/operator-verdict.js';
import { bootstrapOperator } from '../apps/api/src/toolchain/dispatch/auth-authority.js';
import { statePaths } from '../scripts/swarm-state-paths.mjs';

const execFileAsync = promisify(execFile);
const CONFIGURE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-configure.mjs', import.meta.url));
const UPDATE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-update.mjs', import.meta.url));

function writeQueueTask(dir, record) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${record.taskId}.json`), JSON.stringify(record, null, 2));
}

function acceptedTask(taskId, planDigest) {
  return {
    taskId,
    state: 'queued',
    evidenceRefs: planDigest ? [toolchainPlanRef(planDigest)] : [],
    jobs: [
      { id: 'j1', type: 'plan', status: 'done', verdict: 'ACCEPT', reviewedAt: '2026-12-11T00:00:00.000Z' },
      { id: 'j2', type: 'review', status: 'done', verdict: 'ACCEPT', reviewedAt: '2026-12-11T00:00:00.000Z' }
    ],
    queue: { revision: 2 }
  };
}

describe('operator-verdict digest', () => {
  test('is stable across key order and changes with content', () => {
    const a = toolchainPlanDigest({ shell: 'dotenv', content: 'A=1' });
    const b = toolchainPlanDigest({ content: 'A=1', shell: 'dotenv' });
    const c = toolchainPlanDigest({ shell: 'dotenv', content: 'A=2' });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(toolchainPlanRef(a), /^toolchain-plan-sha256:[0-9a-f]{64}$/);
  });

  test('requires verdict when flagged, forced, or interactive', () => {
    assert.equal(requiresOperatorVerdict({ isTTY: true }), true);
    assert.equal(requiresOperatorVerdict({ isTTY: false }), false);
    assert.equal(requiresOperatorVerdict({ verdictTask: 'T-1', isTTY: false }), true);
    assert.equal(requiresOperatorVerdict({ env: { TOOLCHAIN_REQUIRE_VERDICT: '1' } }), true);
    assert.equal(requiresOperatorVerdict({ env: { TOOLCHAIN_REQUIRE_VERDICT: '0' }, isTTY: true }), false);
  });
});

describe('evaluateOperatorVerdict', () => {
  test('fail-closed reasons and bound acceptance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'op-verdict-'));
    try {
      const digest = toolchainPlanDigest({ shell: 'dotenv', content: 'A=1' });

      assert.equal(
        evaluateOperatorVerdict({ planDigest: digest, queueDir: dir }).reason,
        'operator_verdict_task_required'
      );
      assert.equal(
        evaluateOperatorVerdict({ taskId: 'missing', planDigest: digest, queueDir: dir }).reason,
        'operator_verdict_task_not_found'
      );

      writeQueueTask(dir, {
        ...acceptedTask('T-PENDING', digest),
        state: 'review_plan',
        jobs: [
          { id: 'j1', type: 'plan', status: 'done', verdict: null },
          { id: 'j2', type: 'review', status: 'pending', verdict: null }
        ]
      });
      const pending = evaluateOperatorVerdict({ taskId: 'T-PENDING', planDigest: digest, queueDir: dir });
      assert.equal(pending.satisfied, false);
      assert.equal(pending.reason, 'operator_verdict_accept_required');

      writeQueueTask(dir, acceptedTask('T-UNBOUND', null));
      const unbound = evaluateOperatorVerdict({ taskId: 'T-UNBOUND', planDigest: digest, queueDir: dir });
      assert.equal(unbound.satisfied, false);
      assert.equal(unbound.reason, 'operator_verdict_plan_mismatch');
      assert.equal(unbound.expectedRef, toolchainPlanRef(digest));

      writeQueueTask(dir, acceptedTask('T-BOUND', digest));
      const bound = evaluateOperatorVerdict({ taskId: 'T-BOUND', planDigest: digest, queueDir: dir });
      assert.equal(bound.satisfied, true);
      assert.equal(bound.reason, 'operator_verdict_accept_bound');
      assert.equal(bound.verdict, 'ACCEPT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('toolchain CLIs with operator verdict (isolated runs)', () => {
  function isolatedSetup() {
    const dir = mkdtempSync(join(tmpdir(), 'op-verdict-cli-'));
    const stateDir = join(dir, 'state');
    bootstrapOperator({ operatorId: 'sunilkr', env: { SWARM_STATE_DIR: stateDir } });
    const queueDir = statePaths({ SWARM_STATE_DIR: stateDir }).queueActiveDir;
    const env = { ...process.env, PATH: dir, HOME: dir, SWARM_STATE_DIR: stateDir };
    delete env.SWARM_ACTOR_ID;
    return { dir, stateDir, queueDir, env };
  }

  test('configure --apply with bound ACCEPT verdict succeeds and records it', async () => {
    const { dir, queueDir, env } = isolatedSetup();
    try {
      const target = join(dir, 'target.env');
      writeFileSync(target, '');
      const dry = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const dryOutput = JSON.parse(dry.stdout);
      assert.match(dryOutput.planDigest, /^[0-9a-f]{64}$/);
      assert.equal(dryOutput.planRef, toolchainPlanRef(dryOutput.planDigest));

      // Unbound verdict fails closed before mutation.
      writeQueueTask(queueDir, acceptedTask('T-UNBOUND', null));
      await assert.rejects(
        execFileAsync(
          process.execPath,
          [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--verdict-task', 'T-UNBOUND', '--json'],
          { env, encoding: 'utf8', timeout: 60000 }
        ),
        (error) => {
          assert.equal(error.code, 4);
          const payload = JSON.parse(error.stdout);
          assert.match(payload.error, /^operator_verdict_denied:operator_verdict_plan_mismatch$/);
          assert.equal(payload.expectedRef, dryOutput.planRef);
          return true;
        }
      );
      assert.equal(readFileSync(target, 'utf8'), '');

      // Bound ACCEPT verdict applies and is recorded.
      writeQueueTask(queueDir, acceptedTask('T-BOUND', dryOutput.planDigest));
      const applied = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--verdict-task', 'T-BOUND', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.equal(output.applied, true);
      assert.equal(output.operatorVerdict.satisfied, true);
      assert.equal(output.operatorVerdict.taskId, 'T-BOUND');
      assert.match(readFileSync(target, 'utf8'), /MPW Portable Toolchain|NVM_DIR=/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('update --apply with bound ACCEPT verdict records it; dry-run exposes digest', async () => {
    const { dir, queueDir, env } = isolatedSetup();
    try {
      const dry = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--dry-run', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const dryOutput = JSON.parse(dry.stdout);
      assert.match(dryOutput.planDigest, /^[0-9a-f]{64}$/);
      assert.equal('operatorVerdict' in dryOutput, false);

      writeQueueTask(queueDir, acceptedTask('T-UPD', dryOutput.planDigest));
      const applied = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--apply', '--verdict-task', 'T-UPD', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.equal(output.dryRun, false);
      assert.equal(output.operatorVerdict.satisfied, true);
      assert.equal(output.operatorVerdict.taskId, 'T-UPD');
      assert.deepEqual(output.execution.results, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

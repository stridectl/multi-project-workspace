import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPublishJob,
  windowPolicyEnv,
  checkpointAllowed
} from '../scripts/swarm-window-policy.mjs';

describe('swarm-window-policy.mjs / isPublishJob', () => {
  test('recognizes exactly the publish job', () => {
    assert.equal(isPublishJob('publish'), true);
  });

  test('rejects non-publish jobs', () => {
    for (const job of ['discover', 'case-solve', 'build', 'review']) {
      assert.equal(isPublishJob(job), false, `${job} should not be a publish job`);
    }
  });

  test('is case-sensitive and does not coerce whitespace-padded values', () => {
    assert.equal(isPublishJob('Publish'), false);
    assert.equal(isPublishJob('PUBLISH'), false);
    assert.equal(isPublishJob(' publish '), false);
  });

  test('treats empty/nullish job values as non-publish', () => {
    assert.equal(isPublishJob(''), false);
    assert.equal(isPublishJob(undefined), false);
    assert.equal(isPublishJob(null), false);
  });
});

describe('swarm-window-policy.mjs / windowPolicyEnv', () => {
  test('publish window enables checkpointing', () => {
    assert.deepEqual(windowPolicyEnv('publish'), {
      SWARM_WINDOW_JOB: 'publish',
      SWARM_ALLOW_CHECKPOINT: '1'
    });
  });

  test('non-publish windows disable checkpointing', () => {
    for (const job of ['discover', 'case-solve', 'build', 'review']) {
      const env = windowPolicyEnv(job);
      assert.equal(env.SWARM_WINDOW_JOB, job);
      assert.equal(env.SWARM_ALLOW_CHECKPOINT, '0', `${job} must not allow checkpoints`);
    }
  });

  test('missing job yields an empty job label and disabled checkpoint', () => {
    const env = windowPolicyEnv(undefined);
    assert.equal(env.SWARM_WINDOW_JOB, '');
    assert.equal(env.SWARM_ALLOW_CHECKPOINT, '0');
  });

  test('non-string job values are stringified', () => {
    const env = windowPolicyEnv(42);
    assert.equal(env.SWARM_WINDOW_JOB, '42');
    assert.equal(env.SWARM_ALLOW_CHECKPOINT, '0');
  });
});

describe('swarm-window-policy.mjs / checkpointAllowed', () => {
  test('allows checkpoint in a publish window', () => {
    assert.deepEqual(
      checkpointAllowed({ SWARM_WINDOW_JOB: 'publish', SWARM_ALLOW_CHECKPOINT: '1' }),
      { ok: true, reason: 'checkpoint_allowed' }
    );
  });

  test('blocks checkpoint in non-publish windows', () => {
    for (const job of ['discover', 'case-solve', 'build', 'review']) {
      assert.deepEqual(
        checkpointAllowed({ SWARM_WINDOW_JOB: job }),
        { ok: false, reason: 'checkpoint_blocked_non_publish_window' }
      );
    }
  });

  test('explicit SWARM_ALLOW_CHECKPOINT=0 blocks even a publish window', () => {
    assert.deepEqual(
      checkpointAllowed({ SWARM_WINDOW_JOB: 'publish', SWARM_ALLOW_CHECKPOINT: '0' }),
      { ok: false, reason: 'checkpoint_blocked_non_publish_window' }
    );
  });

  test('explicit SWARM_ALLOW_CHECKPOINT=0 blocks a windowless operator', () => {
    assert.deepEqual(
      checkpointAllowed({ SWARM_ALLOW_CHECKPOINT: '0' }),
      { ok: false, reason: 'checkpoint_blocked_non_publish_window' }
    );
  });

  test('allows a windowless operator with no window env', () => {
    assert.deepEqual(
      checkpointAllowed({}),
      { ok: true, reason: 'checkpoint_allowed' }
    );
  });

  test('defaults to process.env when no env argument is supplied', () => {
    const originalJob = process.env.SWARM_WINDOW_JOB;
    const originalAllow = process.env.SWARM_ALLOW_CHECKPOINT;
    try {
      process.env.SWARM_WINDOW_JOB = 'review';
      delete process.env.SWARM_ALLOW_CHECKPOINT;
      assert.deepEqual(
        checkpointAllowed(),
        { ok: false, reason: 'checkpoint_blocked_non_publish_window' }
      );

      process.env.SWARM_WINDOW_JOB = 'publish';
      assert.deepEqual(
        checkpointAllowed(),
        { ok: true, reason: 'checkpoint_allowed' }
      );
    } finally {
      if (originalJob === undefined) delete process.env.SWARM_WINDOW_JOB;
      else process.env.SWARM_WINDOW_JOB = originalJob;
      if (originalAllow === undefined) delete process.env.SWARM_ALLOW_CHECKPOINT;
      else process.env.SWARM_ALLOW_CHECKPOINT = originalAllow;
    }
  });
});

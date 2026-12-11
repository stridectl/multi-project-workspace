import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanToolchain } from '../apps/api/src/toolchain/index.js';
import {
  assertToolchainInventory,
  loadToolchainInventorySchema,
  validateInventorySchema
} from '../apps/api/src/toolchain/schemas/validator.js';
import { bootstrapOperator } from '../apps/api/src/toolchain/dispatch/auth-authority.js';

const execFileAsync = promisify(execFile);
const CONFIGURE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-configure.mjs', import.meta.url));
const UPDATE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-update.mjs', import.meta.url));

describe('toolchain validator', () => {
  test('loads the inventory schema and validates a live scan', () => {
    const schema = loadToolchainInventorySchema();
    assert.equal(schema.title, 'MPW Cross-Platform Toolchain Inventory v1.0');
    assert.deepEqual(validateInventorySchema(scanToolchain(), schema), []);
  });

  test('assertToolchainInventory fails closed on a malformed inventory', () => {
    assert.throws(() => assertToolchainInventory({}), /failed schema validation/);
    assert.throws(
      () => assertToolchainInventory({ schemaVersion: 'nope' }),
      /missing required property "mode"/
    );
  });
});

describe('toolchain post-apply doctor verification (isolated CLI runs)', () => {
  function isolatedEnv() {
    const dir = mkdtempSync(join(tmpdir(), 'toolchain-verify-'));
    return {
      dir,
      env: { ...process.env, PATH: dir, HOME: dir }
    };
  }

  test('toolchain-configure --apply attaches doctor verification', async () => {
    const { dir, env } = isolatedEnv();
    try {
      const target = join(dir, 'target.env');
      writeFileSync(target, '');
      const { stdout } = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(stdout);
      assert.equal(output.applied, true);
      assert.equal(output.authorization.authorized, true);
      assert.equal(output.authorization.mode, 'single_user_local');
      assert.equal(output.verification.schemaVersion, 'toolchain-doctor/v1.0');
      assert.equal(typeof output.verification.healthy, 'boolean');
      assert.equal(typeof output.verification.summary.error, 'number');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('toolchain-configure without --apply attaches no verification', async () => {
    const { dir, env } = isolatedEnv();
    try {
      const target = join(dir, 'target.env');
      writeFileSync(target, '');
      const { stdout } = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(stdout);
      assert.equal(output.applied, false);
      assert.equal('verification' in output, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('toolchain-update --apply attaches doctor verification; dry-run does not', async () => {
    const applied = isolatedEnv();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--apply', '--json'],
        { env: applied.env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(stdout);
      assert.equal(output.dryRun, false);
      assert.equal(output.authorization.authorized, true);
      assert.equal(output.authorization.mode, 'single_user_local');
      assert.deepEqual(output.execution.results, []);
      assert.equal(output.verification.schemaVersion, 'toolchain-doctor/v1.0');
      assert.equal(output.verification.healthy, false);
    } finally {
      rmSync(applied.dir, { recursive: true, force: true });
    }

    const dry = isolatedEnv();
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--dry-run', '--json'],
        { env: dry.env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(stdout);
      assert.equal(output.dryRun, true);
      assert.equal('verification' in output, false);
      assert.equal('authorization' in output, false);
    } finally {
      rmSync(dry.dir, { recursive: true, force: true });
    }
  });

  test('denied actor fails closed (exit 4) before mutating configure or update', async () => {
    const { dir } = isolatedEnv();
    try {
      const stateDir = join(dir, 'state');
      bootstrapOperator({ operatorId: 'sunilkr', env: { SWARM_STATE_DIR: stateDir } });
      const deniedEnv = {
        ...process.env,
        PATH: dir,
        HOME: dir,
        SWARM_STATE_DIR: stateDir,
        SWARM_ACTOR_ID: 'stranger'
      };

      const target = join(dir, 'target.env');
      writeFileSync(target, '');
      await assert.rejects(
        execFileAsync(
          process.execPath,
          [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--json'],
          { env: deniedEnv, encoding: 'utf8', timeout: 60000 }
        ),
        (error) => {
          assert.equal(error.code, 4);
          const payload = JSON.parse(error.stdout);
          assert.equal(payload.ok, false);
          assert.equal(payload.actorId, 'stranger');
          assert.match(payload.error, /^auth_denied:/);
          return true;
        }
      );
      assert.equal(readFileSync(target, 'utf8'), '', 'denied configure must not mutate the target');

      await assert.rejects(
        execFileAsync(
          process.execPath,
          [UPDATE_CLI_PATH, '--apply', '--json'],
          { env: deniedEnv, encoding: 'utf8', timeout: 60000 }
        ),
        (error) => {
          assert.equal(error.code, 4);
          const payload = JSON.parse(error.stdout);
          assert.equal(payload.ok, false);
          assert.match(payload.error, /^auth_denied:/);
          return true;
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

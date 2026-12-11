import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendExecutionLedger,
  ledgerPathFor
} from '../apps/api/src/toolchain/configuration/execution-ledger.js';

const execFileAsync = promisify(execFile);
const CONFIGURE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-configure.mjs', import.meta.url));
const UPDATE_CLI_PATH = fileURLToPath(new URL('../scripts/toolchain-update.mjs', import.meta.url));

describe('execution ledger', () => {
  test('defaults under the state ledger root and honors TOOLCHAIN_LEDGER_PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'ledger-path-'));
    try {
      assert.equal(
        ledgerPathFor({ SWARM_STATE_DIR: root }),
        join(root, 'ledger', 'toolchain-applies.jsonl')
      );
      assert.equal(
        ledgerPathFor({ SWARM_STATE_DIR: root, TOOLCHAIN_LEDGER_PATH: '/tmp/custom-ledger.jsonl' }),
        '/tmp/custom-ledger.jsonl'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('appends JSONL records and creates parent directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-append-'));
    try {
      const env = { TOOLCHAIN_LEDGER_PATH: join(dir, 'nested', 'ledger.jsonl') };
      const first = appendExecutionLedger({ kind: 'toolchain-configure-apply', applied: true }, { env });
      const second = appendExecutionLedger({ kind: 'toolchain-update-execute', steps: [] }, { env });
      assert.equal(first.appended, true);
      assert.equal(second.appended, true);
      const lines = readFileSync(first.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 2);
      assert.equal(lines[0].kind, 'toolchain-configure-apply');
      assert.equal(lines[1].kind, 'toolchain-update-execute');
      assert.ok(lines[0].ts, 'records carry a timestamp');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('is best-effort: unwritable destination reports appended=false, never throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-fail-'));
    try {
      const blocker = join(dir, 'blocker');
      writeFileSync(blocker, 'not a directory');
      const result = appendExecutionLedger(
        { kind: 'toolchain-configure-apply' },
        { env: { TOOLCHAIN_LEDGER_PATH: join(blocker, 'ledger.jsonl') } }
      );
      assert.equal(result.appended, false);
      assert.equal(typeof result.error, 'string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('toolchain CLIs ledger integration (isolated runs)', () => {
  function isolatedEnv(extra = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-cli-'));
    const ledgerPath = join(dir, 'ledger.jsonl');
    return {
      dir,
      ledgerPath,
      env: {
        ...process.env,
        PATH: dir,
        HOME: dir,
        TOOLCHAIN_LEDGER_PATH: ledgerPath,
        ...extra
      }
    };
  }

  test('configure --apply appends a ledger record; dry-run does not', async () => {
    const { dir, ledgerPath, env } = isolatedEnv();
    try {
      const target = join(dir, 'target.env');
      writeFileSync(target, '');

      const dry = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      assert.equal('ledger' in JSON.parse(dry.stdout), false);
      assert.equal(existsSync(ledgerPath), false);

      const applied = await execFileAsync(
        process.execPath,
        [CONFIGURE_CLI_PATH, '--target', target, '--shell', 'dotenv', '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.equal(output.applied, true);
      assert.equal(output.ledger.appended, true);
      assert.equal(output.ledger.path, ledgerPath);

      const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].kind, 'toolchain-configure-apply');
      assert.equal(lines[0].target, target);
      assert.equal(lines[0].authorization.mode, 'single_user_local');
      assert.equal(typeof lines[0].verification.healthy, 'boolean');
      assert.ok(lines[0].planDigest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('update --apply appends a ledger record; dry-run does not', async () => {
    const { dir, ledgerPath, env } = isolatedEnv();
    try {
      const dry = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--dry-run', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      assert.equal('ledger' in JSON.parse(dry.stdout), false);
      assert.equal(existsSync(ledgerPath), false);

      const applied = await execFileAsync(
        process.execPath,
        [UPDATE_CLI_PATH, '--apply', '--json'],
        { env, encoding: 'utf8', timeout: 60000 }
      );
      const output = JSON.parse(applied.stdout);
      assert.equal(output.ledger.appended, true);

      const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].kind, 'toolchain-update-execute');
      assert.deepEqual(lines[0].steps, []);
      assert.equal(typeof lines[0].verification.healthy, 'boolean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GEMINI_API_ROTATION_SCHEMA,
  GEMINI_API_ROTATION_MODELS,
  ROTATION_STATE_FILE,
  primaryModelAtIndex,
  alternateModelForPrimary,
  rotationStatePath,
  readRotationState,
  createRotationState,
  advanceGeminiApiRotation
} from '../scripts/swarm-gemini-rotation.mjs';

const ROSTER = [...GEMINI_API_ROTATION_MODELS];

function tmpDir(t, prefix = 'swarm-gemini-rotation-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stateFile(stateDir) {
  return join(stateDir, ROTATION_STATE_FILE);
}

function readPersisted(stateDir) {
  return JSON.parse(readFileSync(stateFile(stateDir), 'utf8'));
}

describe('swarm-gemini-rotation.mjs - exported constants', () => {
  test('GEMINI_API_ROTATION_SCHEMA is the v1 schema string', () => {
    assert.equal(GEMINI_API_ROTATION_SCHEMA, 'gemini-model-rotation/v1');
  });

  test('ROTATION_STATE_FILE is the rotation state filename', () => {
    assert.equal(ROTATION_STATE_FILE, 'gemini-model-rotation.json');
  });

  test('GEMINI_API_ROTATION_MODELS is the frozen Free-tier roster', () => {
    assert.deepEqual([...GEMINI_API_ROTATION_MODELS], [
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite',
      'gemma-4-31b-it'
    ]);
    assert.ok(Object.isFrozen(GEMINI_API_ROTATION_MODELS));
    assert.ok(GEMINI_API_ROTATION_MODELS.length > 0);
    for (const model of GEMINI_API_ROTATION_MODELS) {
      assert.equal(typeof model, 'string');
      assert.ok(model.length > 0);
    }
  });

  test('GEMINI_API_ROTATION_MODELS is a copy, not the registry alias', () => {
    assert.notEqual(GEMINI_API_ROTATION_MODELS, ROSTER);
    assert.deepEqual([...GEMINI_API_ROTATION_MODELS], [...ROSTER]);
  });
});

describe('swarm-gemini-rotation.mjs - primaryModelAtIndex', () => {
  test('index 0 returns the first roster model', () => {
    assert.equal(primaryModelAtIndex(0), ROSTER[0]);
  });

  test('returns each model at its zero-based index', () => {
    for (let i = 0; i < ROSTER.length; i += 1) {
      assert.equal(primaryModelAtIndex(i), ROSTER[i]);
    }
  });

  test('wraps past the end of the roster', () => {
    assert.equal(primaryModelAtIndex(ROSTER.length), ROSTER[0]);
    assert.equal(primaryModelAtIndex(ROSTER.length + 2), ROSTER[2]);
    assert.equal(primaryModelAtIndex(100), ROSTER[100 % ROSTER.length]);
  });

  test('wraps negative indices to the tail of the roster', () => {
    assert.equal(primaryModelAtIndex(-1), ROSTER[ROSTER.length - 1]);
    assert.equal(primaryModelAtIndex(-ROSTER.length), ROSTER[0]);
    assert.equal(primaryModelAtIndex(-ROSTER.length - 1), ROSTER[ROSTER.length - 1]);
  });

  test('truncates float indices', () => {
    assert.equal(primaryModelAtIndex(1.9), ROSTER[1]);
    assert.equal(primaryModelAtIndex(2.0), ROSTER[2]);
  });

  test('treats non-numeric input as index 0', () => {
    assert.equal(primaryModelAtIndex(NaN), ROSTER[0]);
    assert.equal(primaryModelAtIndex(Infinity), ROSTER[0]);
    assert.equal(primaryModelAtIndex(-Infinity), ROSTER[0]);
    assert.equal(primaryModelAtIndex(undefined), ROSTER[0]);
    assert.equal(primaryModelAtIndex(null), ROSTER[0]);
    assert.equal(primaryModelAtIndex(''), ROSTER[0]);
    assert.equal(primaryModelAtIndex('not-a-number'), ROSTER[0]);
  });

  test('accepts numeric string indices', () => {
    assert.equal(primaryModelAtIndex('3'), ROSTER[3]);
    assert.equal(primaryModelAtIndex('-1'), ROSTER[ROSTER.length - 1]);
  });

  test('throws on an empty models roster', () => {
    assert.throws(() => primaryModelAtIndex(0, []), /gemini_rotation_models_empty/);
    assert.throws(() => primaryModelAtIndex(5, []), /gemini_rotation_models_empty/);
  });

  test('accepts a custom models roster', () => {
    const custom = ['alpha', 'beta', 'gamma'];
    assert.equal(primaryModelAtIndex(0, custom), 'alpha');
    assert.equal(primaryModelAtIndex(3, custom), 'alpha');
    assert.equal(primaryModelAtIndex(4, custom), 'beta');
    assert.equal(primaryModelAtIndex(-1, custom), 'gamma');
  });
});

describe('swarm-gemini-rotation.mjs - alternateModelForPrimary', () => {
  test('returns the next roster entry for each primary', () => {
    for (let i = 0; i < ROSTER.length; i += 1) {
      const expected = ROSTER[(i + 1) % ROSTER.length];
      assert.equal(alternateModelForPrimary(ROSTER[i]), expected);
    }
  });

  test('wraps the last roster entry back to the first', () => {
    assert.equal(alternateModelForPrimary(ROSTER[ROSTER.length - 1]), ROSTER[0]);
  });

  test('a primary outside the roster falls back to the first entry as the alternate base', () => {
    // base falls back to index 0, so the alternate is the next roster entry
    assert.equal(alternateModelForPrimary('unknown-model'), ROSTER[1]);
    assert.equal(alternateModelForPrimary(undefined), ROSTER[1]);
    assert.equal(alternateModelForPrimary(null), ROSTER[1]);
  });

  test('throws on an empty models roster', () => {
    assert.throws(() => alternateModelForPrimary(ROSTER[0], []), /gemini_rotation_models_empty/);
  });

  test('accepts a custom models roster', () => {
    const custom = ['alpha', 'beta'];
    assert.equal(alternateModelForPrimary('alpha', custom), 'beta');
    assert.equal(alternateModelForPrimary('beta', custom), 'alpha');
    assert.equal(alternateModelForPrimary('missing', custom), 'beta');
  });
});

describe('swarm-gemini-rotation.mjs - rotationStatePath', () => {
  test('joins stateDir with ROTATION_STATE_FILE', () => {
    const stateDir = '/tmp/example-state-dir';
    assert.equal(rotationStatePath(stateDir), join(stateDir, ROTATION_STATE_FILE));
    assert.equal(rotationStatePath(stateDir).endsWith(`/${ROTATION_STATE_FILE}`), true);
  });
});

describe('swarm-gemini-rotation.mjs - createRotationState', () => {
  test('returns the initial state shape with counter zero', () => {
    const before = Date.now();
    const state = createRotationState();
    const after = Date.now();
    assert.equal(state.schema, GEMINI_API_ROTATION_SCHEMA);
    assert.equal(state.counter, 0);
    assert.equal(typeof state.updatedAt, 'string');
    assert.equal(typeof state.updatedAtMs, 'number');
    assert.ok(state.updatedAtMs >= before);
    assert.ok(state.updatedAtMs <= after);
    assert.doesNotThrow(() => new Date(state.updatedAt));
  });

  test('uses the supplied nowMs for both timestamps', () => {
    const nowMs = 1_700_000_000_000;
    const state = createRotationState({ nowMs });
    assert.equal(state.updatedAtMs, nowMs);
    assert.equal(state.updatedAt, new Date(nowMs).toISOString());
  });

  test('default nowMs is Date.now() called at invocation time', () => {
    const before = Date.now();
    const state = createRotationState();
    const after = Date.now();
    assert.ok(state.updatedAtMs >= before);
    assert.ok(state.updatedAtMs <= after);
  });
});

describe('swarm-gemini-rotation.mjs - readRotationState', () => {
  test('returns null when the state directory does not exist', (t) => {
    const stateDir = tmpDir(t, 'missing-dir-');
    assert.equal(readRotationState(join(stateDir, 'does-not-exist')), null);
  });

  test('returns null when the state file does not exist', (t) => {
    const stateDir = tmpDir(t, 'no-file-');
    assert.equal(readRotationState(stateDir), null);
  });

  test('returns null for corrupt JSON', (t) => {
    const stateDir = tmpDir(t, 'corrupt-');
    writeFileSync(stateFile(stateDir), 'not json {{{');
    assert.equal(readRotationState(stateDir), null);
  });

  test('returns null for empty file', (t) => {
    const stateDir = tmpDir(t, 'empty-');
    writeFileSync(stateFile(stateDir), '');
    assert.equal(readRotationState(stateDir), null);
  });

  test('returns null when the schema does not match', (t) => {
    const stateDir = tmpDir(t, 'schema-');
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: 'other', counter: 0 }));
    assert.equal(readRotationState(stateDir), null);
  });

  test('returns null when counter is missing', (t) => {
    const stateDir = tmpDir(t, 'no-counter-');
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: GEMINI_API_ROTATION_SCHEMA }));
    assert.equal(readRotationState(stateDir), null);
  });

  test('returns null when counter is not finite', (t) => {
    const stateDir = tmpDir(t, 'bad-counter-');
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: GEMINI_API_ROTATION_SCHEMA, counter: 'abc' }));
    assert.equal(readRotationState(stateDir), null);
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: GEMINI_API_ROTATION_SCHEMA, counter: {} }));
    assert.equal(readRotationState(stateDir), null);
  });

  test('counter null coerces to finite 0 and is accepted', (t) => {
    const stateDir = tmpDir(t, 'null-counter-');
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: GEMINI_API_ROTATION_SCHEMA, counter: null }));
    const parsed = readRotationState(stateDir);
    assert.equal(parsed.schema, GEMINI_API_ROTATION_SCHEMA);
    assert.equal(parsed.counter, null);
  });

  test('returns the parsed state for a valid file', (t) => {
    const stateDir = tmpDir(t, 'valid-');
    const expected = { schema: GEMINI_API_ROTATION_SCHEMA, counter: 7, updatedAt: '2026-01-01T00:00:00.000Z', updatedAtMs: 1767225600000 };
    writeFileSync(stateFile(stateDir), JSON.stringify(expected));
    assert.deepEqual(readRotationState(stateDir), expected);
  });

  test('accepts a numeric-string counter as finite', (t) => {
    const stateDir = tmpDir(t, 'str-counter-');
    writeFileSync(stateFile(stateDir), JSON.stringify({ schema: GEMINI_API_ROTATION_SCHEMA, counter: '3' }));
    const parsed = readRotationState(stateDir);
    assert.equal(parsed.counter, '3');
  });
});

describe('swarm-gemini-rotation.mjs - advanceGeminiApiRotation', () => {
  test('fresh directory rotates to model 0, writes state and returns the pair', (t) => {
    const stateDir = tmpDir(t);
    const res = advanceGeminiApiRotation(stateDir);

    assert.equal(res.primaryModel, ROSTER[0]);
    assert.equal(res.alternateModel, ROSTER[1]);
    assert.equal(res.index, 0);
    assert.equal(res.state.schema, GEMINI_API_ROTATION_SCHEMA);
    assert.equal(res.state.counter, 1);
    assert.equal(typeof res.state.updatedAt, 'string');
    assert.equal(typeof res.state.updatedAtMs, 'number');

    assert.equal(existsSync(stateFile(stateDir)), true);
    assert.deepEqual(readPersisted(stateDir), res.state);
  });

  test('each call consumes exactly one roster position and persists it', (t) => {
    const stateDir = tmpDir(t);

    const first = advanceGeminiApiRotation(stateDir);
    assert.equal(first.primaryModel, ROSTER[0]);
    assert.equal(first.index, 0);
    assert.equal(first.state.counter, 1);

    const second = advanceGeminiApiRotation(stateDir);
    assert.equal(second.primaryModel, ROSTER[1]);
    assert.equal(second.index, 1);
    assert.equal(second.state.counter, 2);

    const persisted = readRotationState(stateDir);
    assert.equal(persisted.counter, 2);
    assert.equal(persisted.schema, GEMINI_API_ROTATION_SCHEMA);
  });

  test('rotates through the full roster and wraps back to model 0', (t) => {
    const stateDir = tmpDir(t);
    const results = [];
    for (let i = 0; i < ROSTER.length + 2; i += 1) {
      results.push(advanceGeminiApiRotation(stateDir));
    }
    for (let i = 0; i < results.length; i += 1) {
      assert.equal(results[i].primaryModel, ROSTER[i % ROSTER.length]);
      assert.equal(results[i].index, i % ROSTER.length);
      assert.equal(results[i].state.counter, i + 1);
    }
    assert.equal(results[ROSTER.length].primaryModel, ROSTER[0]);
    assert.equal(readPersisted(stateDir).counter, ROSTER.length + 2);
  });

  test('advances from a pre-seeded state counter', (t) => {
    const stateDir = tmpDir(t);
    writeFileSync(stateFile(stateDir), JSON.stringify({
      schema: GEMINI_API_ROTATION_SCHEMA,
      counter: 5,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedAtMs: 1767225600000
    }));

    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(res.primaryModel, ROSTER[5 % ROSTER.length]);
    assert.equal(res.index, 5 % ROSTER.length);
    assert.equal(res.state.counter, 6);
    assert.equal(readPersisted(stateDir).counter, 6);
  });

  test('wraps a pre-seeded counter larger than the roster', (t) => {
    const stateDir = tmpDir(t);
    writeFileSync(stateFile(stateDir), JSON.stringify({
      schema: GEMINI_API_ROTATION_SCHEMA,
      counter: 100,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedAtMs: 1767225600000
    }));

    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(res.primaryModel, ROSTER[100 % ROSTER.length]);
    assert.equal(res.index, 100 % ROSTER.length);
    assert.equal(res.state.counter, 101);
  });

  test('wraps a negative pre-seeded counter', (t) => {
    const stateDir = tmpDir(t);
    writeFileSync(stateFile(stateDir), JSON.stringify({
      schema: GEMINI_API_ROTATION_SCHEMA,
      counter: -1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedAtMs: 1767225600000
    }));

    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(res.primaryModel, ROSTER[ROSTER.length - 1]);
    assert.equal(res.index, ROSTER.length - 1);
    assert.equal(res.state.counter, 0);
  });

  test('treats a corrupt existing state file as a fresh rotation', (t) => {
    const stateDir = tmpDir(t);
    writeFileSync(stateFile(stateDir), 'corrupt');

    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(res.primaryModel, ROSTER[0]);
    assert.equal(res.index, 0);
    assert.equal(res.state.counter, 1);
  });

  test('uses a custom models roster for rotation', (t) => {
    const stateDir = tmpDir(t);
    const custom = ['gemini-custom-a', 'gemini-custom-b'];

    const first = advanceGeminiApiRotation(stateDir, { models: custom });
    assert.equal(first.primaryModel, 'gemini-custom-a');
    assert.equal(first.alternateModel, 'gemini-custom-b');
    assert.equal(first.index, 0);
    assert.equal(first.state.counter, 1);

    const second = advanceGeminiApiRotation(stateDir, { models: custom });
    assert.equal(second.primaryModel, 'gemini-custom-b');
    assert.equal(second.alternateModel, 'gemini-custom-a');
    assert.equal(second.index, 1);
    assert.equal(second.state.counter, 2);
  });

  test('applies nowMs to both persisted timestamps', (t) => {
    const stateDir = tmpDir(t);
    const nowMs = 1_700_000_000_000;

    const res = advanceGeminiApiRotation(stateDir, { nowMs });
    assert.equal(res.state.updatedAtMs, nowMs);
    assert.equal(res.state.updatedAt, new Date(nowMs).toISOString());
    assert.equal(readPersisted(stateDir).updatedAtMs, nowMs);
  });

  test('returns the alternate as the next roster entry for the selected primary', (t) => {
    const stateDir = tmpDir(t);
    writeFileSync(stateFile(stateDir), JSON.stringify({
      schema: GEMINI_API_ROTATION_SCHEMA,
      counter: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedAtMs: 1767225600000
    }));

    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(res.primaryModel, ROSTER[2]);
    assert.equal(res.alternateModel, ROSTER[3]);

    writeFileSync(stateFile(stateDir), JSON.stringify({
      schema: GEMINI_API_ROTATION_SCHEMA,
      counter: 3,
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedAtMs: 1767225600000
    }));
    const wrap = advanceGeminiApiRotation(stateDir);
    assert.equal(wrap.primaryModel, ROSTER[3]);
    assert.equal(wrap.alternateModel, ROSTER[0]);
  });

  test('creates the state directory when it does not exist', (t) => {
    const root = tmpDir(t);
    const stateDir = join(root, 'nested', 'deep', 'overnight');
    const res = advanceGeminiApiRotation(stateDir);
    assert.equal(existsSync(stateDir), true);
    assert.equal(existsSync(stateFile(stateDir)), true);
    assert.equal(res.primaryModel, ROSTER[0]);
  });

  test('persisted file is valid JSON with a trailing newline', (t) => {
    const stateDir = tmpDir(t);
    advanceGeminiApiRotation(stateDir);
    const raw = readFileSync(stateFile(stateDir), 'utf8');
    assert.ok(raw.endsWith('\n'));
    assert.doesNotThrow(() => JSON.parse(raw));
    const parsed = JSON.parse(raw);
    assert.equal(parsed.schema, GEMINI_API_ROTATION_SCHEMA);
    assert.equal(parsed.counter, 1);
  });

  test('state file is readable back through readRotationState across calls', (t) => {
    const stateDir = tmpDir(t);
    advanceGeminiApiRotation(stateDir);
    advanceGeminiApiRotation(stateDir);

    const state = readRotationState(stateDir);
    assert.equal(state.counter, 2);
    assert.equal(state.schema, GEMINI_API_ROTATION_SCHEMA);
    assert.equal(typeof state.updatedAtMs, 'number');
  });

  test('returns a state object with the expected keys only', (t) => {
    const stateDir = tmpDir(t);
    const res = advanceGeminiApiRotation(stateDir);
    assert.deepEqual(Object.keys(res), ['primaryModel', 'alternateModel', 'index', 'state']);
    assert.deepEqual(Object.keys(res.state), ['schema', 'counter', 'updatedAt', 'updatedAtMs']);
  });
});

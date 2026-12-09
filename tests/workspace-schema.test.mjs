import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSchema, readJson, validateSchema } from '../scripts/workspace-schema.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

const validDocument = {
  name: 'worker-1',
  retries: 3,
  ratio: 1.5,
  tags: ['a', 'b'],
  mode: 'fast',
};

const documentSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'retries', 'tags'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 20, pattern: '^[a-z][a-z0-9-]*$' },
    retries: { type: 'integer', minimum: 0, maximum: 5 },
    ratio: { type: 'number' },
    tags: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      minItems: 1,
      maxItems: 3,
      uniqueItems: true,
    },
    mode: { type: ['string', 'null'], enum: ['fast', 'safe', null] },
  },
};

function makeDescriptor() {
  return {
    schemaVersion: 1,
    repoId: 'multi-project-workspace',
    role: 'core',
    defaultBranch: 'main',
    observedBranch: 'main',
    contractVersion: '1.0',
    runtime: { kind: 'node', node: '22' },
    dependencyInstall: {
      policy: 'no-package-manifest',
      manager: 'none',
      lockfile: null,
      frozen: true,
      command: 'echo "no install"',
    },
    verification: {
      targets: {
        'verify:unit': 'node --test tests/workspace-schema.test.mjs',
        'verify:contract': 'node scripts/workspace-federation.mjs validate',
        'verify:readiness': 'node scripts/workspace-verify.mjs readiness',
      },
    },
    governance: { file: null, status: 'deferred-priority-2' },
    capabilityMetadata: {
      authority: 'descriptive-only',
      executionAuthority: false,
      supportedModels: [],
      declaredLanes: [],
      liveProviderExecution: 'requires-separate-authorization',
      liveSwarmDispatch: 'requires-separate-authorization',
      localOnlyCompatibility: 'not-assessed',
    },
    provenance: {
      emits: true,
      fields: ['repo', 'commitSha', 'contractVersion', 'supportedModels'],
      authority: 'descriptive-only',
    },
    portabilityFiles: ['workspace-repo.json'],
  };
}

describe('workspace-schema validation', () => {
  test('accepts a valid nested document with type, enum, and collection constraints', () => {
    assert.deepEqual(validateSchema(validDocument, documentSchema), []);
  });

  test('collects every violation with a JSON path in the error message', () => {
    const errors = validateSchema(
      { name: '', retries: 9, ratio: 'fast', tags: ['a', 'a'], mode: 'bad', extra: true },
      documentSchema,
    );

    assert.ok(errors.some((error) => error === '$.name: shorter than minLength'));
    assert.ok(errors.some((error) => error === '$.retries: above maximum'));
    assert.ok(errors.some((error) => error === '$.ratio: expected type number'));
    assert.ok(errors.some((error) => error === '$.tags: items must be unique'));
    assert.ok(errors.some((error) => error === '$.mode: value is not in the allowed enum'));
    assert.ok(errors.some((error) => error === '$: unexpected property extra'));
  });

  test('applies union types and distinguishes integer from number', () => {
    const idSchema = { type: ['string', 'integer'] };
    assert.deepEqual(validateSchema(42, idSchema), []);
    assert.deepEqual(validateSchema('42', idSchema), []);
    assert.deepEqual(validateSchema(42.5, idSchema), ['$: expected type string|integer']);

    assert.deepEqual(validateSchema(42, { type: 'number' }), []);
    assert.deepEqual(validateSchema(42.5, { type: 'integer' }), ['$: expected type integer']);

    const itemsSchema = { type: 'array', items: { type: 'integer' } };
    assert.deepEqual(validateSchema([], itemsSchema), []);
    assert.deepEqual(validateSchema([1, 'two'], itemsSchema), ['$[1]: expected type integer']);

    assert.deepEqual(validateSchema({ a: 1 }, { type: 'object', properties: { a: { type: 'number' } } }), []);
    assert.deepEqual(validateSchema([1], { type: 'object' }), ['$: expected type object']);

    assert.deepEqual(validateSchema(null, { type: 'null' }), []);
    assert.deepEqual(validateSchema(undefined, { type: 'null' }), ['$: expected type null']);
  });

  test('enforces const and enum', () => {
    const schema = {
      type: 'object',
      required: ['contractVersion', 'operation'],
      properties: {
        contractVersion: { const: '1.0' },
        operation: { enum: ['create', 'read', 'delete'] },
      },
    };

    assert.deepEqual(validateSchema({ contractVersion: '1.0', operation: 'read' }, schema), []);
    const errors = validateSchema({ contractVersion: 1, operation: 'patch' }, schema);
    assert.ok(errors.some((error) => error === '$.contractVersion: expected constant "1.0"'));
    assert.ok(errors.some((error) => error === '$.operation: value is not in the allowed enum'));
  });

  test('enforces string and number bounds', () => {
    const schema = {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 2, maxLength: 4, pattern: '^[a-z]+$' },
        count: { type: 'number', minimum: 1, maximum: 10 },
      },
    };

    assert.ok(validateSchema({ text: 'a', count: 1 }, schema).includes('$.text: shorter than minLength'));
    assert.ok(validateSchema({ text: 'abcde', count: 1 }, schema).includes('$.text: longer than maxLength'));
    assert.ok(validateSchema({ text: 'ab1', count: 1 }, schema).includes('$.text: does not match required pattern'));
    assert.ok(validateSchema({ text: 'ab', count: 0 }, schema).includes('$.count: below minimum'));
    assert.ok(validateSchema({ text: 'ab', count: 11 }, schema).includes('$.count: above maximum'));
  });

  test('enforces array cardinality, uniqueness, and item schemas', () => {
    const schema = {
      type: 'array',
      minItems: 2,
      maxItems: 3,
      uniqueItems: true,
      items: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { id: { type: 'integer' } },
      },
    };

    assert.ok(validateSchema([], schema).includes('$: fewer than minItems'));
    assert.ok(validateSchema([{ id: 1 }], schema).includes('$: fewer than minItems'));
    assert.ok(validateSchema([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], schema).includes('$: more than maxItems'));
    assert.ok(validateSchema([{ id: 1 }, { id: 1 }], schema).includes('$: items must be unique'));
    assert.ok(validateSchema([{ id: '1' }], schema).includes('$[0].id: expected type integer'));
    assert.ok(validateSchema([{ id: 1, extra: true }], schema).includes('$[0]: unexpected property extra'));
  });

  test('treats additionalProperties as opt-in strictness and skips absent optional properties', () => {
    const lenient = { type: 'object', properties: { a: { type: 'string' } } };
    assert.deepEqual(validateSchema({ a: 'x', b: 1 }, lenient), []);

    const strict = { ...lenient, additionalProperties: false };
    assert.ok(validateSchema({ a: 'x', b: 1 }, strict).includes('$: unexpected property b'));
    assert.deepEqual(validateSchema({ a: 'x' }, strict), []);

    const required = { ...lenient, required: ['a', 'b'] };
    assert.ok(validateSchema({ a: 'x' }, required).includes('$: missing required property b'));
  });

  test('assertSchema returns true for valid input and throws a labelled error otherwise', () => {
    const schema = { type: 'object', properties: { count: { type: 'integer' } } };

    assert.equal(assertSchema({ count: 1 }, schema, 'counts'), true);
    assert.throws(
      () => assertSchema({ count: 'one' }, schema, 'counts'),
      /counts schema errors:\n\$\.count: expected type integer/,
    );
  });

  test('readJson parses JSON and surfaces missing or malformed files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-schema-read-'));
    try {
      const path = join(dir, 'doc.json');
      writeFileSync(path, '{ "a": 1, "nested": [true] }\n', 'utf8');
      assert.deepEqual(readJson(path), { a: 1, nested: [true] });

      writeFileSync(path, '{ not json', 'utf8');
      assert.throws(() => readJson(path), SyntaxError);
      assert.throws(() => readJson(join(dir, 'missing.json')), /ENOENT/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workspace-schema via preflight CLI', () => {
  test('accepts a schema-valid descriptor and rejects a schema-invalid one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-schema-cli-'));
    try {
      execFileSync('git', ['init', '-q', dir]);
      writeFileSync(join(dir, 'workspace-repo.json'), JSON.stringify(makeDescriptor(), null, 2));
      writeFileSync(join(dir, 'README.md'), 'Portable fixture.\n');
      execFileSync('git', ['-C', dir, 'add', '.']);
      execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);

      const args = ['scripts/workspace-subtree.mjs', 'preflight', '--repo', dir, '--descriptor', 'workspace-repo.json'];
      const valid = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
      assert.equal(valid.status, 0, valid.stderr || valid.stdout);
      const validReport = JSON.parse(valid.stdout);
      assert.equal(validReport.valid, true);
      assert.equal(validReport.checks.descriptorSchema, true);
      assert.equal(validReport.checks.manifestRegistration, true);
      assert.equal(validReport.checks.subtreeMutationExecuted, false);

      const invalidDescriptor = makeDescriptor();
      delete invalidDescriptor.contractVersion;
      writeFileSync(join(dir, 'workspace-repo.json'), JSON.stringify(invalidDescriptor, null, 2));
      execFileSync('git', ['-C', dir, 'add', '.']);
      execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'invalidate']);

      const invalid = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
      assert.notEqual(invalid.status, 0);
      const invalidReport = JSON.parse(invalid.stdout);
      assert.equal(invalidReport.valid, false);
      assert.equal(invalidReport.checks.descriptorSchema, false);
      assert.ok(invalidReport.errors.some((error) => error.includes('missing required property contractVersion')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
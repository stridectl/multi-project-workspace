import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonical,
  stringify,
  redact,
  digest,
  buildPack,
  validatePack,
  runContext,
} from '../scripts/swarm-context.mjs';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmpRoot = () => mkdtempSync(join(tmpdir(), 'swarm-context-test-'));
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });

const basePack = {
  project: { id: 'proj-1', name: 'Multi-Project Workspace' },
  task: {
    id: 42,
    title: 'Implement DB migration',
    status: 'in_progress',
    scope: ['db', 'migrations'],
    authority: {
      implementation_authorized: true,
      allowed_paths: ['/scripts'],
      prohibited_actions: ['force_push'],
    },
  },
  context: {
    summary: 'Add swarm context pack tests',
    decisions: ['use temp dirs'],
    blockers: [],
    evidence: [],
    next_action: 'run node --test',
  },
  provenance: [{ actor: 'implementer', at: '2026-12-09T00:00:00Z' }],
  integrity: { algorithm: 'sha256', sha256: '' },
};

describe('swarm-context', () => {
  test('canonical sorts object keys recursively and maps arrays', () => {
    const input = { b: 1, a: { d: 4, c: 3 }, z: [2, { y: 2, x: 1 }] };
    const result = canonical(input);
    assert.deepEqual(result, {
      a: { c: 3, d: 4 },
      b: 1,
      z: [2, { x: 1, y: 2 }],
    });
    assert.notEqual(result, input);
  });

  test('stringify is deterministic regardless of input key order', () => {
    const a = stringify({ b: 2, a: 1 });
    const b = stringify({ a: 1, b: 2 });
    assert.equal(a, b);
    assert.equal(a, '{"a":1,"b":2}');
  });

  test('redact removes secret-named keys and redacts token strings', () => {
    const input = {
      api_key: 'sk-1234567890abcdef',
      normal: 'keep me',
      nested: { Authorization: 'Bearer token123', value: 'sk-99999999999999 visible' },
      list: ['plain', { secret: 'hidden' }],
    };
    const result = redact(input);
    assert.equal(result.api_key, undefined);
    assert.equal(result.normal, 'keep me');
    assert.equal(result.nested.Authorization, undefined);
    assert.equal(result.nested.value, '[REDACTED] visible');
    assert.deepEqual(result.list, ['plain', {}]);
  });

  test('digest returns stable 64-char hex and ignores integrity field', () => {
    const d1 = digest(basePack);
    const d2 = digest({ ...basePack, integrity: { algorithm: 'sha256', sha256: 'deadbeef' } });
    assert.match(d1, /^[a-f0-9]{64}$/);
    assert.equal(d1, d2);
  });

  test('buildPack creates valid pack with auto ids and matching sha256', () => {
    const pack = buildPack(basePack);
    assert.ok(pack.pack_id && pack.pack_id.length > 0);
    assert.ok(pack.created_at && pack.created_at.endsWith('Z'));
    assert.equal(pack.schema_version, '1.0.0');
    assert.match(pack.integrity.sha256, /^[a-f0-9]{64}$/);
    assert.equal(pack.integrity.sha256, digest(pack));
    validatePack(pack);
  });

  test('validatePack throws on schema violation and digest mismatch', () => {
    assert.throws(() => validatePack({}), { code: 'context_schema_invalid' });
    const bad = buildPack(basePack);
    bad.integrity.sha256 = '0'.repeat(64);
    assert.throws(() => validatePack(bad), { message: 'context_digest_mismatch' });
  });

  test('runContext build writes a valid pack to a temp dir', (t) => {
    const dir = tmpRoot();
    try {
      const input = join(dir, 'input.json');
      writeFileSync(input, JSON.stringify(basePack), 'utf8');
      const result = runContext(['build', '--input', 'input.json', '--output', 'out/pack.json'], dir);
      assert.equal(result.valid, true);
      assert.match(result.sha256, /^[a-f0-9]{64}$/);
      const written = JSON.parse(readFileSync(join(dir, 'out/pack.json'), 'utf8'));
      validatePack(written);
      assert.equal(written.integrity.sha256, result.sha256);
    } finally {
      cleanup(dir);
    }
  });

  test('runContext validate accepts a valid pack and rejects a tampered one', (t) => {
    const dir = tmpRoot();
    try {
      const pack = buildPack(basePack);
      writeFileSync(join(dir, 'pack.json'), JSON.stringify(pack), 'utf8');
      const ok = runContext(['validate', 'pack.json'], dir);
      assert.equal(ok.valid, true);

      const tampered = { ...pack, integrity: { ...pack.integrity, sha256: 'f'.repeat(64) } };
      writeFileSync(join(dir, 'bad.json'), JSON.stringify(tampered), 'utf8');
      assert.throws(() => runContext(['validate', 'bad.json'], dir), /context_digest_mismatch/);
    } finally {
      cleanup(dir);
    }
  });

  test('runContext export/import copies the pack to output', (t) => {
    const dir = tmpRoot();
    try {
      const pack = buildPack(basePack);
      writeFileSync(join(dir, 'pack.json'), JSON.stringify(pack), 'utf8');
      const exported = runContext(['export', 'pack.json', '--output', 'copy.json'], dir);
      assert.equal(exported.metadata_only, true);
      assert.equal(exported.operation, 'export');
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'copy.json'), 'utf8')), pack);
    } finally {
      cleanup(dir);
    }
  });

  test('runContext build rejects overwrite without --overwrite', (t) => {
    const dir = tmpRoot();
    try {
      const pack = buildPack(basePack);
      writeFileSync(join(dir, 'out.json'), JSON.stringify(pack), 'utf8');
      writeFileSync(join(dir, 'input.json'), JSON.stringify(basePack), 'utf8');
      assert.throws(() => runContext(['build', '--input', 'input.json', '--output', 'out.json'], dir), /context_target_exists/);
      const result = runContext(['build', '--input', 'input.json', '--output', 'out.json', '--overwrite'], dir);
      assert.equal(result.valid, true);
    } finally {
      cleanup(dir);
    }
  });
});

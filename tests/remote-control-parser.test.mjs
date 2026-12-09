import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { createPrivateKey, createPublicKey, sign, generateKeyPairSync } from 'node:crypto';
import { canonicalize, signingInput, parseDirectives } from '../scripts/remote-control-parser.mjs';

// Generate test Ed25519 key pair
const keyPair = generateKeyPairSync('ed25519');
const privateKeyPem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicKeyPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' });

// Helper to create a valid directive
function createDirective(overrides = {}) {
  const now = Date.now();
  const issuedAt = new Date(now - 1000).toISOString();
  const expiresAt = new Date(now + 3600 * 1000).toISOString();
  
  const base = {
    v: 1,
    id: `dir-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'pause',
    issuedAt,
    expiresAt,
    issuer: 'test-issuer',
    payload: { reason: 'test reason' },
    ...overrides
  };
  
  // Sign the directive
  const { sig: _sig, ...rest } = base;
  const canonical = canonicalize(rest);
  const signature = sign(null, Buffer.from(canonical, 'utf8'), privateKeyPem).toString('hex');
  
  return { ...base, sig: signature };
}

// Helper to create directive with specific payload type
function createDirectiveWithPayload(type, payload, overrides = {}) {
  return createDirective({ type, payload, ...overrides });
}

describe('canonicalize', () => {
  it('handles primitives', () => {
    assert.strictEqual(canonicalize(null), 'null');
    assert.strictEqual(canonicalize(true), 'true');
    assert.strictEqual(canonicalize(false), 'false');
    assert.strictEqual(canonicalize(42), '42');
    assert.strictEqual(canonicalize(3.14), '3.14');
    assert.strictEqual(canonicalize('hello'), '"hello"');
    assert.strictEqual(canonicalize(''), '""');
  });

  it('handles arrays', () => {
    assert.strictEqual(canonicalize([]), '[]');
    assert.strictEqual(canonicalize([1, 2, 3]), '[1,2,3]');
    assert.strictEqual(canonicalize(['a', 'b']), '["a","b"]');
    assert.strictEqual(canonicalize([null, true, 'x']), '[null,true,"x"]');
  });

  it('handles nested arrays', () => {
    assert.strictEqual(canonicalize([[1, 2], [3, 4]]), '[[1,2],[3,4]]');
    assert.strictEqual(canonicalize([['a'], ['b', 'c']]), '[["a"],["b","c"]]');
  });

  it('handles objects with sorted keys', () => {
    assert.strictEqual(canonicalize({}), '{}');
    assert.strictEqual(canonicalize({ a: 1, b: 2 }), '{"a":1,"b":2}');
    assert.strictEqual(canonicalize({ b: 2, a: 1 }), '{"a":1,"b":2}'); // sorted
    assert.strictEqual(canonicalize({ z: 1, a: 2, m: 3 }), '{"a":2,"m":3,"z":1}');
  });

  it('handles nested objects', () => {
    assert.strictEqual(canonicalize({ a: { b: 1, c: 2 } }), '{"a":{"b":1,"c":2}}');
    assert.strictEqual(canonicalize({ a: { c: 2, b: 1 } }), '{"a":{"b":1,"c":2}}'); // sorted
  });

  it('handles mixed nested structures', () => {
    assert.strictEqual(
      canonicalize({ arr: [1, { x: 2, y: 3 }], obj: { a: [4, 5] } }),
      '{"arr":[1,{"x":2,"y":3}],"obj":{"a":[4,5]}}'
    );
  });

  it('handles special values', () => {
    assert.strictEqual(canonicalize({ empty: '', zero: 0, false: false }), '{"empty":"","false":false,"zero":0}');
    assert.strictEqual(canonicalize({ unicode: '🎉' }), '{"unicode":"🎉"}');
  });
});

describe('signingInput', () => {
  it('excludes sig field from canonicalization', () => {
    const directive = {
      v: 1,
      id: 'test-1',
      type: 'pause',
      issuedAt: '2024-01-01T00:00:00.000Z',
      expiresAt: '2024-01-01T01:00:00.000Z',
      issuer: 'test',
      sig: 'deadbeef',
      payload: { reason: 'test' }
    };
    
    const input = signingInput(directive);
    const str = input.toString('utf8');
    
    // Should not contain sig
    assert(!str.includes('sig'));
    assert(!str.includes('deadbeef'));
    
    // Should contain other fields
    assert(str.includes('v'));
    assert(str.includes('test-1'));
    assert(str.includes('pause'));
    assert(str.includes('test'));
    assert(str.includes('reason'));
  });

  it('produces deterministic output for same directive', () => {
    const directive = {
      v: 1,
      id: 'test-1',
      type: 'pause',
      issuedAt: '2024-01-01T00:00:00.000Z',
      expiresAt: '2024-01-01T01:00:00.000Z',
      issuer: 'test',
      payload: { reason: 'test' }
    };
    
    const input1 = signingInput(directive);
    const input2 = signingInput(directive);
    
    assert.deepStrictEqual(input1, input2);
  });
});

describe('parseDirectives', () => {
  const allowlist = {
    'test-issuer': { publicKey: publicKeyPem }
  };

  const baseOptions = {
    now: Date.now(),
    allowlist,
    seenIds: []
  };

  describe('valid directives', () => {
    it('accepts valid pause directive', () => {
      const dir = createDirective({ type: 'pause', payload: { reason: 'maintenance' } });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      assert.strictEqual(result.rejected.length, 0);
      assert.strictEqual(result.accepted[0].type, 'pause');
      assert.strictEqual(result.accepted[0].payload.reason, 'maintenance');
      assert.strictEqual(result.degraded, false);
    });

    it('accepts valid resume directive', () => {
      const dir = createDirective({ type: 'resume', payload: { reason: 'resumed' } });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      assert.strictEqual(result.accepted[0].type, 'resume');
    });

    it('accepts valid verdict directive', () => {
      const dir = createDirectiveWithPayload('verdict', {
        caseId: 'CASE-123',
        decision: 'approve',
        note: 'looks good'
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      assert.strictEqual(result.accepted[0].type, 'verdict');
      assert.strictEqual(result.accepted[0].payload.caseId, 'CASE-123');
      assert.strictEqual(result.accepted[0].payload.decision, 'approve');
    });

    it('accepts valid authorize_j3 directive', () => {
      const dir = createDirectiveWithPayload('authorize_j3', {
        target: 'https://example.com/script.sh',
        sha256: 'a'.repeat(64),
        scope: 'deploy'
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      assert.strictEqual(result.accepted[0].type, 'authorize_j3');
      assert.strictEqual(result.accepted[0].payload.sha256, 'a'.repeat(64));
    });

    it('sorts accepted directives by issuedAt', () => {
      const now = Date.now();
      const dir1 = createDirective({ id: '1', issuedAt: new Date(now + 2000).toISOString() });
      const dir2 = createDirective({ id: '2', issuedAt: new Date(now + 1000).toISOString() });
      const dir3 = createDirective({ id: '3', issuedAt: new Date(now + 3000).toISOString() });
      
      const result = parseDirectives([
        { raw: JSON.stringify(dir1), source: 's1' },
        { raw: JSON.stringify(dir2), source: 's2' },
        { raw: JSON.stringify(dir3), source: 's3' }
      ], { ...baseOptions, now });
      
      assert.strictEqual(result.accepted[0].id, '2');
      assert.strictEqual(result.accepted[1].id, '1');
      assert.strictEqual(result.accepted[2].id, '3');
    });

    it('preserves source field in accepted directives', () => {
      const dir = createDirective({});
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'custom-source' }], baseOptions);
      
      assert.strictEqual(result.accepted[0].source, 'custom-source');
    });

    it('handles multiple valid directives', () => {
      const dirs = [
        createDirective({ type: 'pause', id: '1' }),
        createDirective({ type: 'resume', id: '2' }),
        createDirective({ type: 'verdict', id: '3', payload: { caseId: 'CASE-1', decision: 'reject' } })
      ];
      
      const result = parseDirectives(dirs.map(d => ({ raw: JSON.stringify(d), source: 's' })), baseOptions);
      
      assert.strictEqual(result.accepted.length, 3);
      assert.strictEqual(result.rejected.length, 0);
    });
  });

  describe('missing or empty allowlist', () => {
    it('rejects all when allowlist is missing', () => {
      const dir = createDirective({});
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, allowlist: undefined });
      
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'missing_allowlist');
      assert.strictEqual(result.degraded, true);
    });

    it('rejects all when allowlist is empty', () => {
      const dir = createDirective({});
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, allowlist: {} });
      
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'missing_allowlist');
      assert.strictEqual(result.degraded, true);
    });
  });

  describe('invalid issuer', () => {
    it('rejects unknown issuer', () => {
      const dir = createDirective({ issuer: 'unknown-issuer' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'unknown_issuer');
    });

    it('rejects issuer without publicKey', () => {
      const allowlist = { 'test-issuer': {} };
      const dir = createDirective({ issuer: 'test-issuer' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, allowlist });
      
      assert.strictEqual(result.rejected[0].reason, 'unknown_issuer');
    });
  });

  describe('invalid signature', () => {
    it('rejects bad signature', () => {
      const dir = createDirective({});
      // Tamper with signature
      const tampered = { ...dir, sig: 'b'.repeat(128) };
      const result = parseDirectives([{ raw: JSON.stringify(tampered), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.rejected[0].reason, 'bad_signature');
    });

    it('rejects signature with wrong key', () => {
      const otherKeyPair = generateKeyPairSync('ed25519');
      const otherPublicKey = otherKeyPair.publicKey.export({ type: 'spki', format: 'pem' });
      
      const allowlist = { 'test-issuer': { publicKey: otherPublicKey } };
      const dir = createDirective({});
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, allowlist });
      
      assert.strictEqual(result.rejected[0].reason, 'bad_signature');
    });

    it('rejects non-hex signature', () => {
      const dir = createDirective({});
      const tampered = { ...dir, sig: 'not-hex!!!' };
      const result = parseDirectives([{ raw: JSON.stringify(tampered), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects signature of wrong length', () => {
      const dir = createDirective({});
      const tampered = { ...dir, sig: 'a'.repeat(64) }; // 64 chars instead of 128
      const result = parseDirectives([{ raw: JSON.stringify(tampered), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });
  });

  describe('schema validation', () => {
    it('rejects non-string input', () => {
      const result = parseDirectives([{ raw: 123, source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'not_string');
    });

    it('rejects null input', () => {
      const result = parseDirectives([{ raw: null, source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'not_string');
    });

    it('rejects oversized input', () => {
      const largePayload = 'x'.repeat(20 * 1024); // > 16KB
      const dir = createDirective({ payload: { reason: largePayload } });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.rejected[0].reason, 'oversize');
    });

    it('rejects invalid JSON', () => {
      const result = parseDirectives([{ raw: '{ not json }', source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'invalid_json');
    });

    it('rejects non-object JSON', () => {
      const result = parseDirectives([{ raw: '[]', source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects missing required fields', () => {
      const dir = createDirective({});
      delete dir.v;
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects extra fields', () => {
      const dir = createDirective({ extra: 'field' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects wrong version', () => {
      const dir = createDirective({ v: 2 });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects empty id', () => {
      const dir = createDirective({ id: '' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects too long id', () => {
      const dir = createDirective({ id: 'x'.repeat(101) });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects invalid type', () => {
      const dir = createDirective({ type: 'invalid_type' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects too long issuer', () => {
      const dir = createDirective({ issuer: 'x'.repeat(101) });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects invalid issuedAt format', () => {
      const dir = createDirective({ issuedAt: 'not-a-date' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'bad_time');
    });

    it('rejects invalid expiresAt format', () => {
      const dir = createDirective({ expiresAt: 'not-a-date' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'bad_time');
    });
  });

  describe('payload validation', () => {
    it('rejects pause without reason', () => {
      const dir = createDirective({ type: 'pause', payload: {} });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects pause with too long reason', () => {
      const dir = createDirective({ type: 'pause', payload: { reason: 'x'.repeat(201) } });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects pause with extra fields in payload', () => {
      const dir = createDirective({ type: 'pause', payload: { reason: 'test', extra: 'field' } });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects verdict with invalid caseId format', () => {
      const dir = createDirectiveWithPayload('verdict', { caseId: 'invalid_case', decision: 'approve' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects verdict with invalid decision', () => {
      const dir = createDirectiveWithPayload('verdict', { caseId: 'CASE-123', decision: 'maybe' });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects verdict with too long note', () => {
      const dir = createDirectiveWithPayload('verdict', { 
        caseId: 'CASE-123', 
        decision: 'approve', 
        note: 'x'.repeat(501) 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects authorize_j3 with empty target', () => {
      const dir = createDirectiveWithPayload('authorize_j3', { 
        target: '', 
        sha256: 'a'.repeat(64), 
        scope: 'deploy' 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects authorize_j3 with invalid sha256', () => {
      const dir = createDirectiveWithPayload('authorize_j3', { 
        target: 'test', 
        sha256: 'not-hex', 
        scope: 'deploy' 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects authorize_j3 with wrong sha256 length', () => {
      const dir = createDirectiveWithPayload('authorize_j3', { 
        target: 'test', 
        sha256: 'a'.repeat(32), 
        scope: 'deploy' 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });

    it('rejects authorize_j3 with empty scope', () => {
      const dir = createDirectiveWithPayload('authorize_j3', { 
        target: 'test', 
        sha256: 'a'.repeat(64), 
        scope: '' 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });
  });

  describe('time validation', () => {
    const now = Date.now();

    it('rejects expired directive', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now - 7200 * 1000).toISOString(),
        expiresAt: new Date(now - 1000).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.rejected[0].reason, 'expired');
    });

    it('rejects future-dated directive (issuedAt > now + 5min)', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now + 6 * 60 * 1000).toISOString(),
        expiresAt: new Date(now + 7200 * 1000).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.rejected[0].reason, 'future_dated');
    });

    it('accepts directive issued slightly in future (within 5min skew)', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now + 2 * 60 * 1000).toISOString(),
        expiresAt: new Date(now + 7200 * 1000).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.accepted.length, 1);
    });

    it('rejects TTL too long (> 24 hours)', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 25 * 3600 * 1000).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.rejected[0].reason, 'bad_ttl');
    });

    it('rejects expired before issued (exp <= iss)', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now + 1000).toISOString(),
        expiresAt: new Date(now).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.rejected[0].reason, 'bad_ttl');
    });

    it('accepts max TTL (24 hours)', () => {
      const dir = createDirective({ 
        issuedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 24 * 3600 * 1000 - 1000).toISOString()
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], { ...baseOptions, now });
      
      assert.strictEqual(result.accepted.length, 1);
    });
  });

  describe('duplicate detection', () => {
    it('rejects duplicate id within same batch', () => {
      const dir = createDirective({ id: 'duplicate-id' });
      const result = parseDirectives([
        { raw: JSON.stringify(dir), source: 's1' },
        { raw: JSON.stringify(dir), source: 's2' }
      ], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'duplicate');
    });

    it('rejects id already in seenIds', () => {
      const dir = createDirective({ id: 'seen-id' });
      const result = parseDirectives(
        [{ raw: JSON.stringify(dir), source: 'test' }],
        { ...baseOptions, seenIds: ['seen-id'] }
      );
      
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'duplicate');
    });

    it('allows same id in different batches with fresh seenIds', () => {
      const dir = createDirective({ id: 'same-id' });
      
      const result1 = parseDirectives([{ raw: JSON.stringify(dir), source: 's1' }], baseOptions);
      assert.strictEqual(result1.accepted.length, 1);
      
      const result2 = parseDirectives([{ raw: JSON.stringify(dir), source: 's2' }], baseOptions);
      assert.strictEqual(result2.accepted.length, 1);
    });
  });

  describe('edge cases', () => {
    it('handles empty input array', () => {
      const result = parseDirectives([], baseOptions);
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 0);
      assert.strictEqual(result.degraded, false);
    });

    it('handles undefined input', () => {
      const result = parseDirectives(undefined, baseOptions);
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 0);
    });

    it('handles null input', () => {
      const result = parseDirectives(null, baseOptions);
      assert.strictEqual(result.accepted.length, 0);
      assert.strictEqual(result.rejected.length, 0);
    });

    it('handles items without source', () => {
      const dir = createDirective({});
      const result = parseDirectives([{ raw: JSON.stringify(dir) }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
      // source is undefined when not provided (parser uses item.source directly)
      assert.strictEqual(result.accepted[0].source, undefined);
    });

    it('handles items with null raw', () => {
      const result = parseDirectives([{ raw: null, source: 'test' }], baseOptions);
      assert.strictEqual(result.rejected[0].reason, 'not_string');
    });

    it('verdict accepts optional note field', () => {
      const dir = createDirectiveWithPayload('verdict', { 
        caseId: 'CASE-123', 
        decision: 'approve' 
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.accepted.length, 1);
    });

    it('verdict rejects extra fields in payload', () => {
      const dir = createDirectiveWithPayload('verdict', { 
        caseId: 'CASE-123', 
        decision: 'approve',
        extra: 'field'
      });
      const result = parseDirectives([{ raw: JSON.stringify(dir), source: 'test' }], baseOptions);
      
      assert.strictEqual(result.rejected[0].reason, 'schema');
    });
  });

  describe('mixed valid and invalid', () => {
    it('processes mixed batch correctly', () => {
      const validDir = createDirective({ id: 'valid-1' });
      // Create valid dir then corrupt signature
      const invalidDir = { ...createDirective({ id: 'invalid-1' }), sig: 'b'.repeat(128) };
      const anotherValid = createDirective({ id: 'valid-2' });
      
      const result = parseDirectives([
        { raw: JSON.stringify(validDir), source: 's1' },
        { raw: JSON.stringify(invalidDir), source: 's2' },
        { raw: JSON.stringify(anotherValid), source: 's3' }
      ], baseOptions);
      
      assert.strictEqual(result.accepted.length, 2);
      assert.strictEqual(result.rejected.length, 1);
      assert.strictEqual(result.rejected[0].reason, 'bad_signature');
    });
  });
});
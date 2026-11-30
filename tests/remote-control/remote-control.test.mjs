import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDirectives, signingInput } from '../../scripts/remote-control-parser.mjs';
import { fetchDiscussion49 } from '../../scripts/remote-control-sources.mjs';
import { dispatch, readLedger, acquireLock } from '../../scripts/remote-control-dispatcher.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const allowlist = { phone: { publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } };
const NOW = Date.parse('2026-01-01T12:00:00Z');
const mk = (over = {}, key = privateKey) => {
  const d = { v: 1, id: 'id-1', type: 'pause', issuedAt: '2026-01-01T11:59:00Z', expiresAt: '2026-01-01T13:00:00Z',
    issuer: 'phone', payload: { reason: 'x' }, sig: '', ...over };
  d.sig = over.sig ?? sign(null, signingInput(d), key).toString('hex');
  return JSON.stringify(d);
};
const run = (raws) => parseDirectives(raws.map((raw) => ({ raw, source: 't' })), { now: NOW, allowlist });
const reason = (raw) => run([raw]).rejected[0]?.reason;
const sha = 'a'.repeat(64);

test('valid per type', () => {
  const cases = [
    { type: 'pause' }, { type: 'resume' },
    { type: 'verdict', payload: { caseId: 'C-1', decision: 'approve' } },
    { type: 'authorize_j3', payload: { target: '/x', sha256: sha, scope: 's' } },
  ];
  cases.forEach((c, i) => assert.equal(run([mk({ id: `i${i}`, ...c })]).accepted.length, 1));
});
test('rejections', () => {
  assert.equal(reason(mk({}, other.privateKey)), 'bad_signature');
  assert.equal(reason(mk({ sig: 'a'.repeat(128) })), 'bad_signature');
  assert.equal(reason(mk({ expiresAt: '2026-01-01T11:59:30Z' })), 'expired');
  assert.equal(reason(mk({ issuedAt: '2026-01-01T12:30:00Z', expiresAt: '2026-01-01T13:00:00Z' })), 'future_dated');
  assert.equal(reason(mk({ issuer: 'evil' })), 'unknown_issuer');
  assert.equal(reason(mk({ extra: 1 })), 'schema');
  const j = (s) => mk({ type: 'authorize_j3', payload: { target: '/x', sha256: s, scope: 's' } });
  assert.equal(reason(j('a'.repeat(63))), 'schema');
  assert.equal(reason(j('A'.repeat(64))), 'schema');
  assert.equal(reason(mk({ payload: { reason: 'y'.repeat(20000) } })), 'oversize');
  assert.equal(reason('nope'), 'invalid_json');
  assert.equal(reason(mk({ expiresAt: '2026-01-03T00:00:00Z' })), 'bad_ttl');
});
test('duplicate in batch and fail-closed allowlist', () => {
  assert.equal(run([mk(), mk()]).rejected[0].reason, 'duplicate');
  assert.equal(parseDirectives([{ raw: mk() }], { now: NOW, allowlist: {} }).accepted.length, 0);
});
test('tampered payload rejected', () => {
  const d = JSON.parse(mk()); d.payload.reason = 'changed';
  assert.equal(reason(JSON.stringify(d)), 'bad_signature');
});
test('discussion source: private + allowlists', () => {
  const cfg = { discussion: { owner: 'o', repo: 'r', number: 49 }, allowedRepos: ['o/r'], allowedAuthors: ['me'] };
  const gql = (priv) => () => ({ data: { repository: { isPrivate: priv, discussion: { comments: { nodes: [
    { author: { login: 'me' }, body: 'hi\n```swarm-directive\n{"a":1}\n```' },
    { author: { login: 'troll' }, body: '```swarm-directive\n{"b":1}\n```' }] } } } } });
  assert.deepEqual(fetchDiscussion49(cfg, { gql: gql(true) }).items, [{ source: 'github', raw: '{"a":1}' }]);
  assert.equal(fetchDiscussion49(cfg, { gql: gql(false) }).error, 'repo_not_private');
  assert.equal(fetchDiscussion49({ ...cfg, allowedRepos: [] }, { gql: gql(true) }).error, 'repo_not_allowlisted');
});
test('dispatcher idempotent and j3 hash-bound', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-'));
  const art = join(dir, 'a.txt'); writeFileSync(art, 'hello');
  const good = createHash('sha256').update('hello').digest('hex');
  const ledgerPath = join(dir, 'l.jsonl');
  let n = 0;
  const handlers = { pause: () => { n++; }, resume() {}, verdict() {}, authorize_j3: () => { n++; } };
  const p = { id: 'p1', type: 'pause', payload: {} };
  assert.deepEqual(dispatch([p, p], { ledgerPath, handlers }).map((r) => r.status), ['applied', 'duplicate']);
  const bad = { id: 'j1', type: 'authorize_j3', payload: { target: art, sha256: sha, scope: 's' } };
  assert.equal(dispatch([bad], { ledgerPath, handlers })[0].status, 'refused');
  const ok = { id: 'j2', type: 'authorize_j3', payload: { target: art, sha256: good, scope: 's' } };
  assert.deepEqual(dispatch([ok, ok], { ledgerPath, handlers }).map((r) => r.status), ['applied', 'duplicate']);
  assert.equal(n, 2);
  assert.ok(readLedger(ledgerPath).some((e) => e.status === 'pending'));
});
test('dispatcher holds an exclusive lock for the dispatch loop', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-lock-'));
  const ledgerPath = join(dir, 'l.jsonl');
  const lockPath = `${ledgerPath}.lock`;
  const handlers = {
    pause: () => {
      assert.equal(existsSync(lockPath), true);
      assert.throws(
        () => dispatch([{ id: 'nested', type: 'pause', payload: {} }], { ledgerPath, handlers }),
        { code: 'EEXIST' }
      );
    },
  };
  try {
    assert.deepEqual(
      dispatch([{ id: 'outer', type: 'pause', payload: {} }], { ledgerPath, handlers }),
      [{ id: 'outer', status: 'applied' }]
    );
    assert.equal(existsSync(lockPath), false);
    writeFileSync(lockPath, 'held\n');
    assert.throws(() => dispatch([], { ledgerPath, handlers }), { code: 'EEXIST' });
    assert.equal(existsSync(lockPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('dispatcher reclaims a stale lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-stale-lock-'));
  const ledgerPath = join(dir, 'l.jsonl');
  const lockPath = `${ledgerPath}.lock`;
  try {
    writeFileSync(lockPath, 'abandoned\n');
    const stale = new Date(Date.now() - 61_000);
    utimesSync(lockPath, stale, stale);
    assert.deepEqual(
      dispatch([{ id: 'reclaimed', type: 'pause', payload: {} }], { ledgerPath, handlers: { pause() {} } }),
      [{ id: 'reclaimed', status: 'applied' }]
    );
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('acquireLock reclaims a stale lockfile under an exclusive guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-reclaim-'));
  const lockPath = join(dir, 'l.jsonl.lock');
  try {
    // Fresh lock held by another worker -> EEXIST.
    writeFileSync(lockPath, 'other\n');
    assert.throws(() => acquireLock(lockPath), { code: 'EEXIST' });

    // A stale lock is removed only while holding its exclusive reclaim guard.
    const stale = new Date(Date.now() - 61_000);
    utimesSync(lockPath, stale, stale);
    acquireLock(lockPath);
    assert.equal(readFileSync(lockPath, 'utf8'), `${process.pid}\n`);
    assert.equal(existsSync(`${lockPath}.reclaim.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireLock preserves a fresh replacement lock found during reclaim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-reclaim-race-'));
  const lockPath = join(dir, 'l.jsonl.lock');
  try {
    writeFileSync(lockPath, 'abandoned\n');
    const stale = new Date(Date.now() - 61_000);
    utimesSync(lockPath, stale, stale);
    let statCalls = 0;
    assert.throws(
      () => acquireLock(lockPath, {
        stat: (path) => {
          statCalls++;
          if (path === lockPath && statCalls === 2) {
            // Replace the stale lock after the initial stat and before reclaim.
            unlinkSync(lockPath);
            writeFileSync(lockPath, 'fresh winner\n');
          }
          return statSync(path);
        },
      }),
      { code: 'EEXIST' }
    );
    assert.equal(readFileSync(lockPath, 'utf8'), 'fresh winner\n');
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.reclaim.lock')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parser purity', () => {
  const src = readFileSync(new URL('../../scripts/remote-control-parser.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(imports, ['node:crypto']);
});

import { readDropboxControlSource } from '../../scripts/remote-control-sources.mjs'
import { rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

test('Dropbox control.json source and --dry-run poll CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-poll-'))
  try {
    const missing = readDropboxControlSource(join(dir, 'missing.json'), { readFileSync: (p, e) => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) } })
    assert.equal(missing.ok, false)
    assert.equal(missing.error, 'control_file_missing')

    const ctrlPath = join(dir, 'control.json')
    writeFileSync(ctrlPath, JSON.stringify({ directives: [mk({ id: 'd1', type: 'pause', payload: { reason: 'test' } })] }))
    const allowlistPath = join(dir, 'allowlist.json')
    writeFileSync(allowlistPath, JSON.stringify({ phone: { publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }))
    const r = spawnSync(process.execPath, [
      join(process.cwd(), 'scripts', 'remote-control-poll.mjs'),
      '--control-file', ctrlPath, '--allowlist-file', allowlistPath,
      '--dry-run', '--json', '--now', '2026-01-01T12:00:00Z'
    ], { encoding: 'utf8' })
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout)
    assert.equal(out.mode, 'dry-run')
    assert.equal(out.directivesFound, 1)
    assert.equal(out.accepted.length, 1)
    assert.equal(out.dispatched.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('poll execute applies pause and resume, and conflicting modes are rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-execute-'))
  const stateDir = join(dir, 'state')
  try {
    const pauseRaw = mk({ id: 'pause-1', type: 'pause', payload: { reason: 'remote test' } })
    const resumeRaw = mk({ id: 'resume-1', type: 'resume', payload: { reason: 'remote test complete' } })
    const ctrlPath = join(dir, 'control.json')
    writeFileSync(ctrlPath, JSON.stringify({ directives: [pauseRaw, resumeRaw] }))
    const allowlistPath = join(dir, 'allowlist.json')
    writeFileSync(allowlistPath, JSON.stringify({ phone: { publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }))

    const executed = spawnSync(process.execPath, [
      join(process.cwd(), 'scripts', 'remote-control-poll.mjs'),
      '--control-file', ctrlPath, '--allowlist-file', allowlistPath,
      '--execute', '--state-dir', stateDir, '--drain', '0', '--json',
      '--now', '2026-01-01T12:00:00Z'
    ], { encoding: 'utf8' })
    assert.equal(executed.status, 0)
    const out = JSON.parse(executed.stdout)
    assert.equal(out.mode, 'execute')
    assert.deepEqual(out.dispatched.map((r) => r.status), ['applied', 'applied'])
    assert.equal(existsSync(join(stateDir, 'overnight', 'STOP_SWARM')), false)
    assert.equal(existsSync(join(stateDir, 'overnight', 'remote-control-ledger.jsonl')), true)

    const conflict = spawnSync(process.execPath, [
      join(process.cwd(), 'scripts', 'remote-control-poll.mjs'),
      '--control-file', ctrlPath, '--dry-run', '--execute', '--json'
    ], { encoding: 'utf8' })
    assert.equal(conflict.status, 2)
    assert.equal(JSON.parse(conflict.stdout).error, 'conflicting_mode_flags')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('poll execute exits 1 when an authorize_j3 dispatch is refused (bad sha256)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-j3-refused-'))
  const stateDir = join(dir, 'state')
  try {
    const art = join(dir, 'artifact.txt')
    writeFileSync(art, 'hello')
    const j3 = mk({ id: 'j3-bad', type: 'authorize_j3', payload: { target: art, sha256: 'b'.repeat(64), scope: 's' } })
    const ctrlPath = join(dir, 'control.json')
    writeFileSync(ctrlPath, JSON.stringify({ directives: [j3] }))
    const allowlistPath = join(dir, 'allowlist.json')
    writeFileSync(allowlistPath, JSON.stringify({ phone: { publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }))

    const executed = spawnSync(process.execPath, [
      join(process.cwd(), 'scripts', 'remote-control-poll.mjs'),
      '--control-file', ctrlPath, '--allowlist-file', allowlistPath,
      '--execute', '--state-dir', stateDir, '--drain', '0', '--json',
      '--now', '2026-01-01T12:00:00Z'
    ], { encoding: 'utf8' })
    assert.equal(executed.status, 1)
    const out = JSON.parse(executed.stdout)
    assert.equal(out.ok, false)
    assert.equal(out.dispatched.length, 1)
    assert.equal(out.dispatched[0].status, 'refused')
    assert.equal(out.dispatched[0].reason, 'sha256_mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

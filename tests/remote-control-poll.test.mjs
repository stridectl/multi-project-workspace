import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAllowlist, parsePollArgs, runRemoteControlPoll } from '../scripts/remote-control-poll.mjs'
import { signingInput } from '../scripts/remote-control-parser.mjs'

const iso = (ms) => new Date(ms).toISOString()
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' })
const ALLOWLIST_DOC = { phone: { publicKey: PUBLIC_KEY } }

const directive = (over = {}, key = privateKey) => {
  const now = Date.now()
  const { sig, ...body } = {
    v: 1,
    id: 'id-1',
    type: 'pause',
    issuedAt: iso(now - 60_000),
    expiresAt: iso(now + 3_600_000),
    issuer: 'phone',
    payload: { reason: 'test' },
    ...over,
  }
  return JSON.stringify({
    ...body,
    sig: sig !== undefined ? sig : sign(null, signingInput(body), key).toString('hex'),
  })
}

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-poll-'))
  const control = (value) => {
    const p = join(dir, 'control.json')
    const doc = Array.isArray(value) ? { directives: value } : value
    writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc))
    return p
  }
  const allowlist = (value = ALLOWLIST_DOC) => {
    const p = join(dir, 'allowlist.json')
    writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value))
    return p
  }
  return {
    dir,
    control,
    allowlist,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const runPoll = (argv, deps = {}) => {
  const chunks = []
  const originalWrite = process.stdout.write
  process.stdout.write = (chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    return true
  }
  try {
    const result = runRemoteControlPoll(argv, deps)
    return { result, stdout: chunks.join('') }
  } finally {
    process.stdout.write = originalWrite
  }
}

const ledgerEntries = (path) =>
  readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))

describe('parsePollArgs', () => {
  test('defaults to an empty object and ignores positionals and single-dash flags', () => {
    assert.deepEqual(parsePollArgs([]), {})
    assert.deepEqual(parsePollArgs(['foo', '-j', '--dry-run']), { 'dry-run': true })
  })

  test('maps the three boolean flags', () => {
    assert.deepEqual(parsePollArgs(['--dry-run', '--execute', '--json']), {
      'dry-run': true,
      execute: true,
      json: true,
    })
    // A boolean flag never consumes the next token.
    assert.deepEqual(parsePollArgs(['--dry-run', 'value']), { 'dry-run': true })
  })

  test('consumes the next token as a value and lets the last occurrence win', () => {
    assert.deepEqual(parsePollArgs(['--control-file', 'a.json']), { 'control-file': 'a.json' })
    assert.deepEqual(parsePollArgs(['--drain', '0']), { drain: '0' })
    assert.deepEqual(
      parsePollArgs(['--control-file', 'a.json', '--control-file', 'b.json']),
      { 'control-file': 'b.json' },
    )
  })

  test('drops value-taking flags that have no following value', () => {
    assert.deepEqual(parsePollArgs(['--control-file']), {})
    assert.deepEqual(parsePollArgs(['--allowlist-file', '--bogus']), { 'allowlist-file': '--bogus' })
  })

  test('does not support --flag=value syntax', () => {
    assert.deepEqual(parsePollArgs(['--json=true']), {})
    assert.deepEqual(parsePollArgs(['--control-file=x']), {})
  })

  test('preserves unknown flags and does not mutate argv', () => {
    const argv = ['--unknown', 'value', '--drain', '5']
    assert.deepEqual(parsePollArgs(argv), { unknown: 'value', drain: '5' })
    assert.deepEqual(argv, ['--unknown', 'value', '--drain', '5'])
  })
})

describe('loadAllowlist', () => {
  test('returns null when no path is supplied', () => {
    assert.equal(loadAllowlist(), null)
    assert.equal(loadAllowlist(''), null)
  })

  test('returns null for missing, empty, and malformed files', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    assert.equal(loadAllowlist(join(h.dir, 'absent.json')), null)
    writeFileSync(join(h.dir, 'empty.json'), '')
    assert.equal(loadAllowlist(join(h.dir, 'empty.json')), null)
    writeFileSync(join(h.dir, 'broken.json'), '{not json')
    assert.equal(loadAllowlist(join(h.dir, 'broken.json')), null)
  })

  test('returns a direct allowlist document as-is', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const path = h.allowlist(ALLOWLIST_DOC)
    assert.deepEqual(loadAllowlist(path), ALLOWLIST_DOC)
    assert.deepEqual(Object.keys(loadAllowlist(path)), ['phone'])
  })

  test('unwraps an { allowlist } wrapper and keeps an empty map empty', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    assert.deepEqual(loadAllowlist(h.allowlist({ allowlist: ALLOWLIST_DOC })), ALLOWLIST_DOC)
    assert.deepEqual(loadAllowlist(h.allowlist({ allowlist: {} })), {})
  })

  test('returns null for a JSON null document and passes non-object JSON through unchanged', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    assert.equal(loadAllowlist(h.allowlist('null')), null)
    // The helper only unwraps .allowlist; it does not type-check the document.
    assert.deepEqual(loadAllowlist(h.allowlist('[]')), [])
    assert.equal(loadAllowlist(h.allowlist('42')), 42)
  })
})

describe('runRemoteControlPoll: control file errors', () => {
  test('conflicting --dry-run and --execute exits 2 before reading the control file', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll(['--control-file', join(h.dir, 'absent.json'), '--dry-run', '--execute', '--json'])
    assert.equal(r.result.exitCode, 2)
    assert.deepEqual(r.result.out, {
      ok: false,
      mode: null,
      error: 'conflicting_mode_flags',
      directivesFound: 0,
    })
    assert.deepEqual(JSON.parse(r.stdout), r.result.out)
  })

  test('conflicting modes print the plain error line without --json', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll(['--execute', '--dry-run'])
    assert.equal(r.result.exitCode, 2)
    assert.equal(r.stdout, 'remote-control-poll: error=conflicting_mode_flags\n')
  })

  test('a missing --control-file is an invalid_control_path error', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll(['--json'])
    assert.equal(r.result.exitCode, 1)
    assert.equal(r.result.out.mode, 'dry-run')
    assert.equal(r.result.out.error, 'invalid_control_path')
    assert.equal(r.result.out.directivesFound, 0)
  })

  test('a missing control file exits 1 with control_file_missing', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      join(h.dir, 'absent.json'),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.exitCode, 1)
    assert.deepEqual(r.result.out, {
      ok: false,
      mode: 'dry-run',
      error: 'control_file_missing',
      directivesFound: 0,
      accepted: [],
      rejected: [],
    })
  })

  test('injected readFileSync ENOENT maps to control_file_missing and other errors to control_file_invalid', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const missing = runPoll(
      ['--control-file', '/no/such/control.json', '--allowlist-file', h.allowlist()],
      {
        readFileSync: () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        },
      },
    )
    assert.equal(missing.result.exitCode, 1)
    assert.equal(missing.result.out.error, 'control_file_missing')

    const denied = runPoll(
      ['--control-file', '/no/such/control.json', '--allowlist-file', h.allowlist()],
      {
        readFileSync: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        },
      },
    )
    assert.equal(denied.result.exitCode, 1)
    assert.equal(denied.result.out.error, 'control_file_invalid')
  })

  test('malformed control JSON is control_file_invalid', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control('{not json'),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.exitCode, 1)
    assert.equal(r.result.out.error, 'control_file_invalid')
    assert.equal(r.result.out.accepted.length, 0)
  })

  test('a control document without a directives array is valid but empty', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control({ nope: true }),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(r.result.out.ok, true)
    assert.equal(r.result.out.directivesFound, 0)
    assert.deepEqual(r.result.out.accepted, [])
    assert.deepEqual(r.result.out.rejected, [])
  })

  test('accepts the singular "directive" shape', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control({ directive: JSON.parse(directive({ id: 'single' })) }),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(r.result.out.directivesFound, 1)
    assert.deepEqual(r.result.out.accepted, [{ id: 'single', type: 'pause' }])
  })

  test('object directives are stringified before parsing', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([JSON.parse(directive({ id: 'obj' }))]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(r.result.out.directivesFound, 1)
    assert.equal(r.result.out.accepted.length, 1)
  })
})

describe('runRemoteControlPoll: allowlist resolution', () => {
  test('missing allowlist degrades to missing_allowlist and dispatches nothing', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'd1' })]),
      '--allowlist-file',
      join(h.dir, 'no-allowlist.json'),
      '--state-dir',
      join(h.dir, 'state'),
      '--json',
    ])
    assert.equal(r.result.exitCode, 1)
    assert.equal(r.result.out.ok, false)
    assert.equal(r.result.out.error, 'missing_allowlist')
    assert.equal(r.result.out.directivesFound, 1)
    assert.equal(r.result.out.accepted.length, 0)
    assert.deepEqual(r.result.out.rejected, [{ reason: 'missing_allowlist', source: null }])
    assert.deepEqual(r.result.out.dispatched, [])
    assert.equal(existsSync(join(h.dir, 'state')), false)
  })

  test('uses REMOTE_CONTROL_ALLOWLIST_FILE when no flag is given and lets the flag win', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const previous = process.env.REMOTE_CONTROL_ALLOWLIST_FILE
    try {
      process.env.REMOTE_CONTROL_ALLOWLIST_FILE = h.allowlist()
      const viaEnv = runPoll([
        '--control-file',
        h.control([directive({ id: 'env' })]),
        '--json',
      ])
      assert.equal(viaEnv.result.exitCode, 0)
      assert.deepEqual(viaEnv.result.out.accepted, [{ id: 'env', type: 'pause' }])

      const bad = join(h.dir, 'bad-allowlist.json')
      writeFileSync(bad, '{not json')
      process.env.REMOTE_CONTROL_ALLOWLIST_FILE = bad
      const flagged = runPoll([
        '--control-file',
        h.control([directive({ id: 'flag' })]),
        '--allowlist-file',
        h.allowlist(),
        '--json',
      ])
      assert.equal(flagged.result.exitCode, 0)
      assert.deepEqual(flagged.result.out.accepted, [{ id: 'flag', type: 'pause' }])

      process.env.REMOTE_CONTROL_ALLOWLIST_FILE = ''
      const emptyEnv = runPoll([
        '--control-file',
        h.control([directive({ id: 'empty-env' })]),
        '--json',
      ])
      assert.equal(emptyEnv.result.exitCode, 1)
      assert.equal(emptyEnv.result.out.error, 'missing_allowlist')
    } finally {
      if (previous === undefined) delete process.env.REMOTE_CONTROL_ALLOWLIST_FILE
      else process.env.REMOTE_CONTROL_ALLOWLIST_FILE = previous
    }
  })
})

describe('runRemoteControlPoll: dry run', () => {
  test('accepts valid directives, exits 0, and writes no ledger or state', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const state = join(h.dir, 'state')
    const r = runPoll([
      '--control-file',
      h.control([
        directive({ id: 'a' }),
        directive({
          id: 'b',
          type: 'verdict',
          payload: { caseId: 'C-1', decision: 'reject' },
        }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--state-dir',
      state,
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(r.result.out.ok, true)
    assert.equal(r.result.out.mode, 'dry-run')
    assert.equal(r.result.out.error, null)
    assert.equal(r.result.out.directivesFound, 2)
    assert.deepEqual(r.result.out.accepted, [
      { id: 'a', type: 'pause' },
      { id: 'b', type: 'verdict' },
    ])
    assert.deepEqual(r.result.out.dispatched, [])
    assert.equal(existsSync(state), false)
    assert.equal(existsSync(join(h.dir, 'remote-control-ledger.jsonl')), false)
  })

  test('prints the one-line summary when --json is absent', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'a' })]),
      '--allowlist-file',
      h.allowlist(),
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(
      r.stdout,
      'remote-control-poll: mode=dry-run ok=true directives=1 accepted=1 rejected=0\n',
    )
  })

  test('rejects a bad signature and reports the dropbox source', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'bad', sig: 'f'.repeat(128) })]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.out.accepted.length, 0)
    assert.equal(r.result.out.error, null)
    assert.deepEqual(r.result.out.rejected, [
      { reason: 'bad_signature', source: 'dropbox' },
    ])
    assert.deepEqual(r.result.out.dispatched, [])
  })

  test('splits valid and invalid directives and sorts accepted by issuedAt', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([
        directive({
          id: 'later',
          issuedAt: iso(Date.now() - 2 * 60_000),
          expiresAt: iso(Date.now() + 40 * 60_000),
        }),
        directive({ id: 'bad', sig: '0'.repeat(128) }),
        directive({
          id: 'earlier',
          issuedAt: iso(Date.now() - 30 * 60_000),
          expiresAt: iso(Date.now() + 30 * 60_000),
        }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.out.directivesFound, 3)
    assert.deepEqual(r.result.out.accepted.map((d) => d.id), ['earlier', 'later'])
    assert.deepEqual(r.result.out.rejected, [{ reason: 'bad_signature', source: 'dropbox' }])
    assert.deepEqual(r.result.out.dispatched, [])
  })

  test('rejects duplicate ids within one control file', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'dup' }), directive({ id: 'dup' })]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.out.accepted.length, 1)
    assert.deepEqual(r.result.out.rejected, [{ reason: 'duplicate', source: 'dropbox' }])
  })

  test('rejects directives over the 16 KiB limit', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'big', payload: { reason: 'x'.repeat(20_000) } })]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.equal(r.result.out.accepted.length, 0)
    assert.deepEqual(r.result.out.rejected, [{ reason: 'oversize', source: 'dropbox' }])
  })

  test('--now overrides the current time for expiry checks', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const now = Date.now()
    const d = directive({
      id: 'window',
      issuedAt: iso(now - 2 * 3_600_000),
      expiresAt: iso(now + 60 * 60_000),
    })
    const argv = [
      '--control-file',
      h.control([d]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ]
    const before = runPoll(argv)
    assert.equal(before.result.exitCode, 0)
    assert.equal(before.result.out.accepted.length, 1)

    const after = runPoll([...argv, '--now', iso(now + 2 * 3_600_000)])
    assert.deepEqual(after.result.out.rejected, [{ reason: 'expired', source: 'dropbox' }])
  })

  test('--json output has the documented top-level and entry shapes', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'a' }), directive({ id: 'b', sig: '0'.repeat(128) })]),
      '--allowlist-file',
      h.allowlist(),
      '--json',
    ])
    assert.deepEqual(Object.keys(r.result.out).sort(), [
      'accepted',
      'directivesFound',
      'dispatched',
      'error',
      'mode',
      'ok',
      'rejected',
    ])
    assert.deepEqual(Object.keys(r.result.out.accepted[0]).sort(), ['id', 'type'])
    assert.deepEqual(Object.keys(r.result.out.rejected[0]).sort(), ['reason', 'source'])
    assert.ok(r.stdout.endsWith('\n'))
    assert.doesNotMatch(r.stdout, /\nremote-control-poll: /m)
  })
})

describe('runRemoteControlPoll: execute', () => {
  test('dispatches accepted directives, writes the ledger, and exits 0', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const state = join(h.dir, 'state')
    const r = runPoll([
      '--control-file',
      h.control([
        directive({
          id: 'v1',
          type: 'verdict',
          payload: { caseId: 'C-9', decision: 'approve' },
        }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      state,
      '--drain',
      '0',
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.equal(r.result.out.mode, 'execute')
    assert.equal(r.result.out.ok, true)
    assert.deepEqual(r.result.out.dispatched, [{ id: 'v1', status: 'applied' }])

    const ledgerPath = join(state, 'overnight', 'remote-control-ledger.jsonl')
    assert.ok(existsSync(ledgerPath))
    const entries = ledgerEntries(ledgerPath)
    assert.deepEqual(entries.map((e) => e.status), ['pending', 'applied'])
    assert.equal(entries[0].id, 'v1')
    assert.equal(entries[0].type, 'verdict')
    assert.equal(entries[1].id, 'v1')
    assert.equal(existsSync(`${ledgerPath}.lock`), false)
  })

  test('--ledger-file overrides the default ledger path', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const state = join(h.dir, 'state')
    const custom = join(h.dir, 'custom', 'ledger.jsonl')
    const r = runPoll([
      '--control-file',
      h.control([directive({ id: 'v1', type: 'verdict', payload: { caseId: 'C-1', decision: 'defer' } })]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      state,
      '--ledger-file',
      custom,
      '--json',
    ])
    assert.equal(r.result.exitCode, 0)
    assert.ok(existsSync(custom))
    assert.equal(existsSync(join(state, 'overnight', 'remote-control-ledger.jsonl')), false)
  })

  test('executes authorize_j3 only when the target hash matches, and exits 1 on refusal', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const artifact = join(h.dir, 'artifact.txt')
    writeFileSync(artifact, 'payload')
    const goodHash = createHash('sha256').update('payload').digest('hex')
    const r = runPoll([
      '--control-file',
      h.control([
        directive({
          id: 'j3-bad',
          type: 'authorize_j3',
          payload: { target: artifact, sha256: 'b'.repeat(64), scope: 'deploy' },
        }),
        directive({
          id: 'j3-good',
          type: 'authorize_j3',
          payload: { target: artifact, sha256: goodHash, scope: 'deploy' },
        }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      join(h.dir, 'state'),
      '--json',
    ])
    assert.equal(r.result.exitCode, 1)
    assert.equal(r.result.out.ok, false)
    assert.deepEqual(r.result.out.dispatched, [
      { id: 'j3-bad', status: 'refused', reason: 'sha256_mismatch' },
      { id: 'j3-good', status: 'applied' },
    ])
    const entries = ledgerEntries(join(h.dir, 'state', 'overnight', 'remote-control-ledger.jsonl'))
    assert.ok(entries.some((e) => e.status === 'refused' && e.reason === 'sha256_mismatch'))
  })

  test('still dispatches accepted directives when one directive is rejected', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const r = runPoll([
      '--control-file',
      h.control([
        directive({ id: 'ok', type: 'verdict', payload: { caseId: 'C-2', decision: 'defer' } }),
        directive({ id: 'bad', sig: '0'.repeat(128) }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      join(h.dir, 'state'),
      '--json',
    ])
    assert.equal(r.result.out.accepted.length, 1)
    assert.equal(r.result.out.rejected.length, 1)
    assert.deepEqual(r.result.out.dispatched, [{ id: 'ok', status: 'applied' }])
  })

  test('execute writes no ledger when nothing is accepted, and exits 0 for an empty control file', (t) => {
    const h = setup()
    t.after(() => h.cleanup())
    const state = join(h.dir, 'state')
    const expired = runPoll([
      '--control-file',
      h.control([
        directive({
          id: 'old',
          issuedAt: iso(Date.now() - 2 * 3_600_000),
          expiresAt: iso(Date.now() - 3_600_000),
        }),
      ]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      state,
      '--json',
    ])
    assert.equal(expired.result.out.accepted.length, 0)
    assert.deepEqual(expired.result.out.dispatched, [])
    assert.equal(existsSync(join(state, 'overnight', 'remote-control-ledger.jsonl')), false)

    const empty = runPoll([
      '--control-file',
      h.control([]),
      '--allowlist-file',
      h.allowlist(),
      '--execute',
      '--state-dir',
      state,
      '--json',
    ])
    assert.equal(empty.result.exitCode, 0)
    assert.equal(empty.result.out.ok, true)
    assert.deepEqual(empty.result.out.dispatched, [])
    assert.equal(existsSync(join(state, 'overnight', 'remote-control-ledger.jsonl')), false)
  })
})
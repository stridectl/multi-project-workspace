// Objective: unit + CLI tests for scripts/swarm-handoff.mjs.
// scripts/swarm-handoff.mjs is a CLI with no exports; it delegates to
// apps/api/src/toolchain/dispatch/session-handoff.js, so both layers are covered.
// Requirement: every filesystem effect happens under a throwaway temp dir with an
// isolated HOME / state root / MPW_DIR; no network and no real state writes.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, utimesSync, writeFileSync
} from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_HANDOFF_LINES,
  buildHandoffCard,
  buildReadOnlyAskCommand,
  grepAllSessionTranscripts,
  grepSessionTranscript,
  readLatestHandoff,
  redactSecrets,
  resolveDefaultHandoffDir,
  retireSession,
  sanitizeSessionId,
  writeHandoffCard
} from '../apps/api/src/toolchain/dispatch/session-handoff.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = join(ROOT, 'scripts/swarm-handoff.mjs')
const CREATED = '2026-01-01T00:00:00.000Z'

function tmpDir(t, prefix = 'swarm-handoff-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`)
}

function setMtime(path, iso) {
  const d = new Date(iso)
  utimesSync(path, d, d)
}

/** Run the real CLI with isolated HOME/state/MPW_DIR. Env value `undefined` deletes the key. */
function runHandoff(args, { home, stateRoot, mpwDir, ...env } = {}) {
  const clean = { ...process.env }
  delete clean.SWARM_STATE_DIR
  delete clean.SWARM_STATE_ROOT
  delete clean.MPW_DIR
  if (home) clean.HOME = home
  if (stateRoot) { clean.SWARM_STATE_DIR = stateRoot; clean.SWARM_STATE_ROOT = stateRoot }
  if (mpwDir) clean.MPW_DIR = mpwDir
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete clean[k]
    else clean[k] = v
  }
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000, env: clean })
}

/** Standard isolated CLI sandbox: home, state root and a non-git MPW_DIR (head_sha = unknown). */
function sandbox(t, prefix = 'swarm-handoff-cli-') {
  const home = tmpDir(t, prefix)
  const stateRoot = join(home, 'state-root')
  const mpwDir = join(home, 'mpw')
  mkdirSync(mpwDir, { recursive: true })
  const handoffDir = join(stateRoot, 'handoffs')
  return { home, stateRoot, mpwDir, handoffDir, run: (args, extra = {}) => runHandoff(args, { home, stateRoot, mpwDir, ...extra }) }
}

describe('resolveDefaultHandoffDir', () => {
  test('explicit stateRoot wins and appends handoffs', () => {
    assert.equal(resolveDefaultHandoffDir({ stateRoot: '/tmp/state-x', homeDir: '/home/x' }), join('/tmp/state-x', 'handoffs'))
    assert.equal(resolveDefaultHandoffDir({ stateRoot: 'relative-state' }), join('relative-state', 'handoffs'))
  })

  test('falsy stateRoot falls back to <home>/.local/state/curl-ai-bridge/handoffs', () => {
    const expected = join('/home/x', '.local', 'state', 'curl-ai-bridge', 'handoffs')
    assert.equal(resolveDefaultHandoffDir({ stateRoot: '', homeDir: '/home/x' }), expected)
    assert.equal(resolveDefaultHandoffDir({ stateRoot: null, homeDir: '/home/x' }), expected)
  })

  test('defaults read SWARM_STATE_ROOT from the environment at call time', () => {
    const saved = process.env.SWARM_STATE_ROOT
    try {
      delete process.env.SWARM_STATE_ROOT
      assert.equal(
        resolveDefaultHandoffDir({ homeDir: '/home/x' }),
        join('/home/x', '.local', 'state', 'curl-ai-bridge', 'handoffs')
      )
      process.env.SWARM_STATE_ROOT = '/tmp/env-state'
      assert.equal(resolveDefaultHandoffDir(), join('/tmp/env-state', 'handoffs'))
      // Explicit undefined also picks up the env default.
      assert.equal(resolveDefaultHandoffDir({ stateRoot: undefined }), join('/tmp/env-state', 'handoffs'))
      process.env.SWARM_STATE_ROOT = ''
      assert.equal(resolveDefaultHandoffDir(), join(homedir(), '.local', 'state', 'curl-ai-bridge', 'handoffs'))
    } finally {
      if (saved === undefined) delete process.env.SWARM_STATE_ROOT
      else process.env.SWARM_STATE_ROOT = saved
    }
  })
})

describe('sanitizeSessionId', () => {
  test('maps falsy ids to unknown and stringifies truthy non-strings', () => {
    for (const v of ['', null, undefined, 0, false]) assert.equal(sanitizeSessionId(v), 'unknown', String(v))
    assert.equal(sanitizeSessionId(123), '123')
    assert.equal(sanitizeSessionId(true), 'true')
  })

  test('neutralises traversal, separators and leading dots', () => {
    assert.equal(sanitizeSessionId('../etc/passwd'), '__etc_passwd')
    assert.equal(sanitizeSessionId('a/b c:d'), 'a_b_c_d')
    assert.equal(sanitizeSessionId('a..b..c'), 'a_b_c')
    assert.equal(sanitizeSessionId('..'), '_')
    assert.equal(sanitizeSessionId('...'), '_.')
    assert.equal(sanitizeSessionId('.hidden'), '_hidden')
    assert.equal(sanitizeSessionId('...hidden'), '_.hidden')
    assert.equal(sanitizeSessionId('<script>'), '_script_')
    assert.equal(sanitizeSessionId('héllo'), 'h_llo')
  })

  test('keeps allowed characters and truncates to 80 chars', () => {
    assert.equal(sanitizeSessionId('sess-1_2.3'), 'sess-1_2.3')
    assert.equal(sanitizeSessionId('a.'), 'a.')
    const long = sanitizeSessionId('a'.repeat(120))
    assert.equal(long.length, 80)
    assert.equal(long, 'a'.repeat(80))
    // Truncation happens after replacement, so a long run of dots collapses first.
    assert.equal(sanitizeSessionId('.'.repeat(100) + 'x'), '_'.repeat(50) + 'x')
  })
})

describe('redactSecrets', () => {
  test('redacts credential assignments, bearer tokens, DSN passwords and key headers', () => {
    assert.equal(redactSecrets('api_key: AbCdEf1234567890'), 'api_key: [REDACTED]')
    assert.equal(redactSecrets('password=hunter2hunter2'), 'password=[REDACTED]')
    assert.equal(redactSecrets('secret = "AbCdEf1234567890"'), 'secret = "[REDACTED]"')
    assert.equal(redactSecrets('api-key=AbCdEf1234567890; other=1'), 'api-key=[REDACTED]; other=1')
    assert.equal(redactSecrets('Authorization: Bearer AbCdEf1234567890'), 'Authorization: Bearer [REDACTED]')
    assert.equal(redactSecrets('postgres://user:Sup3rSecret@db.example.com/app'), 'postgres://user:[REDACTED]@db.example.com/app')
    assert.equal(redactSecrets('-----BEGIN RSA PRIVATE KEY-----'), '[REDACTED]')
    assert.equal(redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----'), '[REDACTED]')
    assert.equal(redactSecrets('key sk-abcdefghijklmnopqrst1234 end'), 'key [REDACTED] end')
    assert.equal(redactSecrets('gh ghp_1234567890abcdefghij end'), 'gh [REDACTED] end')
  })

  test('leaves placeholders, short values, code-shaped and weak values untouched', () => {
    for (const line of [
      'token: secret-value',
      'token: ${TOKEN}',
      'api_key: <your-key-here>',
      'api_key: changeme',
      'token: {{secret}}',
      'password: xxxxxxxxxxxx',
      'password: ************',
      'api_key: Ab1',
      'Bearer abc123 short',
      'postgres://user:pass@db.example.com/app',
      'token: validate(value)',
      'api_key: JSON.parse(config)',
      'normal token usage in prose about tokens',
      'plain prose stays exactly as written here'
    ]) {
      assert.equal(redactSecrets(line), line, line)
    }
  })

  test('handles empty/non-string input and redacts per line preserving newlines', () => {
    assert.equal(redactSecrets(''), '')
    assert.equal(redactSecrets(null), '')
    assert.equal(redactSecrets(undefined), '')
    assert.equal(redactSecrets(0), '')
    assert.equal(redactSecrets(123), '123')
    assert.equal(redactSecrets('api_key: AbCdEf1234567890\nplain\n'), 'api_key: [REDACTED]\nplain\n')
  })
})

describe('buildHandoffCard', () => {
  test('default card has unknown ids, none bullets, 11 lines and a trailing newline', () => {
    const card = buildHandoffCard()
    assert.equal(MAX_HANDOFF_LINES, 30)
    const lines = card.trim().split('\n')
    assert.equal(lines.length, 11)
    assert.ok(lines.length <= MAX_HANDOFF_LINES)
    assert.equal(lines[0], '# Session Handoff: unknown')
    assert.match(lines[1], /^- created_at: \d{4}-\d{2}-\d{2}T/)
    assert.equal(lines[2], '- head_sha: unknown')
    assert.deepEqual(lines.slice(3), [
      '## Completed', '- none',
      '## Open Tasks / Cases', '- none',
      '## Key Decisions', '- none',
      '## Next Steps', '- none'
    ])
    assert.ok(card.endsWith('\n'))
    assert.ok(!Number.isNaN(Date.parse(lines[1].replace('- created_at: ', ''))))
  })

  test('splits string lists on semicolons/newlines and drops empty segments', () => {
    const card = buildHandoffCard({
      sessionId: 's1', headSha: 'abc1234', createdAt: CREATED,
      completed: 'a; b\nc;;d', openTasks: '  one ;two\n three  ',
      keyDecisions: ' ; ;\n ', nextSteps: ''
    })
    assert.equal(card, [
      '# Session Handoff: s1',
      `- created_at: ${CREATED}`,
      '- head_sha: abc1234',
      '## Completed', '- a', '- b', '- c', '- d',
      '## Open Tasks / Cases', '- one', '- two', '- three',
      '## Key Decisions', '- none',
      '## Next Steps', '- none',
      ''
    ].join('\n'))
  })

  test('array items are stringified, whitespace-collapsed and truncated to 160 chars', () => {
    const card = buildHandoffCard({
      createdAt: CREATED,
      completed: ['  x   y\tz  ', 42, 'q'.repeat(200)]
    })
    assert.ok(card.includes('- x y z\n'))
    assert.ok(card.includes('- 42\n'))
    assert.ok(card.includes(`- ${'q'.repeat(160)}\n`))
    assert.ok(!card.includes('q'.repeat(161)))
  })

  test('caps bullets per section (5/5/4/4) preserving order within 30 lines', () => {
    const card = buildHandoffCard({
      sessionId: 's', createdAt: CREATED,
      completed: Array.from({ length: 7 }, (_, i) => `c${i}`),
      openTasks: Array.from({ length: 7 }, (_, i) => `o${i}`),
      keyDecisions: Array.from({ length: 6 }, (_, i) => `d${i}`),
      nextSteps: Array.from({ length: 6 }, (_, i) => `n${i}`)
    })
    assert.equal(card.trim().split('\n').length, 25)
    for (const kept of ['- c4', '- o4', '- d3', '- n3']) assert.ok(card.includes(`\n${kept}\n`), kept)
    for (const dropped of ['- c5', '- o5', '- d4', '- n4']) assert.ok(!card.includes(dropped), dropped)
  })

  test('non-string/non-array sections become none; sessionId is sanitized in the title', () => {
    const card = buildHandoffCard({
      sessionId: '../evil id', headSha: 'deadbeef', createdAt: CREATED,
      completed: 42, openTasks: null, keyDecisions: { a: 1 }, nextSteps: undefined
    })
    assert.ok(card.startsWith('# Session Handoff: __evil_id\n'))
    assert.ok(card.includes('- head_sha: deadbeef\n'))
    assert.equal((card.match(/- none/g) || []).length, 4)
  })

  test('array items that collapse to empty still emit bare bullet lines', () => {
    const card = buildHandoffCard({ createdAt: CREATED, completed: ['', '   '] })
    assert.ok(card.includes('## Completed\n- \n- \n## Open Tasks / Cases\n'))
  })
})
describe('writeHandoffCard', () => {
  test('creates nested dirs, writes exact content and reports null backup on first write', (t) => {
    const base = tmpDir(t)
    const dir = join(base, 'deep', 'nested', 'handoffs')
    const res = writeHandoffCard(dir, 's-1', '# hello\n')
    assert.deepEqual(res, { ok: true, filePath: join(dir, 's-1.md'), sessionId: 's-1', backupPath: null })
    assert.equal(readFileSync(join(dir, 's-1.md'), 'utf8'), '# hello\n')
    // Owner rwx on the created handoff dir (mode 0o700 request).
    assert.equal(statSync(dir).mode & 0o700, 0o700)
  })

  test('overwrite keeps a protected backup of the previous content', (t) => {
    const dir = tmpDir(t)
    const first = writeHandoffCard(dir, 's-1', 'v1\n')
    const second = writeHandoffCard(dir, 's-1', 'v2\n')
    assert.equal(second.filePath, first.filePath)
    assert.equal(typeof second.backupPath, 'string')
    assert.ok(second.backupPath.startsWith(join(dir, '.backups')))
    assert.equal(readFileSync(second.backupPath, 'utf8'), 'v1\n')
    assert.equal(readFileSync(second.filePath, 'utf8'), 'v2\n')
  })

  test('sanitizes session ids so writes cannot escape the handoff dir', (t) => {
    const base = tmpDir(t)
    const dir = join(base, 'handoffs')
    const res = writeHandoffCard(dir, '../../etc/evil', 'x')
    assert.equal(res.sessionId, '____etc_evil')
    assert.equal(dirname(res.filePath), dir)
    assert.equal(existsSync(join(base, 'etc')), false)
    assert.equal(writeHandoffCard(dir, undefined, 'y').filePath, join(dir, 'unknown.md'))
    assert.equal(writeHandoffCard(dir, 'a/b c', 'z').sessionId, 'a_b_c')
  })

  test('nullish/zero content becomes an empty file; numbers are stringified', (t) => {
    const dir = tmpDir(t)
    for (const bad of [null, undefined, 0, '']) {
      const r = writeHandoffCard(dir, 's-empty', bad)
      assert.equal(readFileSync(r.filePath, 'utf8'), '', String(bad))
    }
    assert.equal(readFileSync(writeHandoffCard(dir, 's-num', 123).filePath, 'utf8'), '123')
  })

  test('throws when the handoff dir is missing or is an existing file', (t) => {
    const base = tmpDir(t)
    assert.throws(() => writeHandoffCard(null, 's', 'x'))
    assert.throws(() => writeHandoffCard(undefined, 's', 'x'))
    const file = join(base, 'a-file')
    writeFileSync(file, 'x')
    assert.throws(() => writeHandoffCard(file, 's', 'x'))
  })
})

describe('retireSession', () => {
  test('writes the card and ledger entry with defaults; returns counts and paths', (t) => {
    const dir = tmpDir(t, 'retire-')
    const handoffDir = join(dir, 'handoffs')
    const env = { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
    const res = retireSession({
      handoffDir, env, sessionId: 's-9', headSha: 'abc1234', createdAtIgnored: true,
      completed: 'did a; did b', openTasks: ['task:x'], keyDecisions: 'k1', nextSteps: 'n1'
    })
    assert.deepEqual(res, {
      ok: true, sessionId: 's-9', handoffFile: join(handoffDir, 's-9.md'),
      ledgerPath: join(handoffDir, 'retired-sessions.json'), retiredCount: 1
    })
    const card = readFileSync(res.handoffFile, 'utf8')
    assert.ok(card.startsWith('# Session Handoff: s-9\n'))
    assert.ok(card.includes('- head_sha: abc1234\n'))
    assert.ok(card.includes('- did a\n- did b\n'))
    assert.ok(card.includes('- task:x\n'))
    const ledgerRaw = readFileSync(res.ledgerPath, 'utf8')
    assert.ok(ledgerRaw.endsWith('\n'))
    const ledger = JSON.parse(ledgerRaw)
    assert.equal(ledger.retired.length, 1)
    const [entry] = ledger.retired
    assert.equal(entry.sessionId, 's-9')
    assert.equal(entry.reason, 'manual_retire')
    assert.equal(entry.headSha, 'abc1234')
    assert.equal(entry.handoffFile, res.handoffFile)
    assert.ok(!Number.isNaN(Date.parse(entry.retiredAt)))
  })

  test('re-retiring the same session replaces its entry instead of duplicating it', (t) => {
    const dir = tmpDir(t, 'retire-')
    const handoffDir = join(dir, 'handoffs')
    const env = { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
    retireSession({ handoffDir, env, sessionId: 's-1', reason: 'first', headSha: 'h1' })
    const again = retireSession({ handoffDir, env, sessionId: 's-1', reason: 'second', headSha: 'h2', completed: 'new work' })
    assert.equal(again.retiredCount, 1)
    const ledger = JSON.parse(readFileSync(again.ledgerPath, 'utf8'))
    assert.equal(ledger.retired[0].reason, 'second')
    assert.equal(ledger.retired[0].headSha, 'h2')
    assert.ok(readFileSync(again.handoffFile, 'utf8').includes('- new work\n'))
    const third = retireSession({ handoffDir, env, sessionId: 's-2' })
    assert.equal(third.retiredCount, 2)
  })

  test('preserves unrelated ledger entries and extra top-level keys', (t) => {
    const dir = tmpDir(t, 'retire-')
    const handoffDir = join(dir, 'handoffs')
    const env = { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
    mkdirSync(handoffDir, { recursive: true })
    writeJson(join(handoffDir, 'retired-sessions.json'), {
      schema: 'keep-me',
      retired: [{ sessionId: 'old-1', reason: 'done' }, { note: 'no-id-entry' }]
    })
    const res = retireSession({ handoffDir, env, sessionId: 's-new' })
    assert.equal(res.retiredCount, 3)
    const ledger = JSON.parse(readFileSync(res.ledgerPath, 'utf8'))
    assert.equal(ledger.schema, 'keep-me')
    assert.deepEqual(ledger.retired.map((r) => r.sessionId), ['old-1', undefined, 's-new'])
  })

  test('malformed or shapeless ledgers are reset rather than crashing', (t) => {
    for (const [label, content] of [
      ['not-json', '{broken json'],
      ['empty', ''],
      ['wrong-type', '{"retired":"nope"}\n'],
      ['bare-array', '[]\n'],
      ['bare-null', 'null\n']
    ]) {
      const dir = tmpDir(t, `retire-${label}-`)
      const handoffDir = join(dir, 'handoffs')
      const env = { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
      mkdirSync(handoffDir, { recursive: true })
      writeFileSync(join(handoffDir, 'retired-sessions.json'), content)
      const res = retireSession({ handoffDir, env, sessionId: `s-${label}`, reason: '' })
      assert.equal(res.retiredCount, 1, label)
      const ledger = JSON.parse(readFileSync(res.ledgerPath, 'utf8'))
      assert.equal(ledger.retired[0].sessionId, `s-${label}`, label)
      assert.equal(ledger.retired[0].reason, '', `${label}: explicit empty reason is kept`)
      assert.equal(ledger.retired[0].headSha, 'unknown', label)
    }
  })

  test('missing sessionId retires as unknown', (t) => {
    const dir = tmpDir(t, 'retire-')
    const handoffDir = join(dir, 'handoffs')
    const env = { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
    const res = retireSession({ handoffDir, env })
    assert.equal(res.sessionId, 'unknown')
    assert.equal(existsSync(join(handoffDir, 'unknown.md')), true)
  })
})

describe('readLatestHandoff', () => {
  const MISSING = { exists: false, filePath: null, sessionId: null, content: '', mtimeMs: 0 }

  test('falsy or non-existent dirs report not-exists with a null sessionId', (t) => {
    for (const bad of [null, undefined, '']) assert.deepEqual(readLatestHandoff(bad), MISSING)
    const dir = join(tmpDir(t, 'read-'), 'does-not-exist')
    assert.deepEqual(readLatestHandoff(dir), MISSING)
    // Even with a requested id, a missing dir yields sessionId:null (not the sanitized id).
    assert.deepEqual(readLatestHandoff(dir, { sessionId: 'req-1' }), MISSING)
  })

  test('empty dir and dir without .md files report not-exists', (t) => {
    const dir = tmpDir(t, 'read-')
    assert.deepEqual(readLatestHandoff(dir), MISSING)
    writeFileSync(join(dir, 'notes.txt'), 'hello\n')
    writeFileSync(join(dir, 'card.md.txt'), 'hello\n')
    assert.deepEqual(readLatestHandoff(dir), MISSING)
    assert.deepEqual(readLatestHandoff(dir, { sessionId: 'ghost' }), { ...MISSING, sessionId: 'ghost' })
  })

  test('returns the newest .md by mtime, ignoring newer non-md files', (t) => {
    const dir = tmpDir(t, 'read-')
    const older = join(dir, 'older.md')
    const newer = join(dir, 'newer.md')
    writeFileSync(older, 'older content\n')
    writeFileSync(newer, 'newer content\n')
    writeFileSync(join(dir, 'latest.txt'), 'not a card\n')
    setMtime(older, '2026-01-01T00:00:00.000Z')
    setMtime(newer, '2026-02-01T00:00:00.000Z')
    setMtime(join(dir, 'latest.txt'), '2026-03-01T00:00:00.000Z')
    const res = readLatestHandoff(dir)
    assert.equal(res.exists, true)
    assert.equal(res.sessionId, 'newer')
    assert.equal(res.filePath, newer)
    assert.equal(res.content, 'newer content\n')
    assert.equal(res.mtimeMs, statSync(newer).mtimeMs)
  })

  test('exact sessionId wins over newer cards and is sanitized', (t) => {
    const dir = tmpDir(t, 'read-')
    writeFileSync(join(dir, 'picked.md'), 'picked\n')
    writeFileSync(join(dir, 'newest.md'), 'newest\n')
    setMtime(join(dir, 'picked.md'), '2026-01-01T00:00:00.000Z')
    setMtime(join(dir, 'newest.md'), '2026-02-01T00:00:00.000Z')
    const res = readLatestHandoff(dir, { sessionId: 'picked' })
    assert.equal(res.content, 'picked\n')
    assert.equal(res.sessionId, 'picked')
    // Traversal-ish ids sanitize before lookup and report the sanitized id when absent.
    assert.deepEqual(
      readLatestHandoff(dir, { sessionId: '../evil' }),
      { exists: false, filePath: null, sessionId: '__evil', content: '', mtimeMs: 0 }
    )
  })

  test('falls back to a unique prefix match and reports the real filename id', (t) => {
    const dir = tmpDir(t, 'read-')
    writeFileSync(join(dir, 'sess-full-version.md'), 'full\n')
    writeFileSync(join(dir, 'other.md'), 'other\n')
    const res = readLatestHandoff(dir, { sessionId: 'sess-full' })
    assert.equal(res.exists, true)
    assert.equal(res.sessionId, 'sess-full-version')
    assert.equal(res.content, 'full\n')
    // A non-md file sharing the prefix must not match.
    const dir2 = tmpDir(t, 'read-')
    writeFileSync(join(dir2, 'pref.md.txt'), 'nope\n')
    assert.equal(readLatestHandoff(dir2, { sessionId: 'pref' }).exists, false)
  })

  test('empty-string / zero sessionId behaves like no sessionId (latest lookup)', (t) => {
    const dir = tmpDir(t, 'read-')
    writeFileSync(join(dir, 'only.md'), 'only\n')
    assert.equal(readLatestHandoff(dir, { sessionId: '' }).sessionId, 'only')
    assert.equal(readLatestHandoff(dir, { sessionId: 0 }).sessionId, 'only')
    assert.equal(readLatestHandoff(dir, {}).sessionId, 'only')
    assert.equal(readLatestHandoff(dir).sessionId, 'only')
  })

  test('a directory named *.md surfaces a read error instead of silently succeeding', (t) => {
    const dir = tmpDir(t, 'read-')
    mkdirSync(join(dir, 'dir-card.md'))
    assert.throws(() => readLatestHandoff(dir, { sessionId: 'dir-card' }))
  })
})
describe('grepSessionTranscript', () => {
  test('reports structured empty results when neither handoff nor transcript exists', (t) => {
    const home = tmpDir(t, 'grep-')
    const res = grepSessionTranscript({
      sessionId: 's-none', query: 'needle', handoffDir: join(home, 'handoffs'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' }
    })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'grep')
    assert.equal(res.sessionId, 's-none')
    assert.equal(res.query, 'needle')
    assert.deepEqual(res.terms, ['needle'])
    assert.equal(res.handoffFound, false)
    assert.deepEqual(res.transcriptStats, {
      exists: false, bytes: 0, lines: 0, mtimeMs: 0,
      path: join(home, '.gemini', 'antigravity-cli', 'brain', 's-none', '.system_generated', 'logs', 'transcript.jsonl')
    })
    assert.equal(res.sizeWarning, false)
    assert.equal(res.matchCount, 0)
    assert.deepEqual(res.matches, [])
  })

  test('normalizes query terms: lowercases, strips punctuation, drops 1-char terms', (t) => {
    const home = tmpDir(t, 'grep-')
    assert.deepEqual(
      grepSessionTranscript({ sessionId: 's', query: 'C++ CODE! a  x9  /path-1 ', handoffDir: join(home, 'handoffs', 'h'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } }).terms,
      ['code', 'x9', '/path-1']
    )
    assert.deepEqual(
      grepSessionTranscript({ sessionId: 's', query: '', handoffDir: join(home, 'handoffs', 'h'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } }).terms,
      []
    )
  })

  test('handoff matches are case-insensitive OR matches with line numbers and redaction', (t) => {
    const home = tmpDir(t, 'grep-')
    const handoffDir = join(home, 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 's-1.md'), [
      '# title',
      '- Fixed the RING ledger',
      '- unrelated line here',
      '- api_key: AbCdEf1234567890 was rotated'
    ].join('\n') + '\n')
    const res = grepSessionTranscript({ sessionId: 's-1', query: 'ring ROTATED', handoffDir, homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(res.handoffFound, true)
    assert.equal(res.matchCount, 2)
    assert.deepEqual(res.matches.map((m) => [m.source, m.line]), [['handoff', 2], ['handoff', 4]])
    assert.doesNotMatch(res.matches[1].snippet, /AbCdEf1234567890/)
    assert.match(res.matches[1].snippet, /\[REDACTED\]/)
  })

  test('transcript scan is newest-first, flattens JSONL shapes and keeps raw lines', (t) => {
    const home = tmpDir(t, 'grep-')
    const transcript = join(home, 'tx.jsonl')
    writeFileSync(transcript, [
      JSON.stringify({ role: 'assistant', content: 'older needle one' }),
      'plain needle raw line',
      JSON.stringify({ type: 'note', text: 'typed needle field' }),
      JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'array needle part' }, 'second'] }),
      JSON.stringify({ role: 'assistant' }),
      'null',
      JSON.stringify({ role: 'user', content: 'newest needle last' })
    ].join('\n') + '\n')
    const res = grepSessionTranscript({
      sessionId: 's-tx', query: 'needle', transcriptPath: transcript,
      handoffDir: join(home, 'handoffs'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' }
    })
    // Newest-first: line 7, then 4, 3, 2, 1 (cap 8 not reached).
    assert.deepEqual(res.matches.map((m) => m.line), [7, 4, 3, 2, 1])
    assert.equal(res.matches[0].snippet, '[user] newest needle last')
    assert.equal(res.matches[1].snippet, '[user] array needle part second')
    assert.equal(res.matches[2].snippet, '[note] typed needle field')
    assert.equal(res.matches[3].snippet, 'plain needle raw line')
    assert.equal(res.matches[4].snippet, '[assistant] older needle one')
  })

  test('explicit transcriptPath wins over the resolved AGY path; missing explicit path is stats-missing', (t) => {
    const home = tmpDir(t, 'grep-')
    const brainTx = join(home, '.gemini', 'antigravity-cli', 'brain', 's-brain', '.system_generated', 'logs', 'transcript.jsonl')
    mkdirSync(dirname(brainTx), { recursive: true })
    writeFileSync(brainTx, 'brain needle\n')
    const viaHome = grepSessionTranscript({ sessionId: 's-brain', query: 'needle', handoffDir: join(home, 'handoffs', 'h'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(viaHome.matchCount, 1)
    assert.equal(viaHome.transcriptStats.path, brainTx)
    const absent = join(home, 'absent.jsonl')
    const viaExplicit = grepSessionTranscript({
      sessionId: 's-brain', query: 'needle', transcriptPath: absent, handoffDir: join(home, 'handoffs', 'h'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' }
    })
    assert.equal(viaExplicit.matchCount, 0)
    assert.equal(viaExplicit.transcriptStats.path, absent)
    assert.equal(viaExplicit.transcriptStats.exists, false)
  })

  test('respects maxMatches across handoff+transcript and truncates snippets', (t) => {
    const home = tmpDir(t, 'grep-')
    const handoffDir = join(home, 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 's-1.md'), '- needle handoff line one\n- needle handoff line two\n')
    const transcript = join(home, 'tx.jsonl')
    writeFileSync(transcript, 'needle ' + 'x'.repeat(100) + '\n')
    const res = grepSessionTranscript({
      sessionId: 's-1', query: 'needle', transcriptPath: transcript, handoffDir, homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' },
      maxMatches: 2, maxCharsPerMatch: 20
    })
    assert.equal(res.matchCount, 2)
    assert.ok(res.matches.every((m) => m.source === 'handoff'))
    const long = grepSessionTranscript({
      sessionId: 's-x', query: 'needle', transcriptPath: transcript, handoffDir: join(home, 'handoffs', 'none'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' },
      maxCharsPerMatch: 20
    })
    assert.equal(long.matches[0].snippet.length, 20)
    assert.ok(long.matches[0].snippet.endsWith('...'))
  })

  test('empty query matches every non-empty line (bounded); whitespace collapses in snippets', (t) => {
    const home = tmpDir(t, 'grep-')
    const handoffDir = join(home, 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 's-1.md'), '-   spaced    out   content\n\nsecond\tline\n')
    const res = grepSessionTranscript({ sessionId: 's-1', query: '!', handoffDir, homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(res.matchCount, 2)
    assert.equal(res.matches[0].snippet, '- spaced out content')
    assert.equal(res.matches[1].snippet, 'second line')
  })

  test('flags sizeWarning only at >= 60KB and reports real stats', (t) => {
    const home = tmpDir(t, 'grep-')
    const big = join(home, 'big.jsonl')
    writeFileSync(big, JSON.stringify({ role: 'assistant', content: 'x'.repeat(61_000) + ' needle' }) + '\n')
    const res = grepSessionTranscript({
      sessionId: 's-big', query: 'needle', transcriptPath: big, handoffDir: join(home, 'handoffs', 'h'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' }
    })
    assert.equal(res.sizeWarning, true)
    assert.equal(res.transcriptStats.exists, true)
    assert.ok(res.transcriptStats.bytes >= 60_000)
    assert.equal(res.transcriptStats.lines, 1)
    assert.equal(res.matchCount, 1)
  })
})

describe('grepAllSessionTranscripts', () => {
  test('scans handoff-only and brain-only sessions newest-first with per-session cap of 3', (t) => {
    const home = tmpDir(t, 'grep-all-')
    const handoffDir = join(home, 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 'aa-session.md'), '- needle a1\n- needle a2\n- needle a3\n- needle a4\n')
    const brainTx = (id) => join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
    mkdirSync(dirname(brainTx('bb-session')), { recursive: true })
    writeFileSync(brainTx('bb-session'), 'needle brain newest\n')
    mkdirSync(dirname(brainTx('cc-session')), { recursive: true })
    writeFileSync(brainTx('cc-session'), 'needle brain oldest\n')
    setMtime(join(handoffDir, 'aa-session.md'), '2026-02-01T00:00:00.000Z')
    setMtime(brainTx('bb-session'), '2026-03-01T00:00:00.000Z')
    setMtime(brainTx('cc-session'), '2026-01-01T00:00:00.000Z')

    const res = grepAllSessionTranscripts({ query: 'needle', handoffDir, homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'grep-all')
    assert.equal(res.totalSessions, 3)
    assert.equal(res.sessionsScanned, 3)
    // bb (newest) first, then aa capped at 3 matches, then cc.
    assert.deepEqual(res.matches.map((m) => m.sessionId), ['bb-session', 'aa-session', 'aa-session', 'aa-session', 'cc-session'])
    assert.equal(res.matchCount, 5)
    assert.equal(res.matches[0].source, 'transcript')
    assert.equal(res.matches[1].source, 'handoff')
  })

  test('a session present in both stores is counted once and pools its matches up to the cap', (t) => {
    const home = tmpDir(t, 'grep-all-')
    const handoffDir = join(home, 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 'both-session.md'), '- needle from card\n- needle card two\n')
    const tx = join(home, '.gemini', 'antigravity-cli', 'brain', 'both-session', '.system_generated', 'logs', 'transcript.jsonl')
    mkdirSync(dirname(tx), { recursive: true })
    writeFileSync(tx, 'needle from transcript\nneedle transcript two\n')
    const res = grepAllSessionTranscripts({ query: 'needle', handoffDir, homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(res.totalSessions, 1)
    assert.equal(res.matchCount, 3)
    assert.deepEqual(res.matches.map((m) => m.source), ['handoff', 'handoff', 'transcript'])
  })

  test('empty stores yield zeroed results; global maxMatches stops scanning early', (t) => {
    const home = tmpDir(t, 'grep-all-')
    const res = grepAllSessionTranscripts({ query: 'needle', handoffDir: join(home, 'handoffs', 'absent'), homeDir: home, env: { SWARM_STATE_DIR: home, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.deepEqual(
      { totalSessions: res.totalSessions, sessionsScanned: res.sessionsScanned, matchCount: res.matchCount, matches: res.matches },
      { totalSessions: 0, sessionsScanned: 0, matchCount: 0, matches: [] }
    )
  })
})

describe('buildReadOnlyAskCommand', () => {
  test('validates sessionId then question before cli dispatch', () => {
    assert.throws(() => buildReadOnlyAskCommand(), /sessionId is required/)
    assert.throws(() => buildReadOnlyAskCommand({ question: 'q' }), /sessionId is required/)
    assert.throws(() => buildReadOnlyAskCommand({ sessionId: '', question: 'q' }), /sessionId is required/)
    assert.throws(() => buildReadOnlyAskCommand({ sessionId: 's' }), /question is required/)
    assert.throws(() => buildReadOnlyAskCommand({ sessionId: 's', question: '   ' }), /question is required/)
    // Question errors take precedence over unsupported cli.
    assert.throws(() => buildReadOnlyAskCommand({ sessionId: 's', cli: 'codex' }), /question is required/)
  })

  test('rejects non-agy cli with a grep-mode hint', () => {
    assert.throws(
      () => buildReadOnlyAskCommand({ sessionId: 's', question: 'q?', cli: 'codex' }),
      /Unsupported cli for direct read-only resume: codex \(use --mode grep for \$0 search\)/
    )
  })

  test('builds the bounded agy command with trimmed wrapped prompt and default timeout', (t) => {
    const home = tmpDir(t, 'askcmd-')
    const res = buildReadOnlyAskCommand({ sessionId: 's-1', question: '  what changed?  ', homeDir: home })
    assert.equal(res.command, 'agy')
    assert.deepEqual(res.args.slice(0, 3), ['--conversation', 's-1', '--print-timeout'])
    assert.equal(res.args[3], '120s')
    assert.equal(res.args[4], '-p')
    const expectedPrompt = 'READ-ONLY CLARIFICATION (do NOT edit files, do NOT run tools). what changed? Reply concisely in <=5 bullets.'
    assert.equal(res.prompt, expectedPrompt)
    assert.equal(res.args[5], expectedPrompt)
    assert.equal(res.sizeWarning, false)
    assert.deepEqual(res.stats, {
      exists: false, bytes: 0, lines: 0, mtimeMs: 0,
      path: join(home, '.gemini', 'antigravity-cli', 'brain', 's-1', '.system_generated', 'logs', 'transcript.jsonl')
    })
  })

  test('timeout handling: custom values used, 0/NaN/garbage fall back to 120s; numeric session stringified', (t) => {
    const home = tmpDir(t, 'askcmd-')
    const timeoutOf = (timeoutSec, sessionId = 's') =>
      buildReadOnlyAskCommand({ sessionId, question: 'q', timeoutSec, homeDir: home }).args[3]
    assert.equal(timeoutOf(45), '45s')
    assert.equal(timeoutOf('30'), '30s')
    assert.equal(timeoutOf(0), '120s')
    assert.equal(timeoutOf(Number.NaN), '120s')
    assert.equal(timeoutOf('junk'), '120s')
    assert.equal(timeoutOf(undefined), '120s')
    assert.equal(buildReadOnlyAskCommand({ sessionId: 123, question: 'q', homeDir: home }).args[1], '123')
  })

  test('explicit transcriptPath drives stats and the >=60KB sizeWarning', (t) => {
    const home = tmpDir(t, 'askcmd-')
    const small = join(home, 'small.jsonl')
    writeFileSync(small, '{"role":"assistant","content":"hi"}\n')
    const smallRes = buildReadOnlyAskCommand({ sessionId: 's', question: 'q', transcriptPath: small, homeDir: home })
    assert.equal(smallRes.stats.exists, true)
    assert.equal(smallRes.stats.path, small)
    assert.equal(smallRes.sizeWarning, false)
    const big = join(home, 'big.jsonl')
    writeFileSync(big, 'x'.repeat(61_000))
    const bigRes = buildReadOnlyAskCommand({ sessionId: 's', question: 'q', transcriptPath: big, homeDir: home })
    assert.equal(bigRes.sizeWarning, true)
    assert.ok(bigRes.stats.bytes >= 60_000)
  })
})
describe('swarm-handoff CLI / help and write', () => {
  test('--help and -h print usage, exit 0 and write nothing', (t) => {
    const sb = sandbox(t)
    for (const flag of ['--help', '-h']) {
      const res = sb.run([flag, '--handoff-dir', sb.handoffDir])
      assert.equal(res.status, 0, res.stderr)
      assert.equal(res.stderr, '')
      assert.match(res.stdout, /Usage: swarm handoff \[options\]/)
      for (const opt of ['--from', '--completed', '--open', '--decisions', '--next', '--read', '--retire', '--reason', '--handoff-dir', '--json']) {
        assert.ok(res.stdout.includes(opt), opt)
      }
    }
    assert.equal(existsSync(sb.handoffDir), false)
  })

  test('text write saves a card with all sections and reports path + line count', (t) => {
    const sb = sandbox(t)
    const res = sb.run([
      '--from', 's-1', '--handoff-dir', sb.handoffDir,
      '--completed', 'did a; did b', '--open', 'task one; task two',
      '--decisions', 'chose x', '--next', 'next a; next b'
    ])
    assert.equal(res.status, 0, res.stderr)
    // detectHeadSha failures leak git's own diagnostic to stderr; stdout stays clean.
    assert.match(res.stderr, /fatal: not a git repository/)
    const file = join(sb.handoffDir, 's-1.md')
    assert.equal(res.stdout, `swarm handoff: saved ${file} (14 lines)\n`)
    const card = readFileSync(file, 'utf8')
    assert.ok(card.startsWith('# Session Handoff: s-1\n'))
    assert.ok(card.includes('- head_sha: unknown\n')) // non-git MPW_DIR
    assert.match(card, /- created_at: \d{4}-\d{2}-\d{2}T/)
    assert.ok(card.includes('## Completed\n- did a\n- did b\n'))
    assert.ok(card.includes('## Open Tasks / Cases\n- task one\n- task two\n'))
    assert.ok(card.includes('## Key Decisions\n- chose x\n'))
    assert.ok(card.includes('## Next Steps\n- next a\n- next b\n'))
  })

  test('--json write returns ok/filePath/sessionId/backupPath/lines and no extra keys', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--from', 's-json', '--handoff-dir', sb.handoffDir, '--completed', 'only', '--json'])
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.deepEqual(data, {
      ok: true, filePath: join(sb.handoffDir, 's-json.md'), sessionId: 's-json', backupPath: null, lines: 11
    })
    const card = readFileSync(data.filePath, 'utf8')
    assert.equal(card.trim().split('\n').length, 11)
  })

  test('overwriting via CLI reports a backup containing the previous card', (t) => {
    const sb = sandbox(t)
    const mk = (done) => sb.run(['--from', 's-1', '--handoff-dir', sb.handoffDir, '--completed', done, '--json'])
    const first = JSON.parse(mk('v1').stdout)
    const second = JSON.parse(mk('v2').stdout)
    assert.equal(first.backupPath, null)
    assert.equal(typeof second.backupPath, 'string')
    assert.ok(second.backupPath.startsWith(join(sb.handoffDir, '.backups')))
    assert.ok(readFileSync(second.backupPath, 'utf8').includes('- v1\n'))
    assert.ok(readFileSync(second.filePath, 'utf8').includes('- v2\n'))
  })

  test('omitted --from (including a valueless trailing --from) generates a timestamped session id', (t) => {
    const sb = sandbox(t)
    const pattern = /^session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.md$/
    const implicit = sb.run(['--handoff-dir', sb.handoffDir])
    assert.equal(implicit.status, 0, implicit.stderr)
    assert.match(readdirSync(sb.handoffDir)[0], pattern)
    rmSync(sb.handoffDir, { recursive: true, force: true })
    const trailing = sb.run(['--handoff-dir', sb.handoffDir, '--from'])
    assert.equal(trailing.status, 0, trailing.stderr)
    assert.match(readdirSync(sb.handoffDir)[0], pattern)
  })

  test('default handoff dir follows SWARM_STATE_ROOT, else HOME/.local/state/curl-ai-bridge', (t) => {
    const sb = sandbox(t)
    const viaState = sb.run(['--from', 's-default'])
    assert.equal(viaState.status, 0, viaState.stderr)
    assert.ok(existsSync(join(sb.stateRoot, 'handoffs', 's-default.md')))
    const viaHome = runHandoff(['--from', 's-home'], { home: sb.home, mpwDir: sb.mpwDir, SWARM_STATE_ROOT: undefined })
    assert.equal(viaHome.status, 0, viaHome.stderr)
    assert.ok(existsSync(join(sb.home, '.local', 'state', 'curl-ai-bridge', 'handoffs', 's-home.md')))
  })

  test('session ids are sanitized for the filename and card title', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--from', 'a/b c:d', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    const file = join(sb.handoffDir, 'a_b_c_d.md')
    assert.equal(res.stdout, `swarm handoff: saved ${file} (11 lines)\n`)
    assert.ok(readFileSync(file, 'utf8').startsWith('# Session Handoff: a_b_c_d\n'))
    assert.deepEqual(readdirSync(sb.handoffDir), ['a_b_c_d.md'])
  })

  test('valueless trailing flags fall back to defaults without crashing', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--from', 's-bare', '--handoff-dir', sb.handoffDir, '--completed'])
    assert.equal(res.status, 0, res.stderr)
    assert.ok(readFileSync(join(sb.handoffDir, 's-bare.md'), 'utf8').includes('## Completed\n- none\n'))
  })

  test('first occurrence of a repeated flag wins; unknown flags are ignored', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--from', 'first', '--from', 'second', '--bogus', 'whatever', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(readdirSync(sb.handoffDir), ['first.md'])
  })

  test('a flag consumes the next token even when it looks like another flag', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--from', 's-flag', '--handoff-dir', sb.handoffDir, '--completed', '--json'])
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout) // --json was both this flag's value and an active flag
    assert.equal(data.sessionId, 's-flag')
    assert.ok(readFileSync(data.filePath, 'utf8').includes('- --json\n'))
  })
})

describe('swarm-handoff CLI / auto open-tasks detection', () => {
  function seedQueue(stateRoot) {
    writeJson(join(stateRoot, 'queue', 'active', 't1.json'), { taskId: 't-7', priority: 'P1', state: 'in_progress' })
    writeJson(join(stateRoot, 'queue', 'active', 't2.json'), { taskId: 't-8', state: 'todo' })
    writeJson(join(stateRoot, 'queue', 'active', 't3.json'), { taskId: 't-done', priority: 'P0', state: 'done' })
    writeJson(join(stateRoot, 'queue', 'active', 'bad.json'), '{not json')
    writeFileSync(join(stateRoot, 'queue', 'active', 'notes.txt'), 'ignored')
    writeJson(join(stateRoot, 'queue', 'cases', 'c1.json'), { id: 'c-3', state: 'open_case', options: [{}, {}] })
    writeJson(join(stateRoot, 'queue', 'cases', 'c2.json'), { id: 'c-4', state: 'open_case' })
    writeJson(join(stateRoot, 'queue', 'cases', 'c3.json'), { id: 'c-closed', state: 'closed', options: [{}] })
  }

  test('without --open, open tasks/cases are auto-detected from the state root queue', (t) => {
    const sb = sandbox(t)
    seedQueue(sb.stateRoot)
    const res = sb.run(['--from', 's-auto', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    const card = readFileSync(join(sb.handoffDir, 's-auto.md'), 'utf8')
    for (const expected of ['- task:t-7 (P1, in_progress)', '- task:t-8 (P2, todo)', '- case:c-3 (2 opts)', '- case:c-4 (0 opts)']) {
      assert.ok(card.includes(expected), expected)
    }
    for (const excluded of ['t-done', 'c-closed']) assert.ok(!card.includes(excluded), excluded)
    // Tasks are listed before cases, and everything sits in its own section.
    const openSection = card.slice(card.indexOf('## Open Tasks / Cases'), card.indexOf('## Key Decisions'))
    assert.ok(openSection.indexOf('task:t-7') < openSection.indexOf('case:c-3'))
    assert.ok(!openSection.includes('did'))
  })

  test('Generation-2 queue discovery reads only canonical queue and cases directories', (t) => {
    const sb = sandbox(t)
    const canonicalQueue = join(sb.stateRoot, 'active', 'queue', 'active')
    const canonicalCases = join(sb.stateRoot, 'active', 'queue', 'cases')
    const legacyQueue = join(sb.stateRoot, 'queue', 'active')
    const legacyCases = join(sb.stateRoot, 'queue', 'cases')
    writeJson(join(canonicalQueue, 'canonical.json'), { taskId: 'canonical-task', priority: 'P1', state: 'todo' })
    writeJson(join(canonicalCases, 'canonical-case.json'), { id: 'canonical-case', state: 'open_case', options: [{}] })
    writeJson(join(legacyQueue, 'legacy.json'), { taskId: 'legacy-task', priority: 'P0', state: 'todo' })
    writeJson(join(legacyCases, 'legacy-case.json'), { id: 'legacy-case', state: 'open_case', options: [{}, {}] })
    const canonicalHandoffs = join(sb.stateRoot, 'active', 'handoffs')
    const res = sb.run(['--from', 's-canonical', '--handoff-dir', canonicalHandoffs, '--json'], {
      SWARM_STATE_LAYOUT: 'canonical',
      SWARM_MIGRATION_GENERATION: '2',
      SWARM_MIGRATION_MANIFEST_ROOT: join(sb.home, 'manifest'),
      SWARM_MIGRATION_WITNESS_ROOT: join(sb.home, 'witness')
    })
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    const card = readFileSync(data.filePath, 'utf8')
    assert.match(card, /canonical-task/)
    assert.match(card, /canonical-case/)
    assert.doesNotMatch(card, /legacy-task|legacy-case/)
  })

  test('explicit --open overrides auto-detection; empty --open falls back to it', (t) => {
    const sb = sandbox(t)
    seedQueue(sb.stateRoot)
    sb.run(['--from', 's-explicit', '--handoff-dir', sb.handoffDir, '--open', 'manual task'])
    const explicit = readFileSync(join(sb.handoffDir, 's-explicit.md'), 'utf8')
    assert.ok(explicit.includes('- manual task\n'))
    assert.ok(!explicit.includes('task:t-7'))
    sb.run(['--from', 's-empty-open', '--handoff-dir', sb.handoffDir, '--open', ''])
    const empty = readFileSync(join(sb.handoffDir, 's-empty-open.md'), 'utf8')
    assert.ok(empty.includes('- task:t-7 (P1, in_progress)'))
  })

  test('missing queue dirs yield "- none" and >5 queue files stay bounded to 5 bullets', (t) => {
    const sb = sandbox(t)
    sb.run(['--from', 's-none', '--handoff-dir', sb.handoffDir])
    assert.ok(readFileSync(join(sb.handoffDir, 's-none.md'), 'utf8').includes('## Open Tasks / Cases\n- none\n'))
    for (let i = 0; i < 7; i += 1) {
      writeJson(join(sb.stateRoot, 'queue', 'active', `cap-${i}.json`), { taskId: `cap-${i}`, state: 'todo' })
    }
    sb.run(['--from', 's-cap', '--handoff-dir', sb.handoffDir])
    const card = readFileSync(join(sb.handoffDir, 's-cap.md'), 'utf8')
    assert.equal((card.match(/- task:cap-/g) || []).length, 5)
  })

  test('records with missing id fields are formatted literally (task:undefined / case:undefined)', (t) => {
    const sb = sandbox(t)
    writeJson(join(sb.stateRoot, 'queue', 'active', 'bare.json'), { state: 'todo' })
    writeJson(join(sb.stateRoot, 'queue', 'cases', 'bare-case.json'), { state: 'open_case', options: [1] })
    sb.run(['--from', 's-bare', '--handoff-dir', sb.handoffDir])
    const card = readFileSync(join(sb.handoffDir, 's-bare.md'), 'utf8')
    assert.ok(card.includes('- task:undefined (P2, todo)'))
    assert.ok(card.includes('- case:undefined (1 opts)'))
  })
})

describe('swarm-handoff CLI / head sha detection', () => {
  function git(args, cwd) {
    const res = spawnSync('git', args, { encoding: 'utf8', cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    assert.equal(res.status, 0, res.stderr)
    return res.stdout.trim()
  }

  test('uses the short HEAD sha of MPW_DIR (root or any subdir of a git repo)', (t) => {
    const sb = sandbox(t)
    const repo = join(sb.home, 'repo')
    mkdirSync(join(repo, 'sub', 'deep'), { recursive: true })
    git(['init', '-q', repo], sb.home)
    git(['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], sb.home)
    const expected = git(['-C', repo, 'rev-parse', '--short', 'HEAD'], sb.home)
    assert.match(expected, /^[0-9a-f]{7,}$/)

    sb.run(['--from', 's-git-root', '--handoff-dir', sb.handoffDir], { MPW_DIR: repo })
    assert.ok(readFileSync(join(sb.handoffDir, 's-git-root.md'), 'utf8').includes(`- head_sha: ${expected}\n`))

    sb.run(['--from', 's-git-sub', '--handoff-dir', sb.handoffDir], { MPW_DIR: join(repo, 'sub', 'deep') })
    assert.ok(readFileSync(join(sb.handoffDir, 's-git-sub.md'), 'utf8').includes(`- head_sha: ${expected}\n`))
  })

  test('falls back to "unknown" for a non-git or non-existent MPW_DIR', (t) => {
    const sb = sandbox(t)
    sb.run(['--from', 's-nogit', '--handoff-dir', sb.handoffDir], { MPW_DIR: sb.home })
    assert.ok(readFileSync(join(sb.handoffDir, 's-nogit.md'), 'utf8').includes('- head_sha: unknown\n'))
    sb.run(['--from', 's-missing', '--handoff-dir', sb.handoffDir], { MPW_DIR: join(sb.home, 'no-such-dir') })
    assert.ok(readFileSync(join(sb.handoffDir, 's-missing.md'), 'utf8').includes('- head_sha: unknown\n'))
  })
})
describe('swarm-handoff CLI / --read', () => {
  test('text mode prints the friendly message when no card exists', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--read', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, 'swarm handoff: no handoff card found\n')
  })

  test('--json reports not-exists for missing dirs and for unknown sessions in existing dirs', (t) => {
    const sb = sandbox(t)
    const missingDir = sb.run(['--read', '--handoff-dir', sb.handoffDir, '--json'])
    assert.deepEqual(JSON.parse(missingDir.stdout), { exists: false, filePath: null, sessionId: null, content: '', mtimeMs: 0 })
    mkdirSync(sb.handoffDir, { recursive: true })
    const ghost = sb.run(['--read', '--from', 'ghost', '--handoff-dir', sb.handoffDir, '--json'])
    assert.deepEqual(JSON.parse(ghost.stdout), { exists: false, filePath: null, sessionId: 'ghost', content: '', mtimeMs: 0 })
  })

  test('text mode prints the newest card verbatim', (t) => {
    const sb = sandbox(t)
    mkdirSync(sb.handoffDir, { recursive: true })
    writeFileSync(join(sb.handoffDir, 'older.md'), 'older card\n')
    writeFileSync(join(sb.handoffDir, 'newer.md'), 'newer card content\n')
    setMtime(join(sb.handoffDir, 'older.md'), '2026-01-01T00:00:00.000Z')
    setMtime(join(sb.handoffDir, 'newer.md'), '2026-02-01T00:00:00.000Z')
    const res = sb.run(['--read', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, 'newer card content\n')
  })

  test('--from selects an exact older card, else a unique prefix; --json reports the real id', (t) => {
    const sb = sandbox(t)
    mkdirSync(sb.handoffDir, { recursive: true })
    writeFileSync(join(sb.handoffDir, 'picked.md'), 'picked card\n')
    writeFileSync(join(sb.handoffDir, 'sess-full-version.md'), 'full card\n')
    setMtime(join(sb.handoffDir, 'picked.md'), '2026-01-01T00:00:00.000Z')
    setMtime(join(sb.handoffDir, 'sess-full-version.md'), '2026-02-01T00:00:00.000Z')

    const exact = sb.run(['--read', '--from', 'picked', '--handoff-dir', sb.handoffDir])
    assert.equal(exact.stdout, 'picked card\n')

    const prefix = JSON.parse(sb.run(['--read', '--from', 'sess-full', '--handoff-dir', sb.handoffDir, '--json']).stdout)
    assert.equal(prefix.exists, true)
    assert.equal(prefix.sessionId, 'sess-full-version')
    assert.equal(prefix.content, 'full card\n')
    assert.equal(prefix.filePath, join(sb.handoffDir, 'sess-full-version.md'))
    assert.equal(prefix.mtimeMs, statSync(prefix.filePath).mtimeMs)
  })

  test('--read never writes a card (even with --from and write flags present)', (t) => {
    const sb = sandbox(t)
    mkdirSync(sb.handoffDir, { recursive: true })
    const res = sb.run(['--read', '--from', 'ghost', '--completed', 'should not save', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, 'swarm handoff: no handoff card found\n')
    assert.deepEqual(readdirSync(sb.handoffDir), [])
  })

  test('round-trip: a card written by the CLI can be read back by --read --from', (t) => {
    const sb = sandbox(t)
    sb.run(['--from', 'rt-1', '--handoff-dir', sb.handoffDir, '--completed', 'round trip done'])
    const written = readFileSync(join(sb.handoffDir, 'rt-1.md'), 'utf8')
    const res = sb.run(['--read', '--from', 'rt-1', '--handoff-dir', sb.handoffDir])
    assert.equal(res.stdout, written)
  })
})

describe('swarm-handoff CLI / --retire', () => {
  test('text mode retires with the default reason and reports the running total', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--retire', '--from', 's-1', '--handoff-dir', sb.handoffDir, '--completed', 'finished'])
    assert.equal(res.status, 0, res.stderr)
    const file = join(sb.handoffDir, 's-1.md')
    assert.equal(res.stdout, `swarm retire: retired s-1 -> ${file} (total retired: 1)\n`)
    assert.ok(readFileSync(file, 'utf8').includes('- finished\n'))
    const ledger = JSON.parse(readFileSync(join(sb.handoffDir, 'retired-sessions.json'), 'utf8'))
    assert.equal(ledger.retired.length, 1)
    assert.equal(ledger.retired[0].reason, 'manual_retire')
    assert.equal(ledger.retired[0].headSha, 'unknown')
    assert.equal(ledger.retired[0].handoffFile, file)
    assert.ok(!Number.isNaN(Date.parse(ledger.retired[0].retiredAt)))
  })

  test('--json returns the retire result (no lines key) and honors --reason and section flags', (t) => {
    const sb = sandbox(t)
    const res = sb.run([
      '--retire', '--from', 's-2', '--handoff-dir', sb.handoffDir, '--reason', 'context_switch',
      '--completed', 'c1; c2', '--decisions', 'd1', '--next', 'n1; n2', '--open', 'o1', '--json'
    ])
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.deepEqual(data, {
      ok: true, sessionId: 's-2', handoffFile: join(sb.handoffDir, 's-2.md'),
      ledgerPath: join(sb.handoffDir, 'retired-sessions.json'), retiredCount: 1
    })
    const card = readFileSync(data.handoffFile, 'utf8')
    assert.ok(card.includes('- c1\n- c2\n'))
    assert.ok(card.includes('- o1\n'))
    assert.ok(card.includes('- d1\n'))
    assert.ok(card.includes('- n1\n- n2\n'))
    const ledger = JSON.parse(readFileSync(data.ledgerPath, 'utf8'))
    assert.equal(ledger.retired[0].reason, 'context_switch')
  })

  test('re-retiring replaces the ledger entry; retiring another session increments the total', (t) => {
    const sb = sandbox(t)
    const retire = (id, reason) => sb.run(['--retire', '--from', id, '--handoff-dir', sb.handoffDir, '--reason', reason, '--json'])
    assert.equal(JSON.parse(retire('s-1', 'first').stdout).retiredCount, 1)
    const again = JSON.parse(retire('s-1', 'second').stdout)
    assert.equal(again.retiredCount, 1)
    let ledger = JSON.parse(readFileSync(again.ledgerPath, 'utf8'))
    assert.equal(ledger.retired[0].reason, 'second')
    assert.equal(JSON.parse(retire('s-2', 'other').stdout).retiredCount, 2)
    ledger = JSON.parse(readFileSync(join(sb.handoffDir, 'retired-sessions.json'), 'utf8'))
    assert.deepEqual(ledger.retired.map((r) => r.sessionId).sort(), ['s-1', 's-2'])
  })

  test('a malformed pre-existing ledger is reset on retire', (t) => {
    const sb = sandbox(t)
    mkdirSync(sb.handoffDir, { recursive: true })
    writeFileSync(join(sb.handoffDir, 'retired-sessions.json'), '{oops not json')
    const res = sb.run(['--retire', '--from', 's-1', '--handoff-dir', sb.handoffDir, '--json'])
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.retiredCount, 1)
    assert.equal(JSON.parse(readFileSync(data.ledgerPath, 'utf8')).retired[0].sessionId, 's-1')
  })

  test('retire auto-detects open tasks from the queue when --open is omitted', (t) => {
    const sb = sandbox(t)
    writeJson(join(sb.stateRoot, 'queue', 'active', 't1.json'), { taskId: 't-9', priority: 'P3', state: 'todo' })
    const res = sb.run(['--retire', '--from', 's-auto', '--handoff-dir', sb.handoffDir])
    assert.equal(res.status, 0, res.stderr)
    assert.ok(readFileSync(join(sb.handoffDir, 's-auto.md'), 'utf8').includes('- task:t-9 (P3, todo)\n'))
  })

  test('retire sanitizes traversal session ids into the handoff dir', (t) => {
    const sb = sandbox(t)
    const res = sb.run(['--retire', '--from', '../evil', '--handoff-dir', sb.handoffDir, '--json'])
    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.sessionId, '__evil')
    assert.equal(dirname(data.handoffFile), sb.handoffDir)
    assert.equal(existsSync(join(sb.home, 'evil.md')), false)
  })
})





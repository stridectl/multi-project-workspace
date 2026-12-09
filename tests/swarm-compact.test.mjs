import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compactSessionFile,
  compactTurns,
  isCanonicalEnvelope,
  parseJsonl,
  verifyCompactionIntegrity
} from '../apps/api/src/toolchain/dispatch/session-compactor.js'

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-compact.mjs', import.meta.url))

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeSession(dir, turns, name = 'session.jsonl') {
  const file = join(dir, name)
  writeFileSync(file, `${turns.map((t) => JSON.stringify(t)).join('\n')}\n`, 'utf8')
  return file
}

function sampleTurns(count = 7) {
  return Array.from({ length: count }, (_, i) => ({
    role: 'user',
    prompt: `Task ${i + 1}`,
    reply: `Done ${i + 1}`
  }))
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd })
}

describe('swarm-compact.mjs / CLI', () => {
  test('--help prints usage and exits 0 without touching files', (t) => {
    const root = tmpDir(t, 'swarm-compact-help-')

    const res = runCli(['--help'], root)

    assert.equal(res.status, 0)
    assert.match(res.stdout, /Usage: node scripts\/swarm-compact\.mjs/)
    assert.match(res.stdout, /--keep-recent/)
    assert.match(res.stdout, /--max-chars/)
    assert.match(res.stdout, /--json/)
    assert.deepEqual(readdirSync(root), [])
  })

  test('exits 1 and reports usage when --file is missing', () => {
    const res = runCli([])

    assert.equal(res.status, 1)
    assert.match(res.stderr, /missing --file/)
    assert.equal(res.stdout, '')
  })

  test('dry-run (default) previews counts but leaves the session file untouched', (t) => {
    const root = tmpDir(t, 'swarm-compact-dry-')
    const file = writeSession(root, sampleTurns())
    const before = readFileSync(file, 'utf8')

    const res = runCli(['--file', file])

    assert.equal(res.status, 0)
    assert.match(res.stdout, /^compact: 7 -> 5 turns \(folded 3\)\n$/)
    assert.equal(readFileSync(file, 'utf8'), before)
  })

  test('--apply writes the compacted JSONL, keeps a checksummed backup, and reports integrity', (t) => {
    const root = tmpDir(t, 'swarm-compact-apply-')
    const file = writeSession(root, sampleTurns())
    const before = readFileSync(file, 'utf8')

    const res = runCli(['--file', file, '--apply', '--json'])
    assert.equal(res.status, 0, res.stderr)

    const out = JSON.parse(res.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.apply, true)
    assert.equal(out.compacted, true)
    assert.deepEqual([out.beforeCount, out.afterCount, out.foldedCount], [7, 5, 3])
    assert.equal(out.preservedEnvelopes, 0)
    assert.equal(out.integrity.ok, true)
    assert.equal(existsSync(out.backupPath), true)
    assert.equal(readFileSync(out.backupPath, 'utf8'), before)

    const compacted = parseJsonl(readFileSync(file, 'utf8'))
    assert.equal(compacted.length, 5)
    assert.equal(compacted[0].role, 'summary')
    assert.equal(compacted[0].compactedTurns, 3)
    assert.equal(compacted[1].prompt, 'Task 4')
    assert.equal(compacted[4].prompt, 'Task 7')
  })

  test('--keep-recent and --max-chars are honored on apply', (t) => {
    const root = tmpDir(t, 'swarm-compact-opts-')
    const file = writeSession(root, sampleTurns())

    const res = runCli(['--file', file, '--apply', '--json', '--keep-recent', '2', '--max-chars', '60'])
    assert.equal(res.status, 0, res.stderr)

    const out = JSON.parse(res.stdout)
    assert.deepEqual([out.beforeCount, out.afterCount, out.foldedCount], [7, 3, 5])

    const compacted = parseJsonl(readFileSync(file, 'utf8'))
    assert.equal(compacted[0].compactedTurns, 5)
    assert.ok(compacted[0].reply.length <= 60)
    assert.ok(compacted[0].reply.endsWith('...'))
    assert.equal(compacted[1].prompt, 'Task 6')
    assert.equal(compacted[2].prompt, 'Task 7')
  })

  test('missing session file exits 1 and the JSON report carries the reason', (t) => {
    const root = tmpDir(t, 'swarm-compact-missing-')
    const absent = join(root, 'absent.jsonl')

    const plain = runCli(['--file', absent, '--apply'])
    assert.equal(plain.status, 1)

    const res = runCli(['--file', absent, '--apply', '--json'])
    assert.equal(res.status, 1)

    const out = JSON.parse(res.stdout)
    assert.equal(out.ok, false)
    assert.match(out.reason, /session_file_not_found/)
    assert.equal(existsSync(join(root, '.backups')), false)
  })
})

describe('swarm-compact.mjs / compactTurns', () => {
  test('leaves turn lists within the keepRecent window untouched', () => {
    const turns = sampleTurns(4)

    const res = compactTurns(turns, { keepRecent: 4 })

    assert.equal(res.compacted, false)
    assert.equal(res.beforeCount, 4)
    assert.equal(res.afterCount, 4)
    assert.equal(res.foldedCount, 0)
    assert.deepEqual(res.turns, turns)
    assert.deepEqual(compactTurns([], { keepRecent: 4 }).turns, [])
  })

  test('preserves canonical envelopes verbatim and passes integrity', () => {
    const envelope = { schema: 'wakeup/pack/v1', payload: { ok: true } }
    const turns = [
      ...sampleTurns(2),
      envelope,
      ...sampleTurns(4).slice(0, 2),
      ...sampleTurns(3).map((t, i) => ({ ...t, prompt: `Tail ${i + 1}` }))
    ]
    // 2 + 1 + 2 + 3 = 8 turns, keepRecent 2
    assert.equal(turns.length, 8)
    assert.equal(isCanonicalEnvelope(envelope), true)

    const res = compactTurns(turns, { keepRecent: 2 })
    assert.equal(res.compacted, true)
    assert.equal(res.preservedEnvelopes, 1)
    assert.equal(res.foldedCount, 5)
    assert.equal(res.afterCount, 4)
    assert.deepEqual(res.turns.find((t) => t.schema === 'wakeup/pack/v1'), envelope)
    assert.deepEqual(verifyCompactionIntegrity(turns, res.turns), {
      ok: true,
      envelopesTotal: 1,
      preservedCount: 1,
      lost: []
    })
  })

  test('verifyCompactionIntegrity fails closed when an envelope is lost', () => {
    const envelope = { schema: 'wakeup/pack/v1', payload: { ok: true } }
    const compacted = sampleTurns(3)

    const res = verifyCompactionIntegrity([envelope, ...sampleTurns(2)], compacted)

    assert.equal(res.ok, false)
    assert.equal(res.envelopesTotal, 1)
    assert.equal(res.preservedCount, 0)
    assert.deepEqual(res.lost, ['wakeup/pack/v1'])
  })
})

describe('swarm-compact.mjs / compactSessionFile', () => {
  test('reports a structured failure for a missing file and writes nothing', (t) => {
    const root = tmpDir(t, 'swarm-compact-nofile-')
    const file = join(root, 'absent.jsonl')

    const res = compactSessionFile(file, { apply: true })

    assert.equal(res.ok, false)
    assert.match(res.reason, /session_file_not_found/)
    assert.deepEqual(readdirSync(root), [])
  })
})
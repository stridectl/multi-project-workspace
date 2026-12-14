// Objective: Cover the read-only `swarm ask` CLI surfaces: handoff/transcript grep,
// --all, --parent-slot, --offload transforms, and the bounded --mode llm path.
// Requirements: every test runs the real CLI against throwaway temp directories and a
// fake `agy` on PATH; no network and no real state/home writes.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'scripts/swarm-ask.mjs')

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Run the CLI with an isolated HOME and state root; never touch the real ones. */
function runAsk(args, { home, ...extraEnv } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      SWARM_STATE_DIR: join(home, 'state-root'),
      ...extraEnv
    }
  })
}

describe('swarm-ask CLI', () => {
  test('prints usage for --help and with no arguments', (t) => {
    const home = tmpDir(t, 'ask-help-')
    const help = runAsk(['--help'], { home })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /Usage: swarm ask/)
    assert.match(help.stdout, /--parent-slot/)

    const bare = runAsk([], { home })
    assert.equal(bare.status, 0, bare.stderr)
    assert.match(bare.stdout, /Usage: swarm ask/)
  })

  test('rejects a missing target/question and flags without values', () => {
    const noQuestion = runAsk(['--session', 's-1'], { home: tmpdir() })
    assert.equal(noQuestion.status, 1)
    assert.match(noQuestion.stderr, /are required/)

    const noTarget = runAsk(['--all'], { home: tmpdir() })
    assert.equal(noTarget.status, 1)
    assert.match(noTarget.stderr, /are required/)

    const missingValue = runAsk(['--session'], { home: tmpdir() })
    assert.equal(missingValue.status, 1)
    assert.match(missingValue.stderr, /requires a value/)

    const missingOtherValue = runAsk(['--max-matches'], { home: tmpdir() })
    assert.equal(missingOtherValue.status, 1)
    assert.match(missingOtherValue.stderr, /requires a value/)
  })

  test('grep mode searches a session handoff card and reports structured matches', (t) => {
    const home = tmpDir(t, 'ask-handoff-')
    const handoffDir = join(home, 'state-root', 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 's-42.md'), [
      '# Session Handoff: s-42',
      '- created_at: 2026-01-01T00:00:00.000Z',
      '## Completed',
      '- fixed the ring ledger write path',
      '## Next Steps',
      '- run the ask tests'
    ].join('\n') + '\n')

    const res = runAsk([
      '--session', 's-42',
      '--handoff-dir', handoffDir,
      '--transcript', join(home, 'absent.jsonl'),
      '--json',
      'ring ledger'
    ], { home })

    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.ok, true)
    assert.equal(data.mode, 'grep')
    assert.equal(data.sessionId, 's-42')
    assert.equal(data.handoffFound, true)
    assert.equal(data.matchCount, 1)
    assert.equal(data.matches[0].source, 'handoff')
    assert.match(data.matches[0].snippet, /ring ledger/)
    assert.equal(data.transcriptStats.exists, false)
  })

  test('transcript grep is newest-first, flattens JSONL, caps matches and redacts secrets', (t) => {
    const home = tmpDir(t, 'ask-transcript-')
    const transcript = join(home, 'transcript.jsonl')
    writeFileSync(transcript, [
      JSON.stringify({ role: 'assistant', content: 'older note about zebra' }),
      'plain line about alpha',
      JSON.stringify({ role: 'user', content: 'newest line about beta with api_key: "AbCdEf1234567890"' })
    ].join('\n') + '\n')

    const res = runAsk([
      '--session', 's-tx',
      '--handoff-dir', join(home, 'state-root', 'handoffs'),
      '--transcript', transcript,
      '--json',
      '--max-matches', '2',
      'beta alpha'
    ], { home })

    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.matchCount, 2)
    assert.deepEqual(data.matches.map((m) => m.line), [3, 2])
    assert.equal(data.matches[0].source, 'transcript')
    assert.match(data.matches[0].snippet, /\[user\]/)
    assert.match(data.matches[0].snippet, /beta/)
    assert.doesNotMatch(data.matches[0].snippet, /AbCdEf1234567890/)
    assert.match(data.matches[0].snippet, /\[REDACTED\]/)
    assert.equal(data.matches[1].snippet, 'plain line about alpha')
  })

  test('grep exits 0 and reports no local matches when nothing matches', (t) => {
    const home = tmpDir(t, 'ask-none-')
    const transcript = join(home, 'transcript.jsonl')
    writeFileSync(transcript, '{"role":"assistant","content":"nothing relevant here"}\n')

    const res = runAsk([
      '--session', 's-none',
      '--handoff-dir', join(home, 'state-root', 'handoffs'),
      '--transcript', transcript,
      'zebra'
    ], { home })

    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /matches=0/)
    assert.match(res.stdout, /no local matches/)
  })

  test('--all scans handoff cards across sessions and reports coverage', (t) => {
    const home = tmpDir(t, 'ask-all-')
    const handoffDir = join(home, 'state-root', 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    writeFileSync(join(handoffDir, 'a-one.md'), '# a\n- gamma canvas\n')
    writeFileSync(join(handoffDir, 'b-two.md'), '# b\n- delta canvas\n')

    const res = runAsk(['--all', '--handoff-dir', handoffDir, '--json', 'canvas'], { home })

    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.ok, true)
    assert.equal(data.mode, 'grep-all')
    assert.equal(data.totalSessions, 2)
    assert.equal(data.sessionsScanned, 2)
    assert.equal(data.matchCount, 2)
    assert.deepEqual(data.matches.map((m) => m.sessionId).sort(), ['a-one', 'b-two'])
    assert.ok(data.matches.every((m) => m.source === 'handoff'))
  })

  test('--parent-slot resolves a promoted parent and greps its findings artifact', (t) => {
    const home = tmpDir(t, 'ask-parent-')
    const ringDir = join(home, 'relay')
    mkdirSync(ringDir)
    const findings = join(home, 'parent-findings.md')
    writeFileSync(findings, '# Parent findings\n- ring slot rotation is deterministic\n')
    writeFileSync(join(ringDir, 'ring-state.json'), JSON.stringify({
      schema: 'ring-state/v1',
      runId: 'run-1',
      generation: 4,
      activeParentSlot: 'parent1',
      slots: {
        sibling1: {
          cli: 'agy',
          model: 'gemini',
          pool: 'agy-gemini',
          role: 'parent',
          parentSlot: null,
          promotedAs: 'parent1',
          findingsPath: findings
        },
        sibling2: { cli: 'codex', role: 'sibling', findingsPath: null }
      }
    }, null, 2) + '\n')

    const res = runAsk([
      '--parent-slot', 'parent1',
      '--ring-state-dir', ringDir,
      '--handoff-dir', join(home, 'state-root', 'handoffs'),
      '--json',
      'ring slot'
    ], { home })

    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.ok, true)
    assert.equal(data.mode, 'grep-parent')
    assert.equal(data.parentSlot, 'parent1')
    assert.equal(data.resolvedSlot, 'sibling1')
    assert.equal(data.cli, 'agy')
    assert.equal(data.artifactFound, true)
    assert.equal(data.matchCount, 1)
    assert.equal(data.matches[0].line, 2)
    assert.match(data.matches[0].snippet, /ring slot rotation/)
  })

  test('--parent-slot exits 1 for an unknown slot', (t) => {
    const home = tmpDir(t, 'ask-parent-unknown-')
    const ringDir = join(home, 'relay')
    mkdirSync(ringDir)
    writeFileSync(join(ringDir, 'ring-state.json'), JSON.stringify({
      schema: 'ring-state/v1',
      runId: 'run-1',
      generation: 1,
      slots: {
        sibling1: { cli: 'agy', role: 'sibling', promotedAs: null, findingsPath: null }
      }
    }, null, 2) + '\n')

    const res = runAsk(['--parent-slot', 'parent9', '--ring-state-dir', ringDir, 'anything'], { home })

    assert.equal(res.status, 1)
    assert.match(res.stderr, /unknown parent slot 'parent9'/)
    assert.match(res.stderr, /sibling1/)
  })

  test('offload summarize and pack are local deterministic transforms', (t) => {
    const home = tmpDir(t, 'ask-offload-')
    const ringDir = join(home, 'relay')
    mkdirSync(ringDir)

    const summary = runAsk([
      '--offload', 'summarize',
      '--ring-state-dir', ringDir,
      '--json',
      '--max-lines', '2',
      'line one\nline two\nline three'
    ], { home })

    assert.equal(summary.status, 0, summary.stderr)
    const s = JSON.parse(summary.stdout)
    assert.equal(s.ok, true)
    assert.equal(s.action, 'summarize')
    assert.equal(s.result.originalLines, 3)
    assert.equal(s.result.summaryLines.length, 2)
    assert.equal(s.result.summary, 'line one\nline two')
    assert.equal(s.result.truncated, true)
    assert.equal(s.mediatedBy.parentSlot, null)

    const dir = join(home, 'files')
    mkdirSync(dir)
    const f1 = join(dir, 'one.txt')
    const f2 = join(dir, 'two.txt')
    writeFileSync(f1, 'a'.repeat(100))
    writeFileSync(f2, 'b'.repeat(200))

    const packed = runAsk([
      '--offload', 'pack',
      '--files', `${f1},${f2}`,
      '--max-chars', '250',
      '--ring-state-dir', ringDir,
      '--json',
      'pack these'
    ], { home })

    assert.equal(packed.status, 0, packed.stderr)
    const p = JSON.parse(packed.stdout)
    assert.equal(p.ok, true)
    assert.equal(p.action, 'pack')
    assert.equal(p.result.totalChars, 250)
    assert.equal(p.result.filesPacked, 2)
    assert.equal(p.result.chunks[0].chars, 100)
    assert.equal(p.result.chunks[1].chars, 150)
    assert.equal(p.result.chunks[1].truncated, true)
    assert.equal(p.result.chunks[1].content, 'b'.repeat(150))
  })

  test('rejects an unsupported --offload action', (t) => {
    const home = tmpDir(t, 'ask-offload-bad-')
    const res = runAsk([
      '--offload', 'delete',
      '--ring-state-dir', join(home, 'relay'),
      'do it'
    ], { home })

    assert.equal(res.status, 1)
    assert.match(res.stderr, /unsupported --offload 'delete'/)
  })

  test('llm dry-run builds a read-only command without recording a pool call', (t) => {
    const home = tmpDir(t, 'ask-llm-dry-')
    const stateDir = join(home, 'state-root', 'overnight')
    const handoffDir = join(home, 'state-root', 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    const big = join(home, 'big.jsonl')
    writeFileSync(big, '{"role":"assistant","content":"' + 'x'.repeat(61000) + '"}\n')

    const res = runAsk([
      '--mode', 'llm',
      '--dry-run',
      '--session', 's-llm',
      '--handoff-dir', handoffDir,
      '--transcript', big,
      '--state-dir', stateDir,
      '--json',
      'what is the plan'
    ], { home })

    assert.equal(res.status, 0, res.stderr)
    const data = JSON.parse(res.stdout)
    assert.equal(data.ok, true)
    assert.equal(data.dryRun, true)
    assert.equal(data.mode, 'llm')
    assert.equal(data.command, 'agy')
    assert.equal(data.args[0], '--conversation')
    assert.equal(data.args[1], 's-llm')
    assert.ok(data.args.includes('-p'))
    const prompt = data.args[data.args.indexOf('-p') + 1]
    assert.match(prompt, /READ-ONLY CLARIFICATION/)
    assert.match(prompt, /what is the plan/)
    assert.equal(data.sizeWarning, true)
    assert.match(res.stderr, />60KB/)
    assert.equal(existsSync(join(stateDir, 'pool-calls-5h.jsonl')), false)
  })

  test('llm executes the bounded read-only command and propagates the child exit code', (t) => {
    const home = tmpDir(t, 'ask-llm-run-')
    const stateDir = join(home, 'state-root', 'overnight')
    const handoffDir = join(home, 'state-root', 'handoffs')
    mkdirSync(handoffDir, { recursive: true })
    const binDir = join(home, 'bin')
    mkdirSync(binDir)
    const fakeAgy = join(binDir, 'agy')
    writeFileSync(fakeAgy, `#!/bin/sh
if [ "$FAKE_AGY_FAIL" = "1" ]; then
  echo "boom" >&2
  exit 7
fi
echo 'fake answer'
`)
    chmodSync(fakeAgy, 0o755)

    const transcript = join(home, 'transcript.jsonl')
    writeFileSync(transcript, '{"role":"assistant","content":"small context"}\n')

    const base = [
      '--mode', 'llm',
      '--session', 's-llm',
      '--handoff-dir', handoffDir,
      '--transcript', transcript,
      '--state-dir', stateDir,
      '--json',
      'what changed?'
    ]

    const ok = runAsk(base, {
      home,
      PATH: `${binDir}:${process.env.PATH}`
    })
    assert.equal(ok.status, 0, ok.stderr)
    const data = JSON.parse(ok.stdout)
    assert.equal(data.ok, true)
    assert.equal(data.mode, 'llm')
    assert.equal(data.exitCode, 0)
    assert.equal(data.stdout, 'fake answer\n')
    assert.equal(data.stderr, '')

    const ledgerPath = join(stateDir, 'pool-calls-5h.jsonl')
    assert.equal(existsSync(ledgerPath), true)
    const entry = JSON.parse(readFileSync(ledgerPath, 'utf8').trim().split('\n').pop())
    assert.equal(entry.quotaPool, 'agy-gemini')
    assert.equal(entry.source, 'swarm-ask')
    assert.equal(entry.sessionId, 's-llm')

    const failed = runAsk(base, {
      home,
      PATH: `${binDir}:${process.env.PATH}`,
      FAKE_AGY_FAIL: '1'
    })
    assert.equal(failed.status, 7)
    const failData = JSON.parse(failed.stdout)
    assert.equal(failData.ok, false)
    assert.equal(failData.exitCode, 7)
    assert.match(failData.stderr, /boom/)
  })
})
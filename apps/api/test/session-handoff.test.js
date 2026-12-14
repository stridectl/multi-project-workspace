import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveStateRoot, statePaths } from '../../../scripts/swarm-state-paths.mjs'
import {
  MAX_HANDOFF_LINES,
  buildHandoffCard,
  writeHandoffCard,
  readLatestHandoff,
  retireSession,
  grepSessionTranscript,
  grepAllSessionTranscripts,
  buildReadOnlyAskCommand,
  redactSecrets,
  resolveHandoffDir
} from '../src/toolchain/dispatch/session-handoff.js'
import { evaluateSessionCompaction } from '../src/toolchain/dispatch/session-compactor.js'
import { shouldHarvestTimeoutArtifact } from '../src/toolchain/dispatch/job-queue.js'
import {
  recordPoolCall,
  checkPoolFiveHourAdmission
} from '../src/toolchain/dispatch/overnight-supervisor.js'

test('buildHandoffCard stays within 30 lines and includes required sections', () => {
  const card = buildHandoffCard({
    sessionId: 'e4748928',
    headSha: '8971f2f',
    completed: ['Auto-compact policy', '601 tests passing'],
    openTasks: ['disc-dirty-tracked'],
    keyDecisions: ['Default grep mode for swarm ask'],
    nextSteps: ['Run swarm overnight']
  })
  const lines = card.trim().split('\n')
  assert.ok(lines.length <= MAX_HANDOFF_LINES)
  assert.match(card, /# Session Handoff: e4748928/)
  assert.match(card, /head_sha: 8971f2f/)
  assert.match(card, /Auto-compact policy/)
})

test('writeHandoffCard and readLatestHandoff round-trip cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-test-'))
  try {
    const card = buildHandoffCard({ sessionId: 'sess-alpha', headSha: 'abc1234', completed: ['Done A'] })
    const res = writeHandoffCard(dir, 'sess-alpha', card)
    assert.equal(res.ok, true)

    const exact = readLatestHandoff(dir, { sessionId: 'sess-alpha' })
    assert.equal(exact.exists, true)
    assert.match(exact.content, /Done A/)

    const latest = readLatestHandoff(dir)
    assert.equal(latest.exists, true)
    assert.equal(latest.sessionId, 'sess-alpha')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('grepSessionTranscript searches handoff card and transcript without LLM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grep-test-'))
  try {
    const handoffDir = join(dir, 'handoffs')
    const card = buildHandoffCard({ sessionId: 'old-123', keyDecisions: ['Use 60KB threshold for AGY'] })
    writeHandoffCard(handoffDir, 'old-123', card)

    const transcriptPath = join(dir, 'transcript.jsonl')
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ role: 'user', content: 'unrelated message' }),
        JSON.stringify({ role: 'assistant', content: 'We set agyBytes to 60KB to protect weekly quota.' })
      ].join('\n') + '\n'
    )

    const res = grepSessionTranscript({
      sessionId: 'old-123',
      query: '60KB quota',
      transcriptPath,
      handoffDir,
      env: { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' }
    })
    assert.equal(res.ok, true)
    assert.equal(res.handoffFound, true)
    assert.equal(res.matchCount, 2)
    assert.equal(res.matches[0].source, 'handoff')
    assert.equal(res.matches[1].source, 'transcript')
    assert.equal(res.sizeWarning, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildReadOnlyAskCommand wraps READ-ONLY prompt and flags >60KB sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-cmd-test-'))
  try {
    const bigTranscript = join(dir, 'big.jsonl')
    writeFileSync(bigTranscript, 'x'.repeat(65_000))

    const spec = buildReadOnlyAskCommand({
      sessionId: 'e4748928-5f30-471c-b6ee-4cf3ba073164',
      question: 'Why did we park disc-dirty-tracked?',
      transcriptPath: bigTranscript
    })
    assert.equal(spec.command, 'agy')
    assert.ok(spec.args.includes('--conversation'))
    assert.ok(spec.args.includes('e4748928-5f30-471c-b6ee-4cf3ba073164'))
    assert.match(spec.prompt, /READ-ONLY CLARIFICATION/)
    assert.equal(spec.sizeWarning, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateSessionCompaction triggers rotate_session on cache_ttl_expired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-ttl-test-'))
  try {
    const tp = join(dir, 'transcript.jsonl')
    writeFileSync(tp, 'x'.repeat(20_000))
    const futureNow = Date.now() + 20 * 60 * 1000 // 20 min later (> 15 min cacheTtlMs)
    const decision = evaluateSessionCompaction({ cli: 'agy', transcriptPath: tp, nowMs: futureNow })
    assert.equal(decision.action, 'rotate_session')
    assert.equal(decision.reason, 'cache_ttl_expired')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('retireSession writes handoff card and records retired-sessions.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retire-test-'))
  try {
    const root = join(dir, 'state')
    const handoffDir = join(root, 'handoffs')
    const res = retireSession({
      handoffDir,
      env: { SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'legacy' },
      sessionId: 'e4748928-5f30-471c-b6ee-4cf3ba073164',
      headSha: 'f3de9d4',
      completed: ['Shipped swarm handoff/ask'],
      reason: 'oversized_14mb'
    })
    assert.equal(res.ok, true)
    assert.equal(res.retiredCount, 1)
    const card = readLatestHandoff(handoffDir, { sessionId: 'e4748928-5f30-471c-b6ee-4cf3ba073164' })
    assert.equal(card.exists, true)
    assert.match(card.content, /Shipped swarm handoff\/ask/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('grepAllSessionTranscripts searches across multiple handoff cards newest-first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grep-all-test-'))
  try {
    const handoffDir = join(dir, 'handoffs')
    writeHandoffCard(handoffDir, 'sess-1', buildHandoffCard({ sessionId: 'sess-1', keyDecisions: ['Alpha cache policy'] }))
    writeHandoffCard(handoffDir, 'sess-2', buildHandoffCard({ sessionId: 'sess-2', keyDecisions: ['Beta cache policy'] }))
    const res = grepAllSessionTranscripts({ query: 'cache policy', handoffDir, homeDir: dir, maxMatches: 5, env: { SWARM_STATE_DIR: dir, SWARM_STATE_LAYOUT: 'legacy' } })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'grep-all')
    assert.equal(res.matchCount, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shouldHarvestTimeoutArtifact accepts fresh >=200B artifact and rejects stale or tiny files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-test-'))
  try {
    const planPath = join(dir, 'TASK-plan.md')
    const jobStart = Date.now()
    writeFileSync(planPath, 'x'.repeat(250))
    const fresh = shouldHarvestTimeoutArtifact({ planDocPath: planPath, jobStartedAtMs: jobStart })
    assert.equal(fresh.harvest, true)

    const stale = shouldHarvestTimeoutArtifact({ planDocPath: planPath, jobStartedAtMs: jobStart + 60_000 })
    assert.equal(stale.harvest, false)
    assert.equal(stale.reason, 'artifact_stale')

    const tinyPath = join(dir, 'TINY-plan.md')
    writeFileSync(tinyPath, 'short')
    const tiny = shouldHarvestTimeoutArtifact({ planDocPath: tinyPath, jobStartedAtMs: jobStart })
    assert.equal(tiny.harvest, false)
    assert.equal(tiny.reason, 'artifact_too_small')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recordPoolCall increments checkPoolFiveHourAdmission for the swarm-ask pool', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-call-test-'))
  try {
    const before = checkPoolFiveHourAdmission(dir, 'agy-gemini')
    assert.equal(before.callsInWindow, 0)

    recordPoolCall(dir, { quotaPool: 'agy-gemini', source: 'swarm-ask', sessionId: 'test' })

    const after = checkPoolFiveHourAdmission(dir, 'agy-gemini')
    assert.equal(after.callsInWindow, 1)
    assert.equal(after.admitted, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('redactSecrets still redacts genuine credentials', () => {
  // Constructed at runtime so synthetic credentials never appear literally in the diff.
  const skKey = 'sk-' + 'abcdefghijklmnopqrstuvwxyz123456'
  const ghToken = 'ghp_' + '1234567890123456789012345678901234567890'
  const slackToken = 'xoxb-' + '123456789012' + '-1234567890123-abcdefghijklmnopqrstuvwxyz'
  const dsn = 'postgres://svc:' + 'S3cr3tP' + '@ssw0rd@db.example.com:5432/app'
  const pemHeader = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
  const bearer = 'Bearer ' + 'eyJhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxIn0.AbCd1234EfGh5678'
  const passwordLine = 'password: "' + 'Sup3r' + 'S3cr3tValue' + '"'
  const secretLines = [
    `const key = '${skKey}';`,
    ghToken,
    slackToken,
    dsn,
    pemHeader,
    `Authorization: ${bearer}`,
    passwordLine
  ]
  for (const line of secretLines) {
    assert.notEqual(redactSecrets(line), line, `must redact: ${line}`)
    assert.match(redactSecrets(line), /\[REDACTED\]/, `must emit marker: ${line}`)
  }
})

test('redactSecrets ignores fixture, schema, prose and identifier false positives', () => {
  const benignLines = [
    'FOO_API_KEY=\nBAR=not-a-secret',
    'api_key: \'secret-value\'',
    "assert.ok(validate({ ...capabilities, api_key: 'secret-value' }, schemas.capabilities))",
    "const secret = 'transport-secret';",
    "secret: 'must-not-be-copied'",
    '<example>',
    'changeme',
    'placeholder',
    '"pattern": "^secret://[A-Za-z0-9/_-]{1,200}$"',
    `assert.ok(validate({ endpoint: 'https://user:' + 'pass' + '@user-service.example.com/mcp' }))`,
    "schema_version: 1, credential_ref: 'secret://provider/main', owner_ref: principal.owner_ref,",
    'const apiKey = validateApiKeyEnv(args.api_key_env);',
    '- Existing shared bearer authentication remains unchanged.',
    'Changing the existing shared bearer authentication or HTTP/MCP transport'
  ]
  for (const line of benignLines) {
    assert.equal(redactSecrets(line), line, `must not redact: ${line}`)
  }
  assert.equal(redactSecrets('api_key: secret-value\r\nnext'), 'api_key: secret-value\r\nnext')
})

test('swarm handoff/ask state root honours SWARM_STATE_DIR then SWARM_STATE_ROOT then default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-state-override-'))
  try {
    assert.equal(resolveStateRoot({ SWARM_STATE_DIR: join(dir, 'primary') }), join(dir, 'primary'))
    assert.equal(resolveStateRoot({ SWARM_STATE_ROOT: join(dir, 'legacy') }), join(dir, 'legacy'))
    assert.equal(
      resolveStateRoot({ SWARM_STATE_DIR: join(dir, 'primary'), SWARM_STATE_ROOT: join(dir, 'legacy') }),
      join(dir, 'primary'),
      'SWARM_STATE_DIR must take precedence over SWARM_STATE_ROOT'
    )
    const paths = statePaths({ SWARM_STATE_DIR: join(dir, 'primary') })
    assert.equal(paths.root, join(dir, 'primary'))
    assert.ok(paths.overnightDir.startsWith(paths.root), 'derived path escaped the state root')
    assert.equal(paths.overnightDir, join(dir, 'primary', 'overnight'), 'derived path must stay under the override root')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('Generation-2 handoff defaults and explicit overrides remain inside the canonical handoff namespace', () => {
  const root = join(tmpdir(), 'f4-handoff-layout-fixture')
  const env = {
    SWARM_STATE_DIR: root,
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'),
    SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness')
  }
  const canonical = join(root, 'active', 'handoffs')
  assert.equal(resolveHandoffDir({ env }), canonical)
  assert.equal(resolveHandoffDir({ handoffDir: join(canonical, 'nested'), env }), join(canonical, 'nested'))
  assert.throws(() => resolveHandoffDir({ handoffDir: join(root, 'handoffs'), env }), /handoff_dir_outside_selected_state_layout/)
  assert.throws(() => resolveHandoffDir({ handoffDir: join(canonical, '..', '..', 'escape'), env }), /handoff_dir_outside_selected_state_layout/)
  assert.throws(() => resolveHandoffDir({ handoffDir: join(root, 'active', 'handoffs', '..', '..', 'handoffs'), env }), /handoff_dir_outside_selected_state_layout/)
})

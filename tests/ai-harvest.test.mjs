import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import {
  DEFAULT_HARVEST_PROMPT,
  HANDOFF_SCHEMA,
  buildAgyHarvestArgs,
  ensureSessionHandoffsTable,
  parseHarvestEnvelope,
  resolveLatestConversationId,
  saveSessionHandoff,
} from '../scripts/ai-harvest.mjs'
import { harvestClineSession, resolveLatestClineTaskId } from '../scripts/harvest-adapters/cline.mjs'
import { harvestOpenCodeSession, resolveLatestOpenCodeSession } from '../scripts/harvest-adapters/opencode.mjs'
import { harvestTranscriptFile } from '../scripts/harvest-adapters/transcript.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HARVEST_SCRIPT = path.join(ROOT, 'scripts/ai-harvest.mjs')

function tempDir(t, prefix = 'ai-harvest-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(file, value) {
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [HARVEST_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function openMemoryDb() {
  const db = new Database(':memory:')
  ensureSessionHandoffsTable(db)
  return db
}

describe('ai-harvest conversation resolution', () => {
  test('resolveLatestConversationId returns the last valid id and skips malformed lines', (t) => {
    const dir = tempDir(t)
    const history = path.join(dir, 'history.jsonl')
    fs.writeFileSync(
      history,
      [
        '{"conversation_id":"first"}',
        'not-json',
        '{"foo":"bar"}',
        '{"conversationId":"third"}',
        '',
        '',
      ].join('\n') + '\r\n',
    )

    assert.equal(resolveLatestConversationId(history), 'third')
  })

  test('resolveLatestConversationId throws when the file is missing or has no ids', (t) => {
    const dir = tempDir(t)

    assert.throws(
      () => resolveLatestConversationId(path.join(dir, 'missing.jsonl')),
      /History file not found/,
    )

    const noIds = path.join(dir, 'no-ids.jsonl')
    fs.writeFileSync(noIds, '{"foo":"bar"}\nnot-json\n')
    assert.throws(() => resolveLatestConversationId(noIds), /No conversation_id found/)
  })
})

describe('agy harvest argv and envelope parsing', () => {
  test('buildAgyHarvestArgs builds the agy argv with the prompt last', () => {
    const schema = { type: 'object', required: ['summary'] }

    assert.deepEqual(
      buildAgyHarvestArgs({
        conversationId: 'conv-1',
        model: 'agy@test',
        prompt: 'SUMMARIZE',
        schema,
      }),
      [
        '--conversation',
        'conv-1',
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(schema),
        '--model',
        'agy@test',
        '-p',
        'SUMMARIZE',
      ],
    )

    const withoutModel = buildAgyHarvestArgs({ conversationId: 'conv-2', model: '' })
    assert.equal(withoutModel.includes('--model'), false)
    assert.deepEqual(withoutModel.slice(-2), ['-p', DEFAULT_HARVEST_PROMPT])

    assert.throws(() => buildAgyHarvestArgs({ conversationId: '' }), /conversationId is required/)
    assert.throws(() => buildAgyHarvestArgs({ conversationId: 42 }), /conversationId is required/)
  })

  test('parseHarvestEnvelope normalizes typed fields and applies defaults', () => {
    const rawEnvelope = {
      conversation_id: 'conv-9',
      status: 'ok',
      duration_seconds: 2.5,
      num_turns: 4,
      structured_output: {
        summary: 42,
        completed_commits: [1, 'two'],
        next_actions: null,
        blockers: ['blocked'],
        target_repo: 'repo-a',
      },
    }

    const parsed = parseHarvestEnvelope(rawEnvelope)
    assert.equal(parsed.conversationId, 'conv-9')
    assert.equal(parsed.status, 'ok')
    assert.equal(parsed.durationSeconds, 2.5)
    assert.equal(parsed.numTurns, 4)
    assert.equal(parsed.structuredOutput.summary, '42')
    assert.deepEqual(parsed.structuredOutput.completed_commits, ['1', 'two'])
    assert.deepEqual(parsed.structuredOutput.next_actions, [])
    assert.deepEqual(parsed.structuredOutput.blockers, ['blocked'])
    assert.equal(parsed.structuredOutput.target_repo, 'repo-a')
    assert.equal(parsed.rawEnvelope, rawEnvelope)

    const minimal = parseHarvestEnvelope({ structured_output: { summary: 'only' } })
    assert.equal(minimal.conversationId, null)
    assert.equal(minimal.status, 'ok')
    assert.equal(minimal.durationSeconds, 0)
    assert.equal(minimal.numTurns, 0)
    assert.deepEqual(minimal.structuredOutput, {
      summary: 'only',
      completed_commits: [],
      next_actions: [],
      blockers: [],
      target_repo: '',
    })
  })

  test('parseHarvestEnvelope rejects invalid envelopes', () => {
    assert.throws(() => parseHarvestEnvelope({}), /Missing structured_output/)
    assert.throws(() => parseHarvestEnvelope({ structured_output: null }), /Missing structured_output/)
    assert.throws(() => parseHarvestEnvelope(null), /Invalid JSON envelope/)
    assert.throws(() => parseHarvestEnvelope('not json'), SyntaxError)
  })
})

describe('session handoff persistence', () => {
  test('ensureSessionHandoffsTable is idempotent and backfills legacy columns', (t) => {
    const db = openMemoryDb()
    ensureSessionHandoffsTable(db)
    db.prepare("INSERT INTO session_handoffs (conversation_id) VALUES ('c1')").run()
    ensureSessionHandoffsTable(db)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_handoffs').get().n, 1)

    const legacy = new Database(':memory:')
    legacy.exec(`
      CREATE TABLE session_handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        next_actions_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        raw_envelope_json TEXT NOT NULL DEFAULT '{}'
      )
    `)
    ensureSessionHandoffsTable(legacy)
    const columns = legacy.prepare('PRAGMA table_info(session_handoffs)').all().map((c) => c.name)
    assert.ok(columns.includes('source_agent'))
    assert.ok(columns.includes('files_touched_json'))
    assert.ok(columns.includes('model_used'))
    legacy.close()
    db.close()
  })

  test('saveSessionHandoff round-trips fields and applies defaults and fallbacks', (t) => {
    const db = openMemoryDb()
    const structuredOutput = {
      source_agent: 'opencode',
      session_id: 'sess-1',
      model_used: 'opencode-local',
      summary: 'summary text',
      completed_commits: ['abc123'],
      files_touched: ['src/a.ts'],
      next_actions: ['next'],
      blockers: ['blocked'],
      verification_evidence: ['test passed'],
      target_repo: 'repo-a',
    }
    const rawEnvelope = { conversation_id: 'sess-1', status: 'ok' }

    const saved = saveSessionHandoff(db, {
      conversationId: 'sess-1',
      sourceAgent: 'opencode',
      taskId: 7,
      modelUsed: 'opencode-local',
      structuredOutput,
      rawEnvelope,
    })
    assert.ok(saved.id > 0)

    const row = db.prepare('SELECT * FROM session_handoffs WHERE id = ?').get(saved.id)
    assert.equal(row.conversation_id, 'sess-1')
    assert.equal(row.source_agent, 'opencode')
    assert.equal(row.task_id, 7)
    assert.equal(row.target_repo, 'repo-a')
    assert.equal(row.model_used, 'opencode-local')
    assert.equal(row.summary, 'summary text')
    assert.deepEqual(JSON.parse(row.completed_commits_json), ['abc123'])
    assert.deepEqual(JSON.parse(row.files_touched_json), ['src/a.ts'])
    assert.deepEqual(JSON.parse(row.next_actions_json), ['next'])
    assert.deepEqual(JSON.parse(row.blockers_json), ['blocked'])
    assert.deepEqual(JSON.parse(row.raw_envelope_json), rawEnvelope)

    const minimal = saveSessionHandoff(db, {
      conversationId: 'sess-2',
      sourceAgent: 'cline',
      structuredOutput: { summary: 'minimal', model_used: 'cline-local' },
    })
    const minimalRow = db.prepare('SELECT * FROM session_handoffs WHERE id = ?').get(minimal.id)
    assert.equal(minimalRow.source_agent, 'cline')
    assert.equal(minimalRow.model_used, 'cline-local')
    assert.equal(minimalRow.task_id, null)
    assert.equal(minimalRow.target_repo, '')
    assert.equal(minimalRow.completed_commits_json, '[]')
    assert.equal(minimalRow.files_touched_json, '[]')
    assert.equal(minimalRow.next_actions_json, '[]')
    assert.equal(minimalRow.blockers_json, '[]')
    assert.equal(minimalRow.raw_envelope_json, '{}')

    db.close()
  })
})

describe('harvest adapters', () => {
  test('harvestTranscriptFile parses JSON/JSONL, truncates summaries and reports missing files', (t) => {
    const dir = tempDir(t)
    const longText = 'x'.repeat(300)
    const jsonPath = path.join(dir, 'sess-123.json')
    writeJson(jsonPath, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: longText }] },
      ],
    })

    const normalized = harvestTranscriptFile({ transcriptPath: jsonPath })
    assert.equal(normalized.source_agent, 'custom')
    assert.equal(normalized.session_id, 'sess-123')
    assert.equal(normalized.model_used, 'transcript-parse')
    assert.equal(normalized.summary, 'x'.repeat(280))
    assert.equal(normalized.summary.length, 280)
    assert.deepEqual(normalized.completed_commits, [])
    assert.deepEqual(normalized.files_touched, [])
    assert.equal(normalized.target_repo, '')
    assert.equal(harvestTranscriptFile({ transcriptPath: jsonPath, sessionId: 'explicit' }).session_id, 'explicit')

    const jsonlPath = path.join(dir, 'sess-456.jsonl')
    fs.writeFileSync(jsonlPath, '{"text":"first"}\nnot-json\n{"text":"second"}\n')
    assert.equal(harvestTranscriptFile({ transcriptPath: jsonlPath }).summary, 'second')

    assert.throws(
      () => harvestTranscriptFile({ transcriptPath: path.join(dir, 'missing.json') }),
      /Transcript file not found/,
    )
  })

  test('harvestClineSession reads task history, dedupes files and falls back to ui_messages', (t) => {
    const dir = tempDir(t)
    const newest = path.join(dir, 'task-new')
    const oldest = path.join(dir, 'task-old')
    const uiTask = path.join(dir, 'task-ui')
    for (const dirName of [newest, oldest, uiTask]) fs.mkdirSync(dirName)

    writeJson(path.join(newest, 'api_conversation_history.json'), [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', input: { path: '/repo/a.ts' } },
          { type: 'tool_use', input: { path: '/repo/b.ts' } },
          { type: 'tool_use', input: { path: '/repo/a.ts' } },
          { type: 'text', text: 'finished' },
        ],
      },
    ])
    writeJson(path.join(oldest, 'api_conversation_history.json'), [
      { role: 'assistant', content: [{ type: 'text', text: 'old' }] },
    ])
    writeJson(path.join(uiTask, 'ui_messages.json'), [
      { role: 'assistant', content: [{ type: 'text', text: 'ui only' }] },
    ])

    const past = new Date(Date.now() - 100000)
    fs.utimesSync(oldest, past, past)
    fs.utimesSync(uiTask, past, past)
    fs.utimesSync(newest, new Date(), new Date())
    assert.equal(resolveLatestClineTaskId(dir), 'task-new')

    const normalized = harvestClineSession({ sessionId: 'task-new', tasksDir: dir })
    assert.equal(normalized.source_agent, 'cline')
    assert.equal(normalized.session_id, 'task-new')
    assert.equal(normalized.model_used, 'cline-local')
    assert.equal(normalized.summary, 'finished')
    assert.deepEqual(normalized.files_touched, ['/repo/a.ts', '/repo/b.ts'])
    assert.equal(harvestClineSession({ sessionId: 'task-ui', tasksDir: dir }).summary, 'ui only')

    assert.throws(
      () => harvestClineSession({ sessionId: 'missing', tasksDir: dir }),
      /Cline task directory not found/,
    )
    const empty = path.join(dir, 'empty')
    fs.mkdirSync(empty)
    assert.throws(() => resolveLatestClineTaskId(empty), /No Cline task directories found/)
  })

  test('harvestOpenCodeSession reads explicit and latest session files', (t) => {
    const dir = tempDir(t)
    const older = path.join(dir, 'a.json')
    const newer = path.join(dir, 'b.json')
    const nested = path.join(dir, 'nested')
    fs.mkdirSync(nested)
    writeJson(older, { messages: [{ content: [{ type: 'text', text: 'older' }] }] })
    writeJson(newer, { messages: [{ content: [{ type: 'text', text: 'newer' }] }] })
    writeJson(path.join(nested, 'c.json'), { messages: [{ content: [{ type: 'text', text: 'nested' }] }] })
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me')

    const past = new Date(Date.now() - 100000)
    fs.utimesSync(older, past, past)
    fs.utimesSync(newer, new Date(), new Date())
    assert.equal(resolveLatestOpenCodeSession(dir), newer)

    const explicit = harvestOpenCodeSession({ sessionId: 'b', opencodeDir: dir })
    assert.equal(explicit.source_agent, 'opencode')
    assert.equal(explicit.session_id, 'b')
    assert.equal(explicit.model_used, 'opencode-local')
    assert.equal(explicit.summary, 'newer')

    const latest = harvestOpenCodeSession({ opencodeDir: dir })
    assert.equal(latest.session_id, 'b')
    assert.equal(latest.summary, 'newer')

    assert.throws(
      () => harvestOpenCodeSession({ sessionId: 'missing', opencodeDir: dir }),
      /OpenCode session file not found/,
    )
  })
})

describe('ai-harvest CLI', () => {
  test('transcript --json persists a handoff row through DATABASE_PATH', (t) => {
    const dir = tempDir(t)
    const transcript = path.join(dir, 'cli-session.json')
    writeJson(transcript, {
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'cli done' }] }],
    })
    const dbPath = path.join(dir, 'handoffs.sqlite')

    const result = runCli(
      ['--transcript', transcript, '--database', dbPath, '--json'],
      { DATABASE_PATH: dbPath },
    )
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.id, 1)
    assert.equal(output.source_agent, 'agy')
    assert.equal(output.session_id, 'cli-session')
    assert.equal(output.summary, 'cli done')

    const db = new Database(dbPath)
    const row = db
      .prepare('SELECT id, conversation_id, source_agent, summary, raw_envelope_json FROM session_handoffs WHERE id = 1')
      .get()
    assert.equal(row.id, 1)
    assert.equal(row.conversation_id, 'cli-session')
    assert.equal(row.source_agent, 'agy')
    assert.equal(row.summary, 'cli done')
    assert.equal(JSON.parse(row.raw_envelope_json).summary, 'cli done')
    db.close()
  })

  test('CLI dry-runs avoid execution and side effects, and missing input exits 1', (t) => {
    const dir = tempDir(t)
    const transcript = path.join(dir, 'dry.json')
    writeJson(transcript, { messages: [{ content: [{ type: 'text', text: 'dry run' }] }] })
    const dryDb = path.join(dir, 'should-not-exist.sqlite')

    const dry = runCli(['--transcript', transcript, '--dry-run', '--json'], { DATABASE_PATH: dryDb })
    assert.equal(dry.status, 0, dry.stderr)
    const dryOut = JSON.parse(dry.stdout)
    assert.equal(dryOut.dryRun, true)
    assert.equal(dryOut.summary, 'dry run')
    assert.equal(fs.existsSync(dryDb), false)

    const agyDb = path.join(dir, 'agy.sqlite')
    const agyDry = runCli(['--conversation', 'conv-9', '--dry-run', '--json'], { DATABASE_PATH: agyDb })
    assert.equal(agyDry.status, 0, agyDry.stderr)
    const agyOut = JSON.parse(agyDry.stdout)
    assert.equal(agyOut.dryRun, true)
    assert.equal(agyOut.conversationId, 'conv-9')
    assert.ok(agyOut.agyArgs.includes('--conversation'))
    assert.deepEqual(agyOut.agyArgs.slice(-2), ['-p', DEFAULT_HARVEST_PROMPT])
    assert.equal(fs.existsSync(agyDb), false)

    const missing = runCli([], { DATABASE_PATH: path.join(dir, 'none.sqlite') })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /Specify --conversation <id> or --latest/)
  })
})
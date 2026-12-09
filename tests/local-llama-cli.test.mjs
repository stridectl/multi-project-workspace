import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LOCAL_LLAMA_MODELS,
  appendSessionTurn,
  composePrompt,
  loadLocalLlamaConfig,
  loadSessionHistory,
  sanitizeSessionId,
  stripLlamaBanner
} from '../scripts/local-llama-cli.mjs'

const CLI = fileURLToPath(new URL('../scripts/local-llama-cli.mjs', import.meta.url))
const MODEL_0_5B = LOCAL_LLAMA_MODELS['0.5b'].file

async function tmpDir(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function cleanEnv(overrides = {}) {
  const env = { ...process.env }
  for (const key of ['LLAMA_MODELS_DIR', 'LOCAL_LLAMA_CONFIG', 'LOCAL_LLAMA_SESSIONS_DIR', 'DISPATCH_MAX_LOAD_RATIO']) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { env: cleanEnv(env), encoding: 'utf8', timeout: 20000 })
}

function parseJson(result) {
  try {
    return JSON.parse(result.stdout)
  } catch {
    return null
  }
}

async function makeFakeLlamaCli(dir, { stdout = 'ok\n', stderr = '', exitCode = 0 } = {}) {
  const binDir = path.join(dir, 'bin')
  await mkdir(binDir, { recursive: true })
  const record = path.join(dir, 'args.json')
  const script = path.join(binDir, 'llama-cli')
  await writeFile(
    script,
    '#!/usr/bin/env node\n' +
      'const fs = require("node:fs")\n' +
      `fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)))\n` +
      `process.stdout.write(${JSON.stringify(stdout)})\n` +
      `process.stderr.write(${JSON.stringify(stderr)})\n` +
      `process.exit(${exitCode})\n`
  )
  await chmod(script, 0o755)
  return { binDir, record }
}

describe('local-llama-cli helpers', () => {
  test('sanitizeSessionId keeps safe characters and replaces unsafe ones', () => {
    assert.equal(sanitizeSessionId('sess-1.v2'), 'sess-1.v2')
    assert.equal(sanitizeSessionId('my session/1'), 'my_session_1')
    assert.equal(sanitizeSessionId('../escape'), '.._escape')
    assert.equal(sanitizeSessionId(''), null)
    assert.equal(sanitizeSessionId(null), null)
    assert.equal(sanitizeSessionId(undefined), null)
  })

  test('loadLocalLlamaConfig returns {} for missing, invalid, or non-object configs', async (t) => {
    const dir = await tmpDir(t, 'llc-config-')

    assert.deepEqual(loadLocalLlamaConfig(path.join(dir, 'missing.json')), {})

    await writeFile(path.join(dir, 'broken.json'), '{not json')
    assert.deepEqual(loadLocalLlamaConfig(path.join(dir, 'broken.json')), {})

    await writeFile(path.join(dir, 'scalar.json'), '42')
    assert.deepEqual(loadLocalLlamaConfig(path.join(dir, 'scalar.json')), {})

    await writeFile(path.join(dir, 'ok.json'), JSON.stringify({ defaultModel: '1.5b', maxTokens: 64 }))
    assert.deepEqual(loadLocalLlamaConfig(path.join(dir, 'ok.json')), { defaultModel: '1.5b', maxTokens: 64 })
  })

  test('loadSessionHistory keeps the last N turns, skips corrupt lines, and stays inside the sessions dir', async (t) => {
    const dir = await tmpDir(t, 'llc-history-')
    assert.deepEqual(loadSessionHistory('missing', dir), [])

    for (const prompt of ['p1', 'p2', 'p3', 'p4', 'p5']) {
      appendSessionTurn('sess', { prompt, reply: `a${prompt.slice(1)}` }, dir)
    }
    appendSessionTurn('sess', { prompt: 'p6', reply: 'a6' }, dir)
    await writeFile(path.join(dir, 'sess.jsonl'), `${await readFile(path.join(dir, 'sess.jsonl'), 'utf8')}not-json\n`)

    const all = loadSessionHistory('sess', dir, 10)
    assert.equal(all.length, 6)
    assert.equal(all.at(-1).prompt, 'p6')

    assert.deepEqual(loadSessionHistory('sess', dir, 3).map((r) => r.prompt), ['p4', 'p5', 'p6'])

    const escapeId = '../llc-escape'
    await appendSessionTurn(escapeId, { prompt: 'x', reply: 'y' }, dir)
    assert.equal(loadSessionHistory(escapeId, dir).length, 1)
    assert.ok(existsSync(path.join(dir, '.._llc-escape.jsonl')))
    assert.ok(!existsSync(path.join(dir, '..', '.._llc-escape.jsonl')))
  })

  test('appendSessionTurn creates a private sessions dir and records each turn with a timestamp', async (t) => {
    const dir = await tmpDir(t, 'llc-append-')

    assert.equal(appendSessionTurn('', { prompt: 'x', reply: 'y' }, dir), null)

    const file = appendSessionTurn('s1', { model: '0.5b', prompt: 'hi', reply: 'hello' }, dir)
    assert.equal(file, path.join(dir, 's1.jsonl'))
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)

    const line = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(line.model, '0.5b')
    assert.equal(line.prompt, 'hi')
    assert.equal(line.reply, 'hello')
    assert.ok(!Number.isNaN(Date.parse(line.at)))

    appendSessionTurn('s1', { prompt: 'again', reply: 'hi' }, dir)
    const lines = (await readFile(file, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[1]).prompt, 'again')
  })

  test('composePrompt orders skill, history, and prompt with trimmed blocks', () => {
    assert.equal(composePrompt({ prompt: '  hello  ' }), 'hello')
    assert.equal(composePrompt({ prompt: '   ' }), '')
    assert.equal(composePrompt({ skillText: '\n Be terse.\n', prompt: 'q' }), '[SKILL]\nBe terse.\n\nq')
    assert.equal(
      composePrompt({
        history: [
          { prompt: 'u1', reply: 'a1' },
          { prompt: 'u2', reply: 'a2' }
        ],
        prompt: 'q'
      }),
      '[HISTORY]\nUser: u1\nAssistant: a1\nUser: u2\nAssistant: a2\n\nq'
    )
    assert.equal(
      composePrompt({
        skillText: 's',
        history: [{ prompt: 'u', reply: 'a' }],
        prompt: 'q'
      }),
      '[SKILL]\ns\n\n[HISTORY]\nUser: u\nAssistant: a\n\nq'
    )
  })

  test('stripLlamaBanner drops the model header, prompt echo, and exit lines', () => {
    const raw = [
      'load_tensors:      0.00ms',
      'llm_load_tensors:  1.23ms',
      '[ Prompt: hi',
      '> ',
      'Hello there',
      'Exiting...',
      ''
    ].join('\n')

    assert.equal(stripLlamaBanner(raw), 'Hello there')
    assert.equal(stripLlamaBanner('  line one  \nline two  '), 'line one  \nline two')
    assert.equal(stripLlamaBanner(''), '')
    assert.equal(stripLlamaBanner(undefined), '')
  })
})

describe('local-llama-cli.mjs CLI', () => {
  test('--help prints usage and exits 0 without resolving a model', () => {
    const res = runCli(['--help'])

    assert.equal(res.status, 0)
    assert.match(res.stdout, /Usage: node scripts\/local-llama-cli\.mjs/)
    assert.match(res.stdout, /--execute/)
    assert.match(res.stdout, /--session/)
  })

  test('rejects unknown models and missing or invalid prompt/skill inputs before the gate', async (t) => {
    const dir = await tmpDir(t, 'llc-validation-')
    const promptFile = path.join(dir, 'prompt.txt')
    await writeFile(promptFile, 'hi')

    const unknown = runCli(['--json', '-m', '7b', '-p', 'hi'])
    assert.equal(unknown.status, 1)
    const unknownPayload = parseJson(unknown)
    assert.equal(unknownPayload.ok, false)
    assert.match(unknownPayload.reason, /^unknown_model:7b/)
    assert.equal(unknownPayload.cliArtifactBoundary.mergeNativeArtifacts, false)

    const noPrompt = runCli(['--json'])
    assert.equal(noPrompt.status, 1)
    assert.equal(parseJson(noPrompt).reason, 'prompt_required')

    const blankPrompt = runCli(['--json', '-p', '   '])
    assert.equal(blankPrompt.status, 1)
    assert.equal(parseJson(blankPrompt).reason, 'prompt_required')

    const missingPromptFile = runCli(['--json', '--prompt-file', path.join(dir, 'nope.txt')])
    assert.equal(missingPromptFile.status, 1)
    assert.equal(parseJson(missingPromptFile).reason, `prompt_file_not_found:${path.join(dir, 'nope.txt')}`)

    const missingSkill = runCli([
      '--json',
      '--prompt-file',
      promptFile,
      '--skill',
      path.join(dir, 'no-skill.md')
    ])
    assert.equal(missingSkill.status, 1)
    assert.match(parseJson(missingSkill).reason, /^skill_not_found:/)
  })

  test('dry-run prints a plan with the model path, spawn argv, and loaded context', async (t) => {
    const dir = await tmpDir(t, 'llc-dryrun-')
    const models = path.join(dir, 'models')
    const sessions = path.join(dir, 'sessions')
    await mkdir(models)
    await writeFile(path.join(models, MODEL_0_5B), '')

    const skill = path.join(dir, 'skill.md')
    await writeFile(skill, 'Be terse.\n')
    const promptFile = path.join(dir, 'prompt.txt')
    await writeFile(promptFile, 'sum 1+1\n')

    appendSessionTurn('sess one', { prompt: 'u1', reply: 'a1' }, sessions)
    appendSessionTurn('sess one', { prompt: 'u2', reply: 'a2' }, sessions)

    const res = runCli(
      ['--json', '--prompt-file', promptFile, '--skill', skill, '--session', 'sess one', '-n', '32', '-t', '6'],
      {
        LLAMA_MODELS_DIR: models,
        LOCAL_LLAMA_SESSIONS_DIR: sessions,
        DISPATCH_MAX_LOAD_RATIO: '100'
      }
    )
    const plan = parseJson(res)
    assert.ok(plan, res.stdout)

    if (plan.gate.verdict !== 'admitted') {
      assert.equal(res.status, 3)
      assert.equal(plan.reason, plan.gate.primaryReason)
      return
    }

    assert.equal(res.status, 0, res.stderr)
    assert.equal(plan.ok, true)
    assert.equal(plan.mode, 'dry-run')
    assert.equal(plan.model, '0.5b')
    assert.equal(plan.modelPath, path.join(models, MODEL_0_5B))
    assert.equal(plan.modelExists, true)
    assert.equal(plan.session, 'sess_one')
    assert.equal(plan.historyTurnsLoaded, 2)
    assert.equal(plan.skillLoaded, true)
    assert.equal(plan.cliArtifactBoundary.mergeNativeArtifacts, false)
    assert.deepEqual(plan.wouldSpawn, {
      bin: 'llama-cli',
      argv: [
        '-m',
        path.join(models, MODEL_0_5B),
        '-p',
        '<prompt>',
        '-n',
        '32',
        '-t',
        '6',
        '--single-turn'
      ]
    })
  })

  test('dry-run never appends to session memory', async (t) => {
    const dir = await tmpDir(t, 'llc-nosession-')
    const sessions = path.join(dir, 'sessions')
    const existing = appendSessionTurn('existing', { prompt: 'p', reply: 'r' }, sessions)
    const before = await readFile(existing, 'utf8')

    const res = runCli(['--json', '-p', 'hi', '--session', 'existing'], {
      LLAMA_MODELS_DIR: dir,
      LOCAL_LLAMA_SESSIONS_DIR: sessions,
      DISPATCH_MAX_LOAD_RATIO: '100'
    })

    assert.equal(await readFile(existing, 'utf8'), before)
    assert.deepEqual((await readdir(sessions)).sort(), ['existing.jsonl'])
    assert.ok(!existsSync(path.join(sessions, 'fresh.jsonl')))

    runCli(['--json', '-p', 'hi', '--session', 'fresh'], {
      LLAMA_MODELS_DIR: dir,
      LOCAL_LLAMA_SESSIONS_DIR: sessions,
      DISPATCH_MAX_LOAD_RATIO: '100'
    })
    assert.deepEqual((await readdir(sessions)).sort(), ['existing.jsonl'])
  })

  test('--execute runs llama-cli with the composed prompt and records the turn', async (t) => {
    const dir = await tmpDir(t, 'llc-exec-')
    const models = path.join(dir, 'models')
    const sessions = path.join(dir, 'sessions')
    await mkdir(models)
    await writeFile(path.join(models, MODEL_0_5B), '')
    appendSessionTurn('sess 1', { prompt: 'prev', reply: 'ok' }, sessions)

    const fake = await makeFakeLlamaCli(dir, {
      stdout: 'llama_init: ok\n[ Prompt: hello\n> \n42\nExiting...\n'
    })

    const res = runCli(
      ['--json', '--execute', '-p', '  hello  ', '--session', 'sess 1', '-n', '32', '-t', '6'],
      {
        LLAMA_MODELS_DIR: models,
        LOCAL_LLAMA_SESSIONS_DIR: sessions,
        PATH: `${fake.binDir}:${process.env.PATH}`,
        DISPATCH_MAX_LOAD_RATIO: '100'
      }
    )

    assert.equal(res.status, 0, res.stderr)
    const payload = parseJson(res)
    assert.equal(payload.ok, true)
    assert.equal(payload.mode, 'execute')
    assert.equal(payload.text, '42')
    assert.equal(payload.session, 'sess_1')
    assert.equal(payload.exitCode, 0)

    const argv = JSON.parse(await readFile(fake.record, 'utf8'))
    assert.deepEqual(argv, [
      '-m',
      path.join(models, MODEL_0_5B),
      '-p',
      '[HISTORY]\nUser: prev\nAssistant: ok\n\nhello',
      '-n',
      '32',
      '-t',
      '6',
      '--single-turn'
    ])

    const lines = (await readFile(path.join(sessions, 'sess_1.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[1].model, '0.5b')
    assert.equal(lines[1].prompt, 'hello')
    assert.equal(lines[1].reply, '42')
    assert.ok(!Number.isNaN(Date.parse(lines[1].at)))
  })

  test('--execute reports failure and does not record a turn', async (t) => {
    const dir = await tmpDir(t, 'llc-exec-fail-')
    const models = path.join(dir, 'models')
    const sessions = path.join(dir, 'sessions')
    await mkdir(models)
    await writeFile(path.join(models, MODEL_0_5B), '')

    const fake = await makeFakeLlamaCli(dir, { stdout: 'partial\n', stderr: 'boom\n', exitCode: 7 })

    const res = runCli(['--json', '--execute', '-p', 'hi', '--session', 's1', '-t', '2'], {
      LLAMA_MODELS_DIR: models,
      LOCAL_LLAMA_SESSIONS_DIR: sessions,
      PATH: `${fake.binDir}:${process.env.PATH}`,
      DISPATCH_MAX_LOAD_RATIO: '100'
    })

    assert.equal(res.status, 1)
    const payload = parseJson(res)
    assert.equal(payload.ok, false)
    assert.equal(payload.exitCode, 7)
    assert.match(payload.text, /partial/)
    assert.match(payload.text, /boom/)
    assert.ok(!existsSync(path.join(sessions, 's1.jsonl')))
  })
})
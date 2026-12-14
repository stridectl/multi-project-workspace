import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const directScript = join(repoRoot, 'scripts/swarm-direct.mjs')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-direct-ai-ask-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const captureFile = join(root, 'capture.json')
  const mockBin = join(root, 'mock-ai-ask')
  writeFileSync(mockBin, `#!${process.execPath}\nimport fs from 'node:fs'\nconst args = process.argv.slice(2)\nconst value = (flag) => args[args.indexOf(flag) + 1]\nconst promptFile = value('--prompt')\nconst outputFile = value('--out')\nfs.writeFileSync(process.env.AI_ASK_CAPTURE, JSON.stringify({ args, prompt: fs.readFileSync(promptFile, 'utf8'), tempDir: promptFile.slice(0, promptFile.lastIndexOf('/')) }))\nfs.writeFileSync(outputFile, 'mock ai-ask answer')\n`)
  chmodSync(mockBin, 0o755)
  function run(provider, extraEnv = {}) {
    return spawnSync(process.execPath, [directScript, '--provider', provider, '--prompt', 'user request', '--repo', root, '--json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, AI_ASK_BIN: mockBin, AI_ASK_CAPTURE: captureFile, ...extraEnv }
    })
  }
  return { root, captureFile, mockBin, run }
}


function captured(f) {
  return JSON.parse(readFileSync(f.captureFile, 'utf8'))
}

test('ai-ask provider aliases invoke the expected backend without paid authorization', (t) => {
  const f = fixture(t)
  const cases = [
    ['ai-ask', 'opencode'],
    ['ai-ask-opencode', 'opencode'],
    ['ai-ask-gemini', 'gemini'],
    ['ai-ask-cf', 'cf'],
    ['ai-ask-cloudflare', 'cf'],
    ['ai-ask-openrouter', 'opencode', 'console-openrouter/openrouter/free'],
    ['ai-ask-groq', 'opencode', 'console-groq/openai/gpt-oss-120b'],
    ['ai-ask-nvidia', 'opencode', 'console-nvidia/deepseek-ai/deepseek-v4.1-flash']
  ]
  for (const [provider, expected, expectedModel] of cases) {
    const result = f.run(provider)
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.ok, true)
    assert.equal(output.provider, provider)
    assert.equal(output.finalAnswer, 'mock ai-ask answer')
    const call = captured(f)
    assert.deepEqual(call.args.slice(0, 2), ['--provider', expected])
    assert.ok(call.args.includes('--prompt'))
    assert.ok(call.args.includes('--out'))
    if (expectedModel) {
      assert.ok(call.args.includes('--model'))
      assert.equal(call.args[call.args.indexOf('--model') + 1], expectedModel)
    }
    assert.equal(call.args.includes('--allow-paid'), false)
    assert.match(call.prompt, /### SYSTEM/)
    assert.match(call.prompt, /### USER[\s\S]*user request/)
    assert.equal(existsSync(call.tempDir), false, 'per-call temporary directory must be removed')
  }
})

test('ai-ask fails closed when the configured executable is missing', (t) => {
  const f = fixture(t)
  const result = f.run('ai-ask-gemini', { AI_ASK_BIN: join(f.root, 'missing-ai-ask') })
  assert.equal(result.status, 127)
  assert.match(result.stderr, /ai-ask executable unavailable or not executable/)
  assert.equal(existsSync(f.captureFile), false)
})

test('ai-ask fails closed when the configured executable is not executable', (t) => {
  const f = fixture(t)
  chmodSync(f.mockBin, 0o644)
  const result = f.run('ai-ask-cf')
  assert.equal(result.status, 127)
  assert.match(result.stderr, /ai-ask executable unavailable or not executable/)
  assert.equal(existsSync(f.captureFile), false)
})

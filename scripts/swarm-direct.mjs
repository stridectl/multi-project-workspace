#!/usr/bin/env node
/**
 * Lightweight direct tool-calling CLI (`swarm direct`, <30 MB RAM).
 * Supports Cloudflare Workers AI (`cloudflare`), Vercel AI Gateway (`vercel`),
 * and Graphn AI (`graphn`)
 * with allowlisted local tools (`read_file`, `git_grep`, opt-in `protected_write`).
 */
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { runDirectToolLoop } from '../apps/api/src/toolchain/dispatch/direct-tool-loop.js'

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`Usage: node scripts/swarm-direct.mjs --provider <cloudflare|vercel|graphn|ai-ask|ai-ask-opencode|ai-ask-gemini|ai-ask-cf|ai-ask-cloudflare|ai-ask-openrouter|ai-ask-groq|ai-ask-nvidia> --prompt <text> [options]
      --provider <cloudflare|vercel|graphn|ai-ask-*>  Direct endpoint (default: cloudflare; ai-ask defaults to opencode)
  -p, --prompt <text>                 Prompt text (required)
      --repo <dir>                    Repository root for local tools (default: cwd)
      --max-turns <n>                 Max tool-loop turns (default: 4)
      --allow-writes                  Enable protected_write tool (default: read-only)
      --json                          Output JSON
  -h, --help                          Show this help
`)
  process.exit(0)
}

const opts = { provider: 'cloudflare', prompt: '', repoDir: process.cwd(), maxTurns: 4, allowWrites: false, json: false }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--json') opts.json = true
  else if (a === '--allow-writes') opts.allowWrites = true
  else if (a === '--provider') opts.provider = argv[++i]
  else if (a === '--prompt' || a === '-p') opts.prompt = argv[++i]
  else if (a === '--repo') opts.repoDir = resolve(argv[++i])
  else if (a === '--max-turns') opts.maxTurns = Number(argv[++i]) || 4
}

if (!opts.prompt.trim()) {
  process.stderr.write('swarm-direct: missing --prompt <text>\n')
  process.exit(1)
}

function readEnvVal(paths, keyName) {
  if (process.env[keyName]) return process.env[keyName]
  for (const p of paths) {
    if (!existsSync(p)) continue
    const m = readFileSync(p, 'utf8').match(new RegExp(`^(?:export\\s+)?${keyName}=(.+)$`, 'm'))
    if (m) return m[1].trim().replace(/^["']|["']$/g, '')
  }
  return ''
}

const home = homedir()
let callModel
// CACHE-C-314: last usage object seen from the provider (OpenAI-compatible
// usage includes prompt_tokens_details.cached_tokens where supported).
let lastUsage = null
const captureUsage = (r) => { lastUsage = r?.usage ?? null; return r }

if (opts.provider === 'cloudflare') {
  const paths = [join(home, 'Code/entry/AI/cloudflare-ai/.env'), join(home, 'Code/entry/ENV/.env')]
  const tok = readEnvVal(paths, 'CLOUDFLARE_API_TOKEN')
  const acc = readEnvVal(paths, 'CLOUDFLARE_ACCOUNT_ID')
  if (!tok || !acc) { process.stderr.write('swarm-direct: missing CLOUDFLARE_API_TOKEN/ACCOUNT_ID\n'); process.exit(1) }
  callModel = async (messages) => {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acc}/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages })
    }).then((x) => x.json()).then(captureUsage)
    return r?.result?.response ?? ''
  }
} else if (opts.provider === 'vercel') {
  const paths = [join(home, 'Code/entry/AI/vercel/.env'), join(home, 'Code/ENTRY/AI/vercel/.env'), join(home, 'Code/entry/ENV/.env'), join(home, 'Code/ENTRY/ENV/.env')]
  const key = readEnvVal(paths, 'AI_GATEWAY_API_KEY')
  if (!key) { process.stderr.write('swarm-direct: missing AI_GATEWAY_API_KEY\n'); process.exit(1) }
  callModel = async (messages) => {
    const r = await fetch('https://ai-gateway.vercel.sh/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'google/gemini-2.5-flash-lite', messages })
    }).then((x) => x.json()).then(captureUsage)
    return r?.choices?.[0]?.message?.content ?? ''
  }
} else if (['ai-ask', 'ai-ask-opencode', 'ai-ask-gemini', 'ai-ask-cf', 'ai-ask-cloudflare', 'ai-ask-openrouter', 'ai-ask-groq', 'ai-ask-nvidia'].includes(opts.provider)) {
  const aiAskModel = ({
    'ai-ask-openrouter': 'console-openrouter/openrouter/free',
    'ai-ask-groq': 'console-groq/openai/gpt-oss-120b',
    'ai-ask-nvidia': 'console-nvidia/deepseek-ai/deepseek-v4.1-flash'
  })[opts.provider] || null
  const aiAskProvider = ({
    'ai-ask': 'opencode',
    'ai-ask-opencode': 'opencode',
    'ai-ask-openrouter': 'opencode',
    'ai-ask-groq': 'opencode',
    'ai-ask-nvidia': 'opencode',
    'ai-ask-gemini': 'gemini',
    'ai-ask-cf': 'cf',
    'ai-ask-cloudflare': 'cf'
  })[opts.provider]
  const aiAskBin = process.env.AI_ASK_BIN || join(home, 'Code/entry/AI/ai-ask.sh')
  try {
    if (!statSync(aiAskBin).isFile()) throw new Error('not_a_regular_file')
    accessSync(aiAskBin, constants.X_OK)
  } catch {
    process.stderr.write(`swarm-direct: ai-ask executable unavailable or not executable: ${aiAskBin}\n`)
    process.exit(127)
  }
  callModel = async (messages) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'swarm-direct-ai-ask-'))
    const promptFile = join(tempDir, 'prompt.md')
    const outputFile = join(tempDir, 'response.md')
    try {
      const promptText = messages.map((message) => `### ${String(message.role || 'message').toUpperCase()}\n\n${String(message.content ?? '')}`).join('\n\n')
      writeFileSync(promptFile, promptText, { encoding: 'utf8', mode: 0o600 })
      const aiAskArgs = ['--provider', aiAskProvider, '--prompt', promptFile, '--out', outputFile]
      if (aiAskModel) aiAskArgs.push('--model', aiAskModel)
      const result = spawnSync(aiAskBin, aiAskArgs, {
        cwd: opts.repoDir,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024
      })
      if (result.error) throw new Error(`ai_ask_spawn_failed:${result.error.message}`)
      if (result.status !== 0) {
        const detail = String(result.stderr || result.stdout || '').trim()
        throw new Error(`ai_ask_failed:${result.status}${detail ? `:${detail}` : ''}`)
      }
      if (!existsSync(outputFile) || !statSync(outputFile).isFile()) {
        throw new Error('ai_ask_output_missing')
      }
      return readFileSync(outputFile, 'utf8')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
} else if (opts.provider === 'graphn') {
  // Graphn AI: OpenAI-compatible gateway (model.graphn.ai). Credentials live in a
  // plain env file outside any repo; it must never be committed.
  const paths = [join(home, 'Code/entry/AI/graphn/graphn.env'), join(home, 'Code/entry/ENV/.env')]
  // Graphn-native key names win; OPENAI_* spellings remain as fallback for
  // existing env files (the same var names mean OpenAI elsewhere).
  const key = readEnvVal(paths, 'GRAPHN_API_KEY') || readEnvVal(paths, 'OPENAI_API_KEY')
  const baseUrl = readEnvVal(paths, 'GRAPHN_BASE_URL') || readEnvVal(paths, 'OPENAI_BASE_URL') || 'https://model.graphn.ai/v1'
  if (!key) { process.stderr.write('swarm-direct: missing GRAPHN_API_KEY (graphn.env)\\n'); process.exit(1) }
  callModel = async (messages) => {
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages })
    }).then((x) => x.json()).then(captureUsage)
    return r?.choices?.[0]?.message?.content ?? ''
  }
} else {
  process.stderr.write(`swarm-direct: unsupported provider '${opts.provider}'\n`)
  process.exit(1)
}

const t0 = Date.now()
const res = await runDirectToolLoop({
  callModel,
  prompt: opts.prompt,
  repoDir: opts.repoDir,
  maxTurns: opts.maxTurns,
  allowWrites: opts.allowWrites
})
const out = { ...res, provider: opts.provider, durationMs: Date.now() - t0 }
// CACHE-C-314: surface the provider's usage report (cached tokens where supported).
if (lastUsage && typeof lastUsage === 'object') out.usage = lastUsage
process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `${res.finalAnswer || ''}\n`)
process.exit(res.ok ? 0 : 1)

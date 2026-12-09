#!/usr/bin/env node
import { statePaths } from './swarm-state-paths.mjs'
/**
 * Zero-LLM ($0 token) pre-implementation redundancy scan + canonical translation layer (WFL-C-309).
 *
 * 1. Translates compressed operator phrases into canonical workspace terms & files.
 * 2. Scans SWARM_WORKSPACE_ROOT via swarm-scan-workflows.mjs for matching existing artifacts.
 * 3. Performs a bounded, read-only, secret-redacted scan across local CLI session logs
 *    (~/.vibe, ~/.codex, ~/.local/share/opencode, ~/.local/state/curl-ai-bridge/sessions,
 *    ~/.gemini/antigravity-cli/brain) — overridable via SWARM_PREFLIGHT_LOG_DIRS.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCAN_SCRIPT = join(__dirname, 'swarm-scan-workflows.mjs')

const LOG_EXTS = new Set(['.jsonl', '.json', '.md', '.txt', '.log'])
const MAX_FILES_PER_DIR = 15
const MAX_BYTES_PER_FILE = 64 * 1024
const SNIPPET_RADIUS = 80

export const CANONICAL_GLOSSARY = [
  {
    id: 'mechanical-verification',
    patterns: [/mechanically/i, /not just hypothetically/i, /prove it works/i, /live[- ]?probe/i],
    canonicalTerm: 'unit-test + live-probe verification',
    target: 'apps/api/test/*.test.js + live CLI dry-run/probe',
    guidance: 'Verify with deterministic unit tests AND a live read-only/dry-run CLI probe before closing.'
  },
  {
    id: 'operator-auth-gate',
    patterns: [/operator[- ]authorization/i, /only escalate rare/i, /non-recoverable/i, /destructive/i],
    canonicalTerm: 'operator-authorization gate (non-recoverable / billing-quota only)',
    target: 'GEMINI.md (Safety & Autonomy Rules)',
    guidance: 'Auto-execute safe/recoverable mutations; escalate only non-recoverable ops (force-push, hard-reset, DROP/rm) or billing/quota.'
  },
  {
    id: 'no-cron-baton',
    patterns: [/\bno cron\b/i, /baton[- ]?pass/i, /relay/i, /handoff/i],
    canonicalTerm: 'baton-passing via swarm relay + swarm handoff (strictly no cron)',
    target: 'scripts/swarm-cli.sh (relay / handoff / overnight)',
    guidance: 'Never schedule cron jobs; use cooperative baton-passing via swarm relay and swarm handoff.'
  },
  {
    id: 'no-auto-daemon',
    patterns: [/opencode serve/i, /no browser/i, /auto[- ]?launch/i, /standalone/i],
    canonicalTerm: 'zero-daemon / explicit opt-in (--spawn + confirmation, opencode run --standalone)',
    target: 'GEMINI.md (Hard Rules) + stridectl/src/runtime/spawner.ts',
    guidance: 'Never auto-launch opencode serve or browsers; require explicit --spawn opt-in or use opencode run --standalone.'
  },
  {
    id: 'extend-canonical',
    patterns: [/zero[- ]?bloat/i, /redundan/i, /split[- ]?brain/i, /duplicate/i, /canonical artifact/i],
    canonicalTerm: 'scan-first canonical extension (no parallel wrappers)',
    target: 'scripts/swarm-preflight.mjs + scripts/swarm-scan-workflows.mjs',
    guidance: 'Extend existing canonical scripts/modules instead of creating parallel concepts or wrappers.'
  },
  {
    id: 'graceful-stop-drain',
    patterns: [/graceful stop/i, /drain/i, /kill[- ]?switch/i, /checkpoint/i],
    canonicalTerm: 'cooperative drain + stop-checkpoint + stale-lock reconciliation',
    target: 'scripts/swarm-lifecycle.mjs (swarm stop / swarm resume)',
    guidance: 'Use swarm stop --drain <sec> and swarm resume [--fresh] instead of ad-hoc kill-switch edits.'
  },
  {
    id: 'portable-relocate',
    patterns: [/relocate/i, /rename\/move/i, /hardcoded path/i, /portable workspace/i],
    canonicalTerm: '4-stage dry-run-by-default workspace relocation',
    target: 'scripts/swarm-relocate.mjs (swarm relocate)',
    guidance: 'Use swarm relocate (scan -> fenced move -> ref rewrite -> live-probe verify) with dry-run default.'
  }
]

const SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9_-]{12,})\b/g,
  /\b(gh[pousr]_[a-zA-Z0-9]{16,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(Bearer\s+[a-zA-Z0-9._-]{12,})\b/gi,
  /\b((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi
]

export function redactSecrets(text) {
  let out = text
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix) => {
      if (prefix && /[:=]/.test(prefix)) return `${prefix}[REDACTED]`
      return '[REDACTED]'
    })
  }
  return out
}

export function translatePhrases(query) {
  const hits = []
  for (const entry of CANONICAL_GLOSSARY) {
    if (entry.patterns.some((re) => re.test(query))) {
      hits.push({
        id: entry.id,
        canonicalTerm: entry.canonicalTerm,
        target: entry.target,
        guidance: entry.guidance
      })
    }
  }
  return hits
}

function tokenizeQuery(query) {
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'not', 'just', 'only', 'add', 'new', 'use'])
  return [...new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter((t) => t.length >= 3 && !stop.has(t))
  )]
}

export function scanCodebaseMatches(query, rootDir, translatedTerms = []) {
  const extra = translatedTerms.map((t) => `${t.target} ${t.canonicalTerm}`).join(' ')
  const tokens = tokenizeQuery(`${query} ${extra}`)
  if (!tokens.length || !existsSync(SCAN_SCRIPT)) return { matches: [], scanError: null }

  const res = spawnSync(process.execPath, [SCAN_SCRIPT, '--json', '--root', rootDir], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024
  })
  if (res.status !== 0 || !res.stdout) {
    return { matches: [], scanError: (res.stderr || 'swarm-scan-workflows failed').trim() }
  }

  let report
  try {
    report = JSON.parse(res.stdout)
  } catch {
    return { matches: [], scanError: 'invalid JSON from swarm-scan-workflows' }
  }

  const pool = new Map()
  for (const item of [...(report.criticalForAi || []), ...(report.topPortable || [])]) {
    pool.set(`${item.repo}/${item.relPath}`, item)
  }
  for (const dup of report.duplicates || []) {
    for (const [index, p] of (dup.paths || []).entries()) {
      const existing = pool.get(p)
      // The first sorted path is the original; later paths are the duplicates.
      if (index === 0 && existing) continue
      const [repo, ...rest] = p.split('/')
      pool.set(p, {
        ...(existing || { repo, relPath: rest.join('/'), stem: dup.stem }),
        kind: 'duplicate-stem'
      })
    }
  }

  const scored = []
  for (const [fullKey, item] of pool.entries()) {
    const hay = `${item.repo} ${item.relPath} ${item.stem || ''}`.toLowerCase()
    const matchedTokens = tokens.filter((t) => hay.includes(t))
    if (matchedTokens.length > 0) {
      scored.push({
        path: fullKey,
        stem: item.stem || null,
        kind: item.kind || 'script',
        matchedTokens,
        score: matchedTokens.length
      })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return { matches: scored.slice(0, 10), scanError: null }
}

function collectRecentFiles(dir, maxFiles = MAX_FILES_PER_DIR, maxDepth = 3) {
  const files = []
  function walk(current, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.git') || entry.name === 'node_modules') continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile() && LOG_EXTS.has(extname(entry.name).toLowerCase())) {
        try {
          const st = statSync(full)
          if (st.size > 0) files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {
          // ignore unreadable files
        }
      }
    }
  }
  if (existsSync(dir)) walk(dir, 0)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files.slice(0, maxFiles)
}

export function getDefaultLogDirs() {
  if (process.env.SWARM_PREFLIGHT_LOG_DIRS !== undefined) {
    return process.env.SWARM_PREFLIGHT_LOG_DIRS
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const home = homedir()
  return [
    join(home, '.vibe'),
    join(home, '.codex'),
    join(home, '.local', 'share', 'opencode'),
    statePaths(process.env).sessionsDir,
    join(home, '.gemini', 'antigravity-cli', 'brain')
  ]
}

export function scanPromptHistory(query, logDirs = getDefaultLogDirs()) {
  const tokens = tokenizeQuery(query)
  if (!tokens.length) return { scannedDirs: [], scannedFiles: 0, matches: [] }

  const scannedDirs = []
  let scannedFiles = 0
  const matches = []

  for (const dir of logDirs) {
    if (!existsSync(dir)) continue
    scannedDirs.push(dir)
    const recent = collectRecentFiles(dir, MAX_FILES_PER_DIR)
    for (const file of recent) {
      scannedFiles += 1
      let raw = ''
      try {
        const buf = readFileSync(file.path)
        const slice = buf.length > MAX_BYTES_PER_FILE ? buf.subarray(buf.length - MAX_BYTES_PER_FILE) : buf
        raw = slice.toString('utf8')
      } catch {
        continue
      }
      const lower = raw.toLowerCase()
      const matchedTokens = tokens.filter((t) => lower.includes(t))
      if (matchedTokens.length === 0) continue

      const firstIdx = lower.indexOf(matchedTokens[0])
      const start = Math.max(0, firstIdx - SNIPPET_RADIUS)
      const end = Math.min(raw.length, firstIdx + matchedTokens[0].length + SNIPPET_RADIUS)
      const snippet = redactSecrets(raw.slice(start, end).replace(/\s+/g, ' ').trim())

      matches.push({
        sourceDir: dir,
        file: file.path,
        matchedTokens,
        score: matchedTokens.length,
        snippet
      })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
  return { scannedDirs, scannedFiles, matches: matches.slice(0, 10) }
}

export function runPreflight(query, opts = {}) {
  const rootDir = resolve(opts.rootDir || process.env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code'))
  const logDirs = opts.logDirs || getDefaultLogDirs()

  const translatedTerms = translatePhrases(query)
  const code = scanCodebaseMatches(query, rootDir, translatedTerms)
  const history = scanPromptHistory(query, logDirs)

  const shouldExtend = translatedTerms.length > 0 || code.matches.length > 0 || history.matches.length > 0
  return {
    ok: true,
    schema: 'swarm.preflight/v1',
    query,
    rootDir,
    translatedTerms,
    existingCodeMatches: code.matches,
    codeScanError: code.scanError,
    promptHistory: {
      scannedDirs: history.scannedDirs,
      scannedFiles: history.scannedFiles,
      matches: history.matches
    },
    recommendation: shouldExtend ? 'extend-existing' : 'new-artifact-ok',
    llmTokensUsed: 0
  }
}

function parseCli(argv) {
  let json = false
  let rootDir = null
  const parts = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') json = true
    else if (a === '--root' && argv[i + 1]) rootDir = argv[++i]
    else if (a === '-h' || a === '--help') {
      console.log('Usage: swarm preflight "<query>" [--root <dir>] [--json]')
      process.exit(0)
    } else {
      parts.push(a)
    }
  }
  return { query: parts.join(' ').trim(), json, rootDir }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const { query, json, rootDir } = parseCli(process.argv.slice(2))
  if (!query) {
    console.error('Error: query is required. Usage: swarm preflight "<query>" [--json]')
    process.exit(2)
  }
  const report = runPreflight(query, { rootDir })
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`swarm preflight: "${report.query}" -> ${report.recommendation} ($0 tokens)`)
    if (report.translatedTerms.length) {
      console.log('\nCanonical translations:')
      for (const t of report.translatedTerms) {
        console.log(`  - [${t.id}] ${t.canonicalTerm} -> ${t.target}`)
      }
    }
    if (report.existingCodeMatches.length) {
      console.log('\nExisting codebase matches:')
      for (const m of report.existingCodeMatches) {
        console.log(`  - ${m.path} (${m.matchedTokens.join(', ')})`)
      }
    }
    if (report.promptHistory.matches.length) {
      console.log(`\nPrompt history matches (${report.promptHistory.scannedFiles} recent files scanned):`)
      for (const h of report.promptHistory.matches.slice(0, 5)) {
        console.log(`  - ${h.file}: "${h.snippet}"`)
      }
    }
    if (report.recommendation === 'new-artifact-ok') {
      console.log('\nNo existing canonical match found — safe to introduce a new artifact.')
    }
  }
}

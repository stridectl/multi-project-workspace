/**
 * Runtime log collectors (#460): tick cron.log tail + allowlisted
 * user-service journals, redacted server-side before anything reaches
 * the browser. Read-only; fixed unit allowlist (no arbitrary units).
 *
 * Redaction rules are credential-context patterns only (commit SHAs and
 * other bare hex in logs are preserved):
 * - KEY=value for credential-ish keys (api_key/secret/token/password/…)
 * - Authorization/Bearer credentials and URL userinfo passwords
 * - Known token shapes: ghp_/github_pat_, sk-…, AKIA…, JWT (eyJ…)
 * - PEM private-key blocks (stateful, across lines)
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'

export const JOURNAL_UNITS = Object.freeze(['swarm-api', 'swarm-overnight', 'mpw-api', 'mpw-python-satellite'])
const MAX_LINES = 500
const TAIL_BYTES = 512 * 1024

const CREDENTIAL_PATTERNS = [
  [/\b((?:api[_-]?key|apikey|secret|token|password|passwd|pwd|credential|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*\s*[:=]\s*)\S+/gi, '$1[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]'],
  [/\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)\S+/gi, '$1[REDACTED]'],
  [/(\/\/[^/\s:@]+:)[^/\s@]+(@)/g, '$1[REDACTED]$2'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]'],
  [/\bAKIA[A-Z0-9]{16}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]']
]

export function redactLines(lines) {
  const out = []
  let inPem = false
  for (const raw of lines) {
    let line = String(raw)
    if (inPem) {
      if (line.includes('-----END ') && line.includes('PRIVATE KEY-----')) inPem = false
      out.push('[REDACTED PEM BLOCK]')
      continue
    }
    if (line.includes('-----BEGIN ') && line.includes('PRIVATE KEY-----')) {
      inPem = true
      out.push('[REDACTED PEM BLOCK]')
      continue
    }
    for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
      line = line.replace(pattern, replacement)
    }
    out.push(line)
  }
  return out
}

function clampLines(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1) return 100
  return Math.min(Math.floor(n), MAX_LINES)
}

export function collectTickLog({ env = process.env, lines } = {}) {
  const paths = statePaths(env)
  const file = join(paths.overnightDir, 'cron.log')
  const count = clampLines(lines)
  if (!existsSync(file)) {
    return { source: 'tick', exists: false, lines: [] }
  }
  const size = statSync(file).size
  const start = Math.max(0, size - TAIL_BYTES)
  const length = size - start
  const fd = openSync(file, 'r')
  let text
  try {
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, start)
    text = buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
  let rawLines = text.split('\n')
  if (start > 0) rawLines = rawLines.slice(1) // drop partial first line
  rawLines = rawLines.filter((line) => line.length > 0).slice(-count)
  return { source: 'tick', exists: true, fileBytes: size, lines: redactLines(rawLines) }
}

const defaultRunJournal = (args) =>
  execFileSync('journalctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 4 * 1024 * 1024 })

export function collectJournalLog({ unit, lines, runJournal = defaultRunJournal } = {}) {
  if (!JOURNAL_UNITS.includes(unit)) {
    throw Object.assign(new Error(`unknown journal unit: ${unit}`), { code: 'unknown_unit' })
  }
  const count = clampLines(lines)
  const out = runJournal(['--user', '-u', unit, '-n', String(count), '--no-pager', '-o', 'short-iso'])
  const rawLines = String(out).split('\n').filter((line) => line.length > 0)
  return { source: 'journal', unit, lines: redactLines(rawLines) }
}

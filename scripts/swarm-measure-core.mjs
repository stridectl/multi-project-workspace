// Objective: Pure swarm-measure algebra - ledger keys, lesson penalties, sibling tokens and CLI parsing.
// Requirements: Zero host I/O. Arguments and records are values; the adapter owns ledger reads and the clock.
// Relevant Files: scripts/swarm-measure.mjs (adapter), scripts/swarm-measure-core.mjs
// Important Context: Extracted from the user file swarm-measure.mjs without behavior change.
import { join, resolve } from 'node:path'

export function measureLedgerPath(caseDir) {
  return join(resolve(caseDir, '..'), 'measurements', 'decision-outcomes.jsonl')
}

/**
 * W3 (#290): a measured reopen is a failed decision — emit it as a durable
 * LES-DECISION-* lesson so future Decide passes can penalize the failed option
 * class even with zero relay telemetry (cold-start). Append-only JSONL, 0600.
 */

export function decisionLessonPenalty(lessons, text, { maxPenalty = 30 } = {}) {
  const lower = String(text || '').toLowerCase()
  let penalty = 0
  for (const l of lessons) {
    for (const tag of l.tags || []) {
      if (lower.includes(tag)) {
        penalty += 15
        break
      }
    }
  }
  return Math.min(penalty, maxPenalty)
}

function measuredKey(row) {
  // A case may be resolved, measured, reopened, and re-resolved: the ledger key is
  // the (caseId, resolution instant) pair so each decision is measured exactly once.
  return `${row.caseId}|${row.decisionAt || ''}`
}

export const SIBLING_TOKENS = ['gemini-api', 'hermes', 'opencode', 'agy', 'copilot', 'cline', 'codex', 'vibe', 'direct']

/**
 * Sum the failureClass/ok distribution over relay-pipeline-*.json reports. Never throws per file.
 * failureClassesByToken attributes each failed attempt to any sibling token whose first
 * hyphen segment prefixes the model name (e.g. `gemini-api` matches `gemini-3.8-flash`),
 * so case-solve can penalize only the siblings that actually failed.
 *
 * #310: failures are also split by report recency (file mtime) into
 * failureClassesRecent (within recentWindowMs, default 7 days) and
 * failureClassesHistorical (older). Additionally, evidence-less legacy-shape
 * rows (exit code/signal only, no stderr — pre-#278 instrumentation) are counted
 * in failureClassesBackfilled so the improve loop can treat them as advisory
 * ("re-run to capture evidence") instead of live actionable failures.
 * The total `failureClasses` map is unchanged, so existing consumers keep
 * their semantics.
 */

export const DEFAULT_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function parseArgs(argv) {
  const opts = { apply: false, json: false, caseDir: null, stateDir: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') opts.apply = true
    else if (a === '--json') opts.json = true
    else if (a === '--case-dir') opts.caseDir = resolve(argv[++i])
    else if (a === '--state-dir') opts.stateDir = resolve(argv[++i])
    else if (a === '--help' || a === '-h') opts.help = true
  }
  return opts
}

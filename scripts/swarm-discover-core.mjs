// Objective: Pure discovery algebra - evidence fingerprints, seed payload parsing and remote/todo classification.
// Requirements: Zero host I/O. Payloads and lines are values; the adapter owns processes, files and the clock.
// Relevant Files: scripts/swarm-discover.mjs (adapter), scripts/swarm-discover-core.mjs
// Important Context: Extracted from the user file swarm-discover.mjs without behavior change.
import { createHash } from 'node:crypto'

export function computeEvidenceFingerprint({
  source = 'unknown',
  summary = '',
  headSha = '',
  discoveryKey = '',
  repository = '',
  worktree = '',
  laneId = ''
} = {}) {
  const hash = createHash('sha256')
    .update([source, headSha, String(summary).trim(), discoveryKey, repository, worktree, laneId].join('|'))
    .digest('hex')
    .slice(0, 16)
  return {
    version: 2,
    hash,
    source,
    headSha,
    discoveryKey: discoveryKey || null,
    repository: repository || null,
    worktree: worktree || null,
    laneId: laneId || null
  }
}

// `git grep TODO|FIXME` also matches identifiers and enum values. Only surface
// explicit comment markers so code such as `TODO: 'todo'` cannot become work.

export function isActionableTodoComment(line) {
  if (typeof line !== 'string') return false
  return /(?:\/\/|\/\*|\*|#|<!--)\s*(?:TODO|FIXME)\b/i.test(line)
}

/**
 * CLI adapters over `split-brain-scanner.js` (#251). Hashing, hazard detection and
 * 4-bucket classification live in the canonical module; this file only shapes the
 * discover CLI payload and candidates.
 */

export function isGithubRemote(remoteUrl) {
  if (typeof remoteUrl !== 'string' || !remoteUrl.trim()) return false
  const url = remoteUrl.trim()
  // scp-style: [user@]host:path (no scheme)
  const scpMatch = /^(?:[^@/]+@)?([^/:]+):(?![/]).+$/.exec(url)
  if (scpMatch) return scpMatch[1].toLowerCase() === 'github.com'
  try {
    const parsed = new URL(url)
    return parsed.hostname.toLowerCase() === 'github.com'
  } catch {
    return false
  }
}

/**
 * GitHub Issues discovery. Queries open issues via `gh issue list` and maps each
 * into a disc-issue-<number> candidate. Fails closed: any missing gh binary,
 * timeout, non-github remote or malformed output yields an empty list rather
 * than an error, so discovery never breaks on repos without GitHub.
 */

export function parseSeedPayload(parsed) {
  if (Array.isArray(parsed)) return parsed
  if (Array.isArray(parsed?.tasks)) return parsed.tasks
  // Support relay-discover-report/v1 (prioritized_work + multi_option_cases)
  const items = []
  if (Array.isArray(parsed?.prioritized_work)) {
    for (const w of parsed.prioritized_work) {
      if (!w?.id) continue
      items.push({
        taskId: String(w.id),
        summary: w.title || w.summary || w.id,
        priority: w.priority || 'P2',
        costTier: w.costTier || 'daily',
        source: 'relay_discover',
        options: Array.isArray(w.options)
          ? w.options.map((o, idx) => (typeof o === 'object' && o ? o : { id: `opt-${idx + 1}`, label: String(o) }))
          : [],
        objective: w.objective,
        goal: w.goal,
        reason: w.reason,
        intent: w.intent,
        evidence: w.evidence,
        evidenceRefs: w.evidenceRefs,
        acceptanceCriteria: w.acceptanceCriteria,
        constraints: w.constraints,
        assumptions: w.assumptions,
        scope: w.scope,
        provenance: w.provenance
      })
    }
  }
  if (Array.isArray(parsed?.multi_option_cases)) {
    for (const c of parsed.multi_option_cases) {
      if (!c?.id) continue
      items.push({
        taskId: String(c.id),
        summary: c.title || c.id,
        priority: c.priority || 'P2',
        costTier: c.costTier || 'local',
        source: 'relay_discover_case',
        options: Array.isArray(c.options) ? c.options : [],
        objective: c.objective,
        goal: c.goal,
        reason: c.reason,
        intent: c.intent,
        evidence: c.evidence,
        evidenceRefs: c.evidenceRefs,
        acceptanceCriteria: c.acceptanceCriteria,
        constraints: c.constraints,
        assumptions: c.assumptions,
        scope: c.scope,
        provenance: c.provenance
      })
    }
  }
  return items
}

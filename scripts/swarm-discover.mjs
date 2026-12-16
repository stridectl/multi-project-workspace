#!/usr/bin/env node
/**
 * SP-009 Part 2: Zero-LLM Discover / Create / Rediscover CLI.
 *
 * Completes the 6-stage closed loop:
 *   Discover/Create -> Prioritize/Schedule -> Plan/Replan -> Build/Rebuild -> Review/Publish -> Rediscover
 *
 * Defaults to --dry-run (zero writes). Pass --apply --queue-dir <dir> to enqueue newly
 * discovered tasks (deduplicated by taskId) into the SP-007/SP-009 job queue.
 *
 * Periodic discovery also scans the durable state tree for split-brain conditions
 * and can maintain a progressive mtime/hash workspace index. All scanning, hashing
 * and classification is delegated to `split-brain-scanner.js` (#251) — this CLI is
 * a shaping adapter, never a second authority. Opt-in read-only external-root
 * scanning inventories directories without mutating any file.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { safeGitArgs } from '../apps/api/src/gitSafe.js'
import { statePaths } from '../scripts/swarm-state-paths.mjs'
import {
  scanExternalProjects,
  scanSplitBrainHazards,
  scanWorkspaceProgressive
} from '../apps/api/src/toolchain/dispatch/split-brain-scanner.js'
import { createTask, readQueue, queueStats, resolveQueueTaskPath } from '../apps/api/src/toolchain/dispatch/job-queue.js'
import { rankTasks, scoreTask } from '../apps/api/src/toolchain/dispatch/task-prioritizer.js'
import { createWorkItem } from '../apps/api/src/toolchain/dispatch/case-task-lifecycle.js'
import { readCases, writeCase } from '../apps/api/src/toolchain/dispatch/case-registry.js'
import { defaultDiscoveryDir, readDiscoveries, writeDiscovery } from '../apps/api/src/toolchain/dispatch/discovery-registry.js'
import { isReconcilable } from '../apps/api/src/toolchain/dispatch/cas-state.js'
import { appendLifecycleTransition } from '../apps/api/src/toolchain/dispatch/lifecycle-audit.js'
import { planEvidenceSupersession, applyEvidenceSupersession } from '../apps/api/src/toolchain/dispatch/evidence-supersession.js'

function auditDuplicate(auditDir, event) {
  if (!auditDir) return
  try {
    appendLifecycleTransition(auditDir, event)
  } catch { /* telemetry is best-effort; discovery results are unchanged */ }
}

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
export function readJsonSafe(path) {
  if (!path || !existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/**
 * Progressive workspace index adapter. External roots stay inventory-only; the
 * canonical indexer runs once for the primary (repo) root and persists only on
 * `--apply`. A discovery window is read-only by default.
 */
export function scanWorkspaceIndex({ roots = [], indexPath = null, env = process.env, apply = false } = {}) {
  const path = indexPath || statePaths(env).workspaceIndexPath
  const primary = roots.find((r) => r && (typeof r === 'string' || r.path))
  if (!primary) return { ok: true, changed: false, fileCount: 0, path }
  const rootDir = typeof primary === 'string' ? primary : primary.path
  const scanned = scanWorkspaceProgressive({ rootDir, indexPath: path, env, persist: Boolean(apply) })
  return {
    ok: scanned.ok,
    changed: scanned.changed,
    fileCount: scanned.totalFiles,
    path: scanned.indexPath,
    scanned: scanned.scanned,
    cacheHits: scanned.cacheHits,
    hashed: scanned.hashed
  }
}

/**
 * Split-brain discovery adapter: delegates to the canonical hazard scanner and
 * maps its `id/severity/detail` hazards into the CLI's finding shape (no local
 * hazard logic, no extra `inline_state_paths` check).
 */
export function discoverSplitBrainChecks({ env = process.env, stateRoot = null, nowMs = Date.now() } = {}) {
  const effectiveEnv = stateRoot ? { ...env, SWARM_STATE_DIR: stateRoot } : env
  const scanned = scanSplitBrainHazards({ env: effectiveEnv, nowMs })
  const findings = (scanned.hazards || []).map((h) => ({ kind: h.id, severity: h.severity, detail: h.detail }))
  return {
    ok: scanned.ok,
    checkCount: 4,
    findingCount: scanned.hazardCount,
    findings,
    hazards: scanned.hazards,
    stateRoot: statePaths(effectiveEnv).root
  }
}

function splitBrainCandidates(checks) {
  return (checks.findings || []).map((f) => ({
    taskId: `disc-splitbrain-${f.kind}`,
    source: 'split_brain',
    priority: f.severity || 'P1',
    blocker: true,
    costTier: 'local',
    summary: `Split-brain check '${f.kind}': ${f.detail}`,
    jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
  }))
}

/**
 * External-root inventory adapter: canonical 4-bucket classifier plus canonical
 * progressive indexer for the file count. Proposes read-only split/merge cases and
 * never writes to the external root. Use externalRoots: [{ path, readOnly: true }].
 */
export function discoverExternalRoots({ externalRoots = [], env = process.env } = {}) {
  const candidates = []
  const inventories = []
  for (const spec of externalRoots) {
    const dir = typeof spec === 'string' ? spec : spec?.path
    if (!dir || !existsSync(dir)) continue
    const root = resolve(dir)
    const classified = scanExternalProjects(root)
    const inventory = scanWorkspaceProgressive({ rootDir: root, env, persist: false })
    const fileCount = inventory.totalFiles
    const buckets = {}
    for (const item of classified.items || []) buckets[item.bucket] = (buckets[item.bucket] || 0) + 1
    inventories.push({ root, fileCount, readOnly: true, buckets })
    candidates.push({
      taskId: `disc-extroot-${createHash('sha256').update(root).digest('hex').slice(0, 10)}`,
      source: 'external_root',
      priority: 'P2',
      blocker: false,
      costTier: 'local',
      readOnly: true,
      kind: 'case',
      buckets,
      options: [
        { id: 'split', label: `Keep ${root} separate (read-only inventory of ${fileCount} file(s))` },
        { id: 'merge', label: `Consolidate ${root} into the governed workspace (requires operator authorization)` }
      ],
      summary: `External root ${root}: read-only split/merge consolidation (${fileCount} file(s))`,
      jobs: [{ type: 'plan' }, { type: 'review' }]
    })
  }
  return { candidates, inventories, candidateCount: candidates.length }
}

/**
 * Parse a git remote URL and return true only when the host is exactly
 * github.com. Supports https://github.com/owner/repo, ssh://git@github.com/...,
 * and scp-style git@github.com:owner/repo. Rejects lookalike hosts such as
 * evilgithub.com.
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
export function discoverGithubIssues({ repoDir = process.cwd(), maxIssues = 10, exec = execFileSync } = {}) {
  if (!repoDir || !maxIssues || maxIssues < 1) return []
  let remoteUrl = ''
  try {
    remoteUrl = exec('git', safeGitArgs(repoDir, ['remote', 'get-url', 'origin']), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim()
  } catch {
    return []
  }
  if (!isGithubRemote(remoteUrl)) return []
  let raw = ''
  try {
    raw = exec('gh', [
      'issue', 'list',
      '--state', 'open',
      '--limit', String(Math.floor(maxIssues)),
      '--json', 'number,title,labels,url'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, cwd: repoDir })
  } catch {
    return []
  }
  let issues
  try {
    issues = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(issues)) return []
  return issues.filter((i) => i && Number.isFinite(i.number))
}

export function safeGit(repoDir, args, { exec = execFileSync } = {}) {
  try {
    // Remote agents may run as root while the checkout belongs to the desktop user.
    // Trust only this explicit repository for this one Git invocation; never mutate
    // global/system Git configuration and never weaken safe.directory globally.
    return exec('git', safeGitArgs(repoDir, args), {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
    }).trim()
  } catch {
    return ''
  }
}

/**
 * Return stable shared-repository identity plus the actual checkout identity.
 * Linked worktrees share --git-common-dir but have distinct --show-toplevel paths.
 */
export function resolveGitEvidenceIdentity(root, { exec = execFileSync } = {}) {
  const commonGitDir = safeGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { exec })
  const worktreeRoot = safeGit(root, ['rev-parse', '--show-toplevel'], { exec })
  // Standard non-bare repositories keep shared metadata in <repository>/.git.
  // Use that parent as the stable repository root so existing primary-checkout
  // evidence (repository === worktree === root) remains compatible after upgrade.
  const repositoryRoot = commonGitDir
    ? (basename(commonGitDir) === '.git' ? dirname(commonGitDir) : commonGitDir)
    : worktreeRoot
  return {
    repository: repositoryRoot || resolve(root),
    worktree: worktreeRoot || resolve(root)
  }
}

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

export function resolveDiscoveryRepos(rootDir, { exec = execFileSync } = {}) {
  const root = resolve(rootDir)
  if (safeGit(root, ['rev-parse', '--is-inside-work-tree'], { exec }) === 'true') {
    return [{ dir: root, prefix: '', repoName: '' }]
  }
  const repos = []
  try {
    const entries = readdirSync(root).sort()
    for (const name of entries) {
      if (name.startsWith('.') || name === 'node_modules') continue
      const child = join(root, name)
      try {
        if (!statSync(child).isDirectory()) continue
      } catch { continue }
      if (existsSync(join(child, '.git'))) {
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'repo'
        repos.push({ dir: child, prefix: `${slug}-`, repoName: name })
      }
      if (repos.length >= 20) break
    }
  } catch { /* unreadable dir falls back to root */ }
  return repos.length ? repos : [{ dir: root, prefix: '', repoName: '' }]
}

export function discoverCandidates({
  repoDir = process.cwd(),
  seedTasks = [],
  seedOnly = false,
  maxTodos = 5,
  env = process.env,
  splitBrain = true,
  externalRoots = [],
  githubIssues = true,
  maxIssues = 10,
  ghExec = execFileSync
} = {}) {
  const root = resolve(repoDir)
  const candidates = []

  // Periodic split-brain discovery. Findings only appear when a real anomaly is
  // present, so a healthy tree adds no candidates. Never mutates state.
  if (!seedOnly && splitBrain !== false) {
    candidates.push(...splitBrainCandidates(discoverSplitBrainChecks({ env })))
  }

  // Opt-in read-only external-root inventory (split/merge consolidation cases).
  if (!seedOnly && Array.isArray(externalRoots) && externalRoots.length) {
    candidates.push(...discoverExternalRoots({ externalRoots, env }).candidates)
  }

  const targetRepos = seedOnly ? [] : resolveDiscoveryRepos(root)
  const injectedIssues = Array.isArray(githubIssues) ? githubIssues : null

  for (const { dir: scanDir, prefix, repoName } of targetRepos) {
    const repoTag = repoName ? `[${repoName}] ` : ''

    // Compare against HEAD so both staged and unstaged tracked changes are visible.
    const dirtyTracked = safeGit(scanDir, ['diff', 'HEAD', '--name-only'])
    if (dirtyTracked) {
      const files = dirtyTracked.split(/\r?\n/).filter(Boolean)
      candidates.push({
        taskId: `disc-${prefix}dirty-tracked`,
        source: 'git_diff',
        priority: 'P1',
        blocker: false,
        costTier: 'local',
        summary: `${repoTag}Review ${files.length} modified tracked file(s): ${files.slice(0, 5).join(', ')}`.slice(0, 160),
        jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }, { type: 'publish' }]
      })
    }

    const untracked = safeGit(scanDir, ['ls-files', '--others', '--exclude-standard'])
    if (untracked) {
      const files = untracked.split(/\r?\n/).filter(Boolean)
      candidates.push({
        taskId: `disc-${prefix}untracked-files`,
        source: 'git_untracked',
        priority: 'P2',
        blocker: false,
        costTier: 'local',
        summary: `${repoTag}Review ${files.length} untracked file(s): ${files.slice(0, 5).join(', ')}`.slice(0, 160),
        jobs: [{ type: 'plan' }, { type: 'review' }]
      })
    }

    const unpushed = safeGit(scanDir, ['log', '--oneline', '@{u}..HEAD'])
    if (unpushed) {
      const commits = unpushed.split(/\r?\n/).filter(Boolean)
      candidates.push({
        taskId: `disc-${prefix}unpushed-commits`,
        source: 'git_unpushed',
        priority: 'P2',
        blocker: false,
        costTier: 'local',
        summary: `${repoTag}Push ${commits.length} unpushed commit(s): ${commits.slice(0, 3).join(' | ')}`.slice(0, 160),
        jobs: [{ type: 'plan' }, { type: 'review' }, { type: 'publish' }]
      })
    }

    const todos = safeGit(scanDir, ['grep', '-n', '-I', '-E', 'FIXME|TODO', '--', 'scripts/', 'src/', 'packages/', 'apps/api/src/toolchain/', ':!scripts/swarm-discover.mjs'])
    if (todos) {
      const lines = todos.split(/\r?\n/).filter(isActionableTodoComment).slice(0, maxTodos)
      lines.forEach((line, idx) => {
        const isFixme = /\bFIXME\b/.test(line)
        candidates.push({
          taskId: `disc-${prefix}todo-${idx + 1}`,
          kind: 'discovery',
          state: 'open_discovery',
          options: [],
          source: isFixme ? 'git_fixme' : 'git_todo',
          priority: isFixme ? 'P1' : 'P2',
          blocker: false,
          costTier: 'local',
          summary: `${repoTag}${line}`.slice(0, 160),
          jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
        })
      })
    }

    // $0 defect detector: repo requires .node-version in pretest (scripts/require-node.mjs) but file is missing.
    if (existsSync(join(scanDir, 'scripts', 'require-node.mjs')) && !existsSync(join(scanDir, '.node-version'))) {
      candidates.push({
        taskId: `disc-${prefix}missing-node-version`,
        kind: 'discovery',
        state: 'open_discovery',
        options: [],
        source: 'pretest_probe',
        priority: 'P1',
        blocker: false,
        costTier: 'local',
        summary: `${repoTag}Missing .node-version required by scripts/require-node.mjs (breaks npm test pretest)`.slice(0, 160),
        jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
      })
    }

    // $0 case-sensitivity detector: scans scripts/*.mjs and scripts/*.js for
    // hardcoded 'Code/ENTRY' or 'ENTRY/' occurring before or without a lowercase
    // 'Code/entry' or 'entry/' check, and registers a P2 non-blocker candidate.
    const entryDir = resolve(repoDir)
    const offendingFiles = []
    const entryExts = ['.mjs', '.js']
    for (const ext of entryExts) {
      const dir = join(entryDir, 'scripts')
      if (!existsSync(dir)) continue
      try {
        for (const file of readdirSync(dir).sort()) {
          if (!file.endsWith(ext)) continue
          const path = join(dir, file)
          const content = readFileSync(path, 'utf8')
          const hasUpper = /Code\/ENTRY|ENTRY\//.test(content)
          const hasLower = /Code\/entry|entry\//.test(content)
          if (hasUpper && !hasLower) {
            offendingFiles.push(file)
          }
        }
      } catch { /* skip unreadable dirs */ }
    }
    if (offendingFiles.length) {
      candidates.push({
        taskId: `disc-case-sensitive-entry-path`,
        kind: 'discovery',
        state: 'open_discovery',
        options: [],
        source: 'case_sensitivity_detector',
        priority: 'P2',
        blocker: false,
        costTier: 'local',
        summary: `${repoTag}Case-sensitive entry path: hardcoded Code/ENTRY or ENTRY/ found in ${offendingFiles.join(', ')} without corresponding Code/entry or entry/ check`.slice(0, 160),
        jobs: [{ type: 'plan' }, { type: 'review' }]
      })
    }

    // $0 detector: quota parsing must route JSON arrays through json.loads so
    // invalid non-object JSON fails closed instead of being misread as CSV.
    const corePath = join(scanDir, 'src', 'core.py')
    if (existsSync(corePath)) {
      try {
        const coreSource = readFileSync(corePath, 'utf8')
        const quotaParser = coreSource.match(/def _parse_remaining_quota\([\s\S]*?(?=\ndef |\nif __name__|$)/)?.[0] || ''
        if (/raw_quota\.startswith\(\s*['"]\{['"]\s*\)/.test(quotaParser)) {
          candidates.push({
            taskId: `disc-${prefix}quota-json-array-parser`,
            kind: 'discovery',
            state: 'open_discovery',
            options: [],
            source: 'core_quota_json_detector',
            priority: 'P2',
            blocker: false,
            costTier: 'local',
            summary: `${repoTag}src/core.py quota parser recognizes JSON objects but routes JSON arrays through CSV parsing`.slice(0, 160),
            jobs: [{ type: 'plan' }, { type: 'review' }]
          })
        }
      } catch { /* skip unreadable source */ }
    }

    // $0 regression detector: every spawned daily-burn CLI and every explicit T1
    // core CLI path must record a centralized exit handoff for exhausted sessions.
    const agentsEvergreenPath = join(scanDir, "src", "evergreen.py")
    const agentsCorePath = join(scanDir, "src", "core.py")
    if (existsSync(agentsEvergreenPath) && existsSync(agentsCorePath)) {
      try {
        const evergreenSource = readFileSync(agentsEvergreenPath, "utf8")
        const coreSource = readFileSync(agentsCorePath, "utf8")
        const burnExecutor = evergreenSource.match(/def execute_daily_burn\([\s\S]*?(?=\ndef |\nif __name__|$)/)?.[0] || ""
        const sessionRunner = coreSource.match(/def _make_t1_session_runner\([\s\S]*?(?=\ndef |\nif __name__|$)/)?.[0] || ""
        const diffReviewer = coreSource.match(/def _make_t1_reviewer\([\s\S]*?(?=\ndef |\nif __name__|$)/)?.[0] || ""
        const missingHandoff = !/wrapped_worker_cli\.py/.test(burnExecutor)
          || !/_run_recorded_cli\(/.test(sessionRunner)
          || !/_run_recorded_cli\(/.test(diffReviewer)
        if (missingHandoff) {
          candidates.push({
            taskId: `disc-${prefix}cli-session-handoff-bypass`,
            kind: "discovery",
            state: "open_discovery",
            options: [],
            source: "central_session_handoff_detector",
            priority: "P1",
            blocker: false,
            costTier: "local",
            summary: `${repoTag}A live CLI worker path bypasses centralized session handoff/indexing; quota failures may be unavailable to query`.slice(0, 160),
            jobs: [{ type: "plan" }, { type: "build" }, { type: "review" }]
          })
        }
      } catch { /* skip unreadable source */ }
    }

    // GitHub Issues discovery (opt-out via githubIssues: false). Fails closed to
    // an empty list, so non-GitHub repos add nothing.
    if (githubIssues !== false) {
      const issues = injectedIssues
        ? (scanDir === targetRepos[0].dir ? injectedIssues : [])
        : discoverGithubIssues({ repoDir: scanDir, maxIssues, exec: ghExec })
      for (const issue of issues) {
        const num = issue?.number
        if (!Number.isInteger(num) || num <= 0) continue
        const labels = Array.isArray(issue.labels)
          ? issue.labels.map((l) => (typeof l === 'object' && l ? l.name : String(l))).filter(Boolean)
          : []
        candidates.push({
          taskId: `disc-${prefix}issue-${num}`,
          kind: 'discovery',
          state: 'open_discovery',
          options: [],
          source: 'github_issue',
          priority: 'P2',
          blocker: false,
          costTier: 'local',
          readOnly: true,
          labels,
          url: issue.url || '',
          summary: `${repoTag}${issue.title || `Issue #${num}`}${labels.length ? ` [${labels.join(', ')}]` : ''}`.slice(0, 160),
          jobs: [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
        })
      }
    }
  }

  for (const s of seedTasks) {
    if (!s?.taskId) continue
    const options = Array.isArray(s.options) ? s.options : []
    const workItem = options.length === 0
      ? { id: String(s.taskId), title: s.summary || s.taskId, kind: 'discovery', state: 'open_discovery', options: [], priority: s.priority || 'P2', costTier: s.costTier || 'daily' }
      : createWorkItem({
          id: String(s.taskId),
          title: s.summary || s.taskId,
          options,
          priority: s.priority || 'P2',
          costTier: s.costTier || 'daily'
        })
    candidates.push({
      taskId: workItem.id,
      kind: workItem.kind,
      state: workItem.state,
      options: workItem.options,
      source: s.source || 'seed',
      priority: workItem.priority,
      blocker: Boolean(s.blocker),
      unblocksCount: Number(s.unblocksCount || 0),
      costTier: workItem.costTier,
      summary: workItem.title,
      objective: s.objective,
      goal: s.goal,
      reason: s.reason,
      intent: s.intent,
      evidence: s.evidence,
      evidenceRefs: s.evidenceRefs,
      acceptanceCriteria: s.acceptanceCriteria,
      constraints: s.constraints,
      assumptions: s.assumptions,
      scope: s.scope,
      provenance: s.provenance,
      jobs: Array.isArray(s.jobs) && s.jobs.length ? s.jobs : [{ type: 'plan' }, { type: 'build' }, { type: 'review' }]
    })
  }

  const headSha = safeGit(root, ['rev-parse', '--short', 'HEAD']) || 'no-git'
  const { repository, worktree } = resolveGitEvidenceIdentity(root)
  const laneId = process.env.SWARM_LANE_ID || basename(worktree) || 'default'
  return rankTasks(candidates).map((c) => {
    const discoveryKey = c.discoveryKey || c.taskId
    const evidenceFingerprint = computeEvidenceFingerprint({
      source: c.source,
      summary: c.summary,
      headSha,
      discoveryKey,
      repository,
      worktree,
      laneId
    })
    return {
      ...c,
      headSha,
      discoveryKey,
      laneId,
      repository,
      worktree,
      evidenceFingerprint,
      fingerprint: evidenceFingerprint.hash,
      evidence: {
        ...(c.evidence && typeof c.evidence === 'object' ? c.evidence : {}),
        discoveryKey,
        fingerprint: evidenceFingerprint,
        headSha,
        summary: c.summary,
        repository,
        worktree,
        laneId,
        capturedAt: new Date().toISOString()
      },
      provenance: {
        ...(c.provenance && typeof c.provenance === 'object' ? c.provenance : {}),
        discoveryKey,
        laneId,
        repository,
        worktree
      },
      score: scoreTask(c)
    }
  })
}

/**
 * Auto-archive any active `disc-*` task in queueDir whose premise is no longer present
 * in the live discovered candidate set (e.g., `disc-dirty-tracked` after tree is clean).
 */
export function reconcileStaleDiscoveredTasks(queueDir, candidates, { apply = false } = {}) {
  if (!queueDir || !existsSync(queueDir)) return { expiredCount: 0, expired: [] }
  const liveIds = new Set((candidates || []).map((c) => c.taskId))
  const liveKeys = new Set((candidates || []).map((c) => c.discoveryKey || c.taskId))
  const existing = readQueue(queueDir)
  const expired = []
  const archiveDir = join(queueDir, '..', 'archive')
  // #210/#212: only resting states may be archived. Anything scheduled/planning/building/
  // reviewing/publishing is left untouched (in_flight_skip), so an active item can never
  // disappear mid-window.
  for (const t of existing) {
    const taskId = String(t.taskId || t.id || '')
    if (!taskId.startsWith('disc-')) continue
    if (!isReconcilable(t.state)) continue
    const key = t?.evidence?.discoveryKey || t?.provenance?.discoveryKey || taskId
    if (!liveIds.has(taskId) && !liveKeys.has(key)) {
      expired.push(taskId)
      if (apply) {
        const src = resolveQueueTaskPath(queueDir, taskId).find((p) => existsSync(p))
        if (src) {
          mkdirSync(archiveDir, { recursive: true })
          renameSync(src, join(archiveDir, `${taskId}.json`))
        }
      }
    }
  }
  return { expiredCount: expired.length, expired }
}

export function syncDiscoveredToQueue(queueDir, candidates, { apply = false, caseDir = null, discoveryDir = null, auditDir = null, reconcile = true } = {}) {
  const reconciled = reconcile ? reconcileStaleDiscoveredTasks(queueDir, candidates, { apply }) : { expiredCount: 0, expired: [] }
  const existing = readQueue(queueDir)
  const supersessionPlan = planEvidenceSupersession({ liveCandidates: candidates, existingTasks: existing })
  const supersession = applyEvidenceSupersession(queueDir, supersessionPlan, { apply, auditDir })
  const existingIds = new Set(existing.map((t) => String(t.taskId).toLowerCase()))
  // #431: supersession seeds replacement tasks before the main loop runs. Treat
  // seeded replacement IDs as already-existing so the main loop never creates a
  // duplicate for a candidate whose taskId matches a just-seeded replacement.
  for (const id of (supersession.seeded || [])) existingIds.add(String(id).toLowerCase())
  const existingCaseIds = new Set(caseDir ? readCases(caseDir).map((c) => String(c.id).toLowerCase()) : [])
  const existingDiscoveryIds = new Set(discoveryDir ? readDiscoveries(discoveryDir).map((d) => String(d.id).toLowerCase()) : [])
  const fpHash = (v) => (v && typeof v === 'object' ? (v.hash || v.digest || null) : v || null)
  // #210/#212: fingerprint dedupe. A candidate matching an already-tracked resting record
  // is attached to it rather than duplicated into a second contradictory task/case/discovery.
  const knownFingerprints = new Set([
    ...existing.map((t) => fpHash(t.fingerprint || t.evidenceFingerprint)),
    ...(caseDir ? readCases(caseDir).map((c) => fpHash(c.fingerprint || c.evidenceFingerprint)) : []),
    ...(discoveryDir ? readDiscoveries(discoveryDir).map((d) => fpHash(d.fingerprint || d.evidenceFingerprint)) : [])
  ].filter(Boolean))
  const created = []
  const cases = []
  const discoveries = []
  const skipped = []

  for (const c of candidates) {
    const fp = fpHash(c.fingerprint || c.evidenceFingerprint)
    if (fp && knownFingerprints.has(fp)) {
      skipped.push(`${c.taskId}:duplicate_fingerprint`)
      auditDuplicate(auditDir, {
        event: 'duplicate_fingerprint',
        reason: 'duplicate_fingerprint',
        fingerprint: fp,
        taskId: c.taskId ?? null
      })
      continue
    }
    // Guard: zero-option seeds must never be emitted as queue tasks.
    if (c.source === 'seed' && (!Array.isArray(c.options) || c.options.length === 0) && c.kind !== 'discovery') {
      c.kind = 'discovery'
      c.state = 'open_discovery'
    }
    // The `disc-` prefix is the discovery namespace. A candidate carrying it must
    // never be written as a queue task: the queue filename namespace is shared with
    // discovery ids, so a disc- task would be indistinguishable from a discovery
    // record and discovery sync would mistake it for a candidate. Map it onto the
    // discovery registry instead of createTask, and record the mapping explicitly.
    if (typeof c.taskId === 'string' && c.taskId.startsWith('disc-') && c.kind !== 'discovery') {
      c.kind = 'discovery'
      c.state = 'open_discovery'
      skipped.push(`${c.taskId}:disc_id_mapped_to_discovery`)
      auditDuplicate(auditDir, {
        event: 'disc_id_kind_collision',
        reason: 'disc_id_mapped_to_discovery',
        taskId: c.taskId
      })
    }
    if (c.kind === 'discovery') {
      if (existingDiscoveryIds.has(String(c.taskId).toLowerCase())) {
        skipped.push(c.taskId)
        continue
      }
      if (apply && discoveryDir) {
        writeDiscovery(discoveryDir, {
          id: c.taskId,
          title: c.summary,
          kind: 'discovery',
          state: 'open_discovery',
          priority: c.priority,
          costTier: c.costTier,
          options: [],
          selectedOption: null,
          source: c.source || 'discover',
          evidenceFingerprint: fp || null,
          intent: c.intent,
          objective: c.objective,
          goal: c.goal,
          reason: c.reason,
          evidence: {
            ...(c.evidence && typeof c.evidence === 'object' ? c.evidence : (c.evidence !== undefined ? { value: c.evidence } : {})),
            ...(c.evidenceFingerprint ? { fingerprint: c.evidenceFingerprint } : {}),
            ...(c.discoveryKey ? { discoveryKey: c.discoveryKey } : {})
          },
          evidenceRefs: c.evidenceRefs,
          acceptanceCriteria: c.acceptanceCriteria,
          constraints: c.constraints,
          assumptions: c.assumptions,
          scope: c.scope,
          provenance: {
            ...(c.provenance && typeof c.provenance === 'object' ? c.provenance : {}),
            ...(c.discoveryKey ? { discoveryKey: c.discoveryKey } : {}),
            ...(c.laneId ? { laneId: c.laneId } : {}),
            ...(c.repository ? { repository: c.repository } : {}),
            ...(c.worktree ? { worktree: c.worktree } : {})
          }
        })
      }
      discoveries.push(c.taskId)
      continue
    }
    if (c.kind === 'case') {
      if (existingCaseIds.has(String(c.taskId).toLowerCase())) {
        skipped.push(c.taskId)
        continue
      }
      if (apply && caseDir) {
        writeCase(caseDir, {
          id: c.taskId,
          title: c.summary,
          kind: 'case',
          state: 'open_case',
          priority: c.priority,
          costTier: c.costTier,
          options: c.options || [],
          selectedOption: null,
          intent: c.intent,
          objective: c.objective,
          goal: c.goal,
          reason: c.reason,
          evidence: c.evidence,
          evidenceRefs: c.evidenceRefs,
          acceptanceCriteria: c.acceptanceCriteria,
          constraints: c.constraints,
          assumptions: c.assumptions,
          scope: c.scope,
          provenance: c.provenance
        })
      }
      cases.push(c.taskId)
      continue
    }
    if (existingIds.has(String(c.taskId).toLowerCase())) {
      skipped.push(c.taskId)
      continue
    }
    if (apply) {
      createTask(queueDir, {
        taskId: c.taskId,
        priority: c.priority,
        blocker: c.blocker,
        unblocksCount: c.unblocksCount || 0,
        costTier: c.costTier,
        source: c.source,
        summary: c.summary,
        options: c.options,
        jobs: c.jobs,
        objective: c.objective,
        goal: c.goal,
        reason: c.reason,
        intent: c.intent,
        evidence: {
          ...(c.evidence && typeof c.evidence === 'object' ? c.evidence : (c.evidence !== undefined ? { value: c.evidence } : {})),
          ...(c.evidenceFingerprint ? { fingerprint: c.evidenceFingerprint } : {}),
          ...(c.discoveryKey ? { discoveryKey: c.discoveryKey } : {})
        },
        evidenceRefs: c.evidenceRefs,
        acceptanceCriteria: c.acceptanceCriteria,
        constraints: c.constraints,
        assumptions: c.assumptions,
        scope: c.scope,
        provenance: {
          ...(c.provenance && typeof c.provenance === 'object' ? c.provenance : {}),
          ...(c.discoveryKey ? { discoveryKey: c.discoveryKey } : {}),
          ...(c.laneId ? { laneId: c.laneId } : {}),
          ...(c.repository ? { repository: c.repository } : {}),
          ...(c.worktree ? { worktree: c.worktree } : {})
        }
      })
    }
    created.push(c.taskId)
  }

  const result = {
    apply,
    createdCount: created.length,
    created,
    caseCount: cases.length,
    cases,
    discoveryCount: discoveries.length,
    discoveries,
    skippedCount: skipped.length,
    skipped,
    expiredCount: reconciled.expiredCount,
    expired: reconciled.expired,
    supersededCount: (supersession.parked || []).length,
    superseded: supersession.parked || [],
    replacementSeeded: supersession.seeded || [],
    supersessionSkipped: supersession.skipped || [],
    stats: existsSync(queueDir) ? queueStats(queueDir) : null
  }
  if (apply && auditDir) {
    appendLifecycleTransition(auditDir, {
      event: 'discovery_cycle_completed',
      source: 'swarm-discover',
      candidateCount: (candidates || []).length,
      taskCount: created.length,
      caseCount: cases.length,
      discoveryCount: discoveries.length,
      skippedCount: skipped.length,
      expiredCount: reconciled.expiredCount
    })
  }
  return result
}

const argv = process.argv.slice(2)
/**
 * #303: inline discovery-registration. Called by executing entrypoints (relay,
 * case-solve) at the end of a run so ANY candidate discovered while carrying out
 * a task is registered immediately — regardless of current scope. Scope gating
 * applies to *execution* (the serialized lease), never to *registration*.
 * Never throws: registration failure must not fail the carrying task.
 */
export function registerDiscoveredImmediately({ repoDir = process.cwd(), queueDir, caseDir = null, discoveryDir = null, auditDir = null, env = process.env, seedTasks = [], splitBrain = true, externalRoots = [] } = {}) {
  if (!queueDir) return { ok: false, reason: 'queue_dir_required', registered: 0, cases: 0, skipped: [] }
  try {
    const seedItems = Array.isArray(seedTasks) ? seedTasks : parseSeedPayload(seedTasks)
    const candidates = discoverCandidates({ repoDir, seedTasks: seedItems, splitBrain, externalRoots })
    const sync = syncDiscoveredToQueue(queueDir, candidates, {
      apply: true,
      caseDir,
      discoveryDir: discoveryDir || defaultDiscoveryDir(env),
      auditDir
    })
    return {
      ok: true,
      inline: true,
      candidateCount: candidates.length,
      registered: sync?.created?.length ?? 0,
      cases: sync?.cases?.length ?? 0,
      discoveries: sync?.discoveries?.length ?? 0,
      skipped: sync?.skipped ?? [],
      created: sync?.created ?? []
    }
  } catch (err) {
    return { ok: false, reason: `registration_error:${err?.message || 'unknown'}`, registered: 0, cases: 0, skipped: [] }
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)

if (isMain) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`Usage: node scripts/swarm-discover.mjs [options]
      --mode <discover|rediscover>  Discovery mode (default: discover)
      --repo <dir>                  Repository root (default: cwd)
      --queue-dir <dir>             Task queue directory
      --case-dir <dir>              Case registry directory for multi-option cases
      --seed-json <file>            Optional JSON file of seed tasks/cases
      --seed-only                   Admit only --seed-json tasks without generic discovery or stale reconciliation
      --pre-scan                    WFL-309: read-only redundancy scan (codebase + prompt history) for --terms; registers nothing
      --terms <a,b,c>               Comma-separated canonical terms for --pre-scan
      --external-root <dir>         Opt-in read-only external root (repeatable)
      --no-split-brain              Disable periodic split-brain discovery checks
      --index-workspace             Build the progressive workspace index (index only)
      --dry-run                     Preview only (default)
      --apply                       Persist tasks, cases and the workspace index
      --json                        Output JSON
  -h, --help                        Show this help
`)
    process.exit(0)
  }
  const opts = {
    mode: 'discover',
    repoDir: process.cwd(),
    queueDir: null,
    caseDir: null,
    seedJson: null,
    seedOnly: false,
    splitBrain: true,
    externalRoots: [],
    indexWorkspace: false,
    apply: false,
    json: false,
    preScan: false,
    terms: null
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--apply') opts.apply = true
    else if (a === '--dry-run') opts.apply = false
    else if (a === '--no-split-brain') opts.splitBrain = false
    else if (a === '--index-workspace') opts.indexWorkspace = true
    else if (a === '--mode') opts.mode = argv[++i]
    else if (a === '--repo') opts.repoDir = argv[++i]
    else if (a === '--queue-dir') opts.queueDir = argv[++i]
    else if (a === '--case-dir') opts.caseDir = argv[++i]
    else if (a === '--seed-json') opts.seedJson = argv[++i]
    else if (a === '--seed-only') opts.seedOnly = true
    else if (a === '--pre-scan') opts.preScan = true
    else if (a === '--terms') opts.terms = argv[++i]
    else if (a === '--external-root') {
      opts.externalRoots.push({ path: argv[++i], readOnly: true })
    }
  }

  // WFL-309 (#308): read-only pre-implementation redundancy scan. Establishes
  // whether the concept already exists canonically (codebase) or was already
  // phrased/ratified by the operator (prompt history) BEFORE anything registers.
  if (opts.preScan) {
    const { preImplementationScan } = await import('../apps/api/src/toolchain/dispatch/redundancy-scan.js')
    try {
      const scan = preImplementationScan({ terms: opts.terms, repoDir: opts.repoDir })
      process.stdout.write(`${JSON.stringify(scan, null, 2)}\n`)
      process.exit(0)
    } catch (err) {
      process.stderr.write(`swarm discover --pre-scan: ${err?.message || 'scan_failed'}\n`)
      process.exit(2)
    }
  }

  // #301: only --apply mutates the queue/case registries, so only --apply takes
  // the shared orchestrator lease — continuous discovery cycles (cron) can never
  // split-work with relay/run/overnight/queue-run/case-solve. Dry-runs stay lease-free.
  let discoverLease = null
  const discoverLeaseRunId = `swarm-discover-${process.pid}-${Date.now()}`
  let leaseInherited = false
  const inheritedRunId = process.env.SWARM_ORCHESTRATOR_LEASE_PARENT
  if (opts.apply && inheritedRunId) {
    const { orchestratorLockPath, readOrchestratorLock } = await import('./swarm-orchestrator-lock.mjs')
    const inheritedPath = orchestratorLockPath(statePaths().root, { resource: 'orchestrator' })
    const inheritedLock = readOrchestratorLock(inheritedPath)
    // The environment value alone is not authority: require the exact live
    // lease and its PID to match this process's direct parent.
    leaseInherited = Boolean(
      inheritedLock
      && inheritedLock.runId === inheritedRunId
      && Number(inheritedLock.pid) === process.ppid
    )
  }
  if (opts.apply && !leaseInherited) {
    const { acquireOrchestratorLock, releaseOrchestratorLock } = await import('./swarm-orchestrator-lock.mjs')
    const orchRes = acquireOrchestratorLock({
      stateDir: statePaths().root,
      runId: discoverLeaseRunId,
      resource: 'orchestrator',
      holder: 'swarm-discover',
      auditDir: statePaths().root
    })
    if (!orchRes.ok) {
      process.stderr.write(`swarm discover: ${orchRes.reason}: orchestrator held by ${orchRes.holder} runId=${orchRes.runId}\n`)
      process.exit(3)
    }
    discoverLease = orchRes
    process.on('exit', () => {
      try {
        releaseOrchestratorLock({ stateDir: statePaths().root, runId: discoverLeaseRunId, generation: discoverLease.lock.generation, resource: 'orchestrator' })
      } catch { /* already released */ }
    })
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130))
  }

  let seedTasks = []
  if (opts.seedJson && existsSync(opts.seedJson)) {
    const parsed = JSON.parse(readFileSync(opts.seedJson, 'utf8'))
    seedTasks = parseSeedPayload(parsed)
  }

  if (opts.seedOnly && (!opts.seedJson || !existsSync(opts.seedJson))) {
    process.stderr.write('swarm discover --seed-only requires an existing --seed-json <file>\n')
    process.exit(2)
  }

  const candidates = discoverCandidates({
    repoDir: opts.repoDir,
    seedTasks,
    seedOnly: opts.seedOnly,
    splitBrain: opts.seedOnly ? false : opts.splitBrain,
    externalRoots: opts.seedOnly ? [] : opts.externalRoots
  })
  const splitBrainChecks = !opts.seedOnly && opts.splitBrain ? discoverSplitBrainChecks() : null
  const externalScan = !opts.seedOnly && opts.externalRoots.length ? discoverExternalRoots({ externalRoots: opts.externalRoots }) : null
  const wsIndex = !opts.seedOnly
    ? scanWorkspaceIndex({
      roots: [opts.repoDir, ...opts.externalRoots.map((e) => ({ ...e, readOnly: true }))],
      apply: opts.apply
    })
    : null
  const sync = opts.queueDir
    ? syncDiscoveredToQueue(opts.queueDir, candidates, {
      apply: opts.apply,
      caseDir: opts.caseDir,
      discoveryDir: defaultDiscoveryDir(),
      auditDir: statePaths().root,
      reconcile: !opts.seedOnly
    })
    : null
  const payload = {
    ok: true,
    mode: opts.mode,
    repo: resolve(opts.repoDir),
    candidateCount: candidates.length,
    candidates,
    splitBrainChecks,
    externalScan,
    workspaceIndex: wsIndex ? { changed: wsIndex.changed, fileCount: wsIndex.fileCount, path: wsIndex.path } : null,
    sync
  }
  process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${opts.mode}: ${candidates.length} candidate(s)\n`)
}

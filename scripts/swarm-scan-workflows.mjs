#!/usr/bin/env node
/**
 * Zero-LLM ($0 token) scripted workspace scanner for reusable/portable workflows.
 * Walks SWARM_WORKSPACE_ROOT (default ~/Code), inventories workflow/script/CI
 * candidates, scores portability & cross-repo duplication, and isolates only
 * the top critical items that warrant AI review.
 */
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__',
  'coverage', '.cache', '.next', '.nuxt', 'target', 'vendor', 'backups', '.backups',
  '_relocation-backups', '_control', '_archived-top-level-repos'
])

const SCRIPT_EXTS = new Set(['.sh', '.mjs', '.js', '.py', '.yml', '.yaml'])

function isWorkflowCandidate(relPath) {
  const lower = relPath.toLowerCase()
  const base = basename(lower)
  const ext = extname(lower)
  if (lower.includes('.github/workflows/') && (ext === '.yml' || ext === '.yaml')) return 'ci-workflow'
  if (base === 'makefile' || base === 'justfile') return 'task-runner'
  if (base.includes('workflow') && (ext === '.json' || ext === '.yml' || ext === '.yaml' || ext === '.mjs' || ext === '.sh')) {
    return 'workflow-def'
  }
  if ((lower.startsWith('scripts/') || lower.includes('/scripts/') || lower.startsWith('entry/') || lower.startsWith('bin/')) && SCRIPT_EXTS.has(ext)) {
    return 'script'
  }
  return null
}

function analyzeFile(fullPath, relPath, repo, kind) {
  let content = ''
  let size = 0
  try {
    const st = statSync(fullPath)
    size = st.size
    if (size > 200_000) return { repo, relPath, kind, size, skippedLarge: true, portabilityScore: 50, hardcodedPaths: 0, usesEnv: false }
    content = readFileSync(fullPath, 'utf8')
  } catch {
    return null
  }

  const hardcodedMatches = content.match(/\/home\/[a-zA-Z0-9._-]+\//g) || []
  const usesEnv = /process\.env|os\.environ|\$\{?[A-Z][A-Z0-9_]{2,}\}?|import\.meta\.url/.test(content)
  const hasShebang = content.startsWith('#!')
  const hasJsonFlag = /--json/.test(content)
  const lines = content.split(/\r?\n/).length

  let score = 60
  if (usesEnv) score += 15
  if (hasShebang) score += 10
  if (hasJsonFlag) score += 10
  if (hardcodedMatches.length === 0) score += 5
  else score -= Math.min(40, hardcodedMatches.length * 10)

  return {
    repo,
    relPath,
    stem: basename(relPath, extname(relPath)).toLowerCase(),
    kind,
    lines,
    size,
    usesEnv,
    hasShebang,
    hasJsonFlag,
    hardcodedPaths: hardcodedMatches.length,
    portabilityScore: Math.max(0, Math.min(100, score))
  }
}

function walkDir(rootDir, repo, currentDir, results, maxDepth = 5, depth = 0) {
  if (depth > maxDepth) return
  let entries
  try {
    entries = readdirSync(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') && ent.name !== '.github') continue
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue
      walkDir(rootDir, repo, join(currentDir, ent.name), results, maxDepth, depth + 1)
    } else if (ent.isFile()) {
      const fullPath = join(currentDir, ent.name)
      const relPath = relative(rootDir, fullPath).replace(/\\/g, '/')
      const kind = isWorkflowCandidate(relPath)
      if (!kind) continue
      const item = analyzeFile(fullPath, relPath, repo, kind)
      if (item) results.push(item)
    }
  }
}

export function scanWorkspaceWorkflows({ rootDir = process.env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code'), maxCritical = 10 } = {}) {
  const absRoot = resolve(rootDir)
  let topEntries = []
  try {
    topEntries = readdirSync(absRoot, { withFileTypes: true })
  } catch (e) {
    return { ok: false, rootDir: absRoot, error: e.message, repos: [], items: [], duplicates: [], criticalForAi: [] }
  }

  const repos = []
  const items = []
  for (const ent of topEntries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue
    repos.push(ent.name)
    walkDir(join(absRoot, ent.name), ent.name, join(absRoot, ent.name), items)
  }

  // Group by stem across distinct repos to spot reusable/duplicate workflows
  const byStem = new Map()
  for (const it of items) {
    if (!it.stem || it.stem === 'index' || it.stem === 'main' || it.stem === 'test') continue
    const list = byStem.get(it.stem) || []
    list.push(it)
    byStem.set(it.stem, list)
  }
  const duplicates = []
  for (const [stem, list] of byStem.entries()) {
    const distinctRepos = new Set(list.map((x) => x.repo))
    if (distinctRepos.size >= 2) {
      duplicates.push({ stem, repos: [...distinctRepos].sort(), count: list.length, paths: list.map((x) => `${x.repo}/${x.relPath}`) })
    }
  }
  duplicates.sort((a, b) => b.count - a.count)

  // Flag only high-leverage critical candidates for AI review (saves ~95% tokens)
  const criticalForAi = items
    .map((it) => {
      const reasons = []
      if (it.hardcodedPaths > 0) reasons.push(`hardcoded_paths(${it.hardcodedPaths})`)
      if (it.kind === 'workflow-def' || it.kind === 'ci-workflow') reasons.push(it.kind)
      if (duplicates.some((d) => d.stem === it.stem)) reasons.push('cross_repo_duplicate')
      if (it.lines >= 150) reasons.push(`large(${it.lines}L)`)
      const priority =
        (it.hardcodedPaths > 0 ? 30 : 0) +
        (duplicates.some((d) => d.stem === it.stem) ? 25 : 0) +
        (it.kind === 'workflow-def' ? 20 : it.kind === 'ci-workflow' ? 15 : 0) +
        (it.lines >= 150 ? 10 : 0)
      return { ...it, priority, reasons }
    })
    .filter((it) => it.priority >= 25)
    .sort((a, b) => b.priority - a.priority || a.portabilityScore - b.portabilityScore)
    .slice(0, maxCritical)

  const portableCount = items.filter((i) => i.portabilityScore >= 80).length
  const hardcodedCount = items.filter((i) => i.hardcodedPaths > 0).length

  return {
    ok: true,
    schema: 'swarm.workflow-scan/v1',
    rootDir: absRoot,
    scannedAt: new Date().toISOString(),
    summary: {
      reposScanned: repos.length,
      totalCandidates: items.length,
      portableReady: portableCount,
      withHardcodedPaths: hardcodedCount,
      crossRepoDuplicateGroups: duplicates.length,
      flaggedForAiReview: criticalForAi.length,
      llmTokensUsed: 0
    },
    duplicates: duplicates.slice(0, 15),
    criticalForAi,
    topPortable: items
      .filter((i) => i.portabilityScore >= 85 && i.hardcodedPaths === 0)
      .sort((a, b) => b.portabilityScore - a.portabilityScore || b.lines - a.lines)
      .slice(0, 15)
  }
}

function main() {
  const argv = process.argv.slice(2)
  const flag = (n, fb = null) => {
    const i = argv.indexOf(n)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fb
  }
  const asJson = argv.includes('--json')
  const rootDir = flag('--root', process.env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code'))
  const outPath = flag('--out')
  const maxCritical = Number(flag('--max-critical', '10')) || 10

  const report = scanWorkspaceWorkflows({ rootDir, maxCritical })
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2) + '\n')
  }

  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    return
  }

  const s = report.summary
  process.stdout.write(
    `=== SWARM WORKFLOW SCAN ($0 tokens) ===  ${report.rootDir}\n` +
      `Repos: ${s.reposScanned} | Candidates: ${s.totalCandidates} | Portable(>=80): ${s.portableReady} | Hardcoded: ${s.withHardcodedPaths} | Dup Groups: ${s.crossRepoDuplicateGroups}\n` +
      `Flagged for AI Review: ${s.flaggedForAiReview} (filtered from ${s.totalCandidates})\n\n`
  )
  if (report.criticalForAi.length) {
    process.stdout.write('Top Critical Candidates for AI Review:\n')
    for (const c of report.criticalForAi) {
      process.stdout.write(`  - [score=${c.portabilityScore}] ${c.repo}/${c.relPath} (${c.reasons.join(', ')})\n`)
    }
  }
  if (report.duplicates.length) {
    process.stdout.write('\nCross-Repo Duplicate Stems (Consolidation Candidates):\n')
    for (const d of report.duplicates.slice(0, 8)) {
      process.stdout.write(`  - ${d.stem} (${d.count}x across ${d.repos.join(', ')})\n`)
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

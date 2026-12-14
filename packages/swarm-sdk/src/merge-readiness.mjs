import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const GIT_TIMEOUT_MS = 3000
const CACHE_TTL_MS = 15000
const PRIMARY_BRANCHES = new Set(['main', 'master'])
const snapshotCache = new Map()

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function discoverGitRepos(workspaceRoot) {
  const repos = []
  if (!workspaceRoot || !existsSync(workspaceRoot)) return repos
  let entries = []
  try {
    entries = readdirSync(workspaceRoot, { withFileTypes: true })
  } catch {
    return repos
  }
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
    const full = join(workspaceRoot, dirent.name)
    if (existsSync(join(full, '.git'))) {
      repos.push({ name: dirent.name, path: full })
    }
  }
  repos.sort((a, b) => a.name.localeCompare(b.name))
  return repos
}

function gitCmd(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

function getAheadBehind(repoPath, branch) {
  const base = gitCmd(repoPath, ['rev-parse', '--verify', 'origin/main'])
    ? 'origin/main'
    : gitCmd(repoPath, ['rev-parse', '--verify', 'origin/master'])
      ? 'origin/master'
      : null
  if (!base) return { ahead: 0, behind: 0, base: null }
  const out = gitCmd(repoPath, ['rev-list', '--left-right', '--count', `${base}...${branch}`])
  const parts = out.split(/\s+/).map((n) => Number.parseInt(n, 10))
  return {
    behind: Number.isFinite(parts[0]) ? parts[0] : 0,
    ahead: Number.isFinite(parts[1]) ? parts[1] : 0,
    base
  }
}

function readReadyToPublishTasks(stateRoot) {
  const dirs = [
    join(stateRoot, 'active', 'queue', 'active'),
    join(stateRoot, 'queue', 'active')
  ]
  const tasks = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    let files = []
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    } catch {
      continue
    }
    for (const file of files) {
      const data = safeReadJson(join(dir, file))
      if (data && data.state === 'ready_to_publish') {
        tasks.push(data)
      }
    }
    if (tasks.length) break
  }
  return tasks
}

export function getMergeReadinessLedgerPath(stateRoot) {
  const root = stateRoot || process.env.SWARM_STATE_DIR || join(homedir(), '.local', 'state', 'curl-ai-bridge')
  const activeDir = join(root, 'active', 'overnight')
  return join(existsSync(activeDir) ? activeDir : join(root, 'overnight'), 'merge-readiness.json')
}

export function recordMergeReadinessCheck(stateRoot, entry) {
  const ledgerPath = getMergeReadinessLedgerPath(stateRoot)
  mkdirSync(resolve(ledgerPath, '..'), { recursive: true })
  const existing = safeReadJson(ledgerPath)
  const records = existing && typeof existing.records === 'object' ? { ...existing.records } : {}
  const key = `${entry.repo}:${entry.branch}:${entry.head}`
  records[key] = {
    ...entry,
    checkedAt: entry.checkedAt || new Date().toISOString()
  }
  const payload = { schema: 'merge-readiness/v1', updatedAt: new Date().toISOString(), records }
  const tmp = `${ledgerPath}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  renameSync(tmp, ledgerPath)
  snapshotCache.clear()
  return records[key]
}

export function classifyBranchReadiness({ dirty, selfCheck, reviewVerdict, ahead }) {
  if (dirty) return 'dirty'
  if (selfCheck === 'failed' || reviewVerdict === 'blocked') return 'blocked'
  if (selfCheck === 'passed' && reviewVerdict === 'approved') return 'merge_ready'
  if (ahead > 0) return 'needs_review'
  return 'up_to_date'
}

export function collectMergeReadiness({ workspaceRoot, stateRoot, bypassCache = false } = {}) {
  const root = resolve(workspaceRoot || process.env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code'))
  const sRoot = resolve(stateRoot || process.env.SWARM_STATE_DIR || join(homedir(), '.local', 'state', 'curl-ai-bridge'))
  const cacheKey = `${root}|${sRoot}`
  const now = Date.now()
  if (!bypassCache) {
    const cached = snapshotCache.get(cacheKey)
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.data
  }

  const repos = discoverGitRepos(root)
  const readyTasks = readReadyToPublishTasks(sRoot)
  const ledger = safeReadJson(getMergeReadinessLedgerPath(sRoot))
  const savedRecords = ledger && typeof ledger.records === 'object' ? ledger.records : {}

  const branches = []
  for (const repo of repos) {
    const currentBranch = gitCmd(repo.path, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const head = gitCmd(repo.path, ['rev-parse', '--short=12', 'HEAD'])
    const porcelain = gitCmd(repo.path, ['status', '--porcelain'])
    const changedCount = porcelain ? porcelain.split(/\r?\n/).filter((l) => l.trim()).length : 0
    const dirty = changedCount > 0

    if (currentBranch && currentBranch !== 'HEAD' && !PRIMARY_BRANCHES.has(currentBranch)) {
      const { ahead, behind, base } = getAheadBehind(repo.path, currentBranch)
      const matchedTask = readyTasks.find((t) =>
        String(t?.provenance?.repository || '').endsWith(repo.name) ||
        String(t?.evidence?.repository || '').endsWith(repo.name)
      )
      const saved = savedRecords[`${repo.name}:${currentBranch}:${head}`] || null
      const selfCheck = saved?.selfCheck || 'unverified'
      const reviewVerdict = saved?.reviewVerdict || 'unreviewed'
      const readiness = classifyBranchReadiness({ dirty, selfCheck, reviewVerdict, ahead })
      branches.push({
        repo: repo.name,
        repoPath: repo.path,
        branch: currentBranch,
        base,
        head,
        ahead,
        behind,
        dirty,
        changedCount,
        taskId: matchedTask?.taskId || null,
        taskState: matchedTask?.state || null,
        selfCheck,
        reviewVerdict,
        checkedAt: saved?.checkedAt || null,
        readiness
      })
    }
  }

  const counts = {
    total: branches.length,
    mergeReady: branches.filter((b) => b.readiness === 'merge_ready').length,
    needsReview: branches.filter((b) => b.readiness === 'needs_review').length,
    dirty: branches.filter((b) => b.readiness === 'dirty').length,
    blocked: branches.filter((b) => b.readiness === 'blocked').length,
    readyToPublishTasks: readyTasks.length
  }

  const data = {
    generatedAt: new Date().toISOString(),
    workspaceRoot: root,
    counts,
    branches,
    readyToPublishTasks: readyTasks.map((t) => ({
      taskId: t.taskId,
      priority: t.priority || 'P2',
      state: t.state,
      summary: t.summary || t.title || ''
    }))
  }

  snapshotCache.set(cacheKey, { at: now, data })
  return data
}

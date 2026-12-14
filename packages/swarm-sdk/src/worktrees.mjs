import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const GIT_TIMEOUT_MS = 3000
const CACHE_TTL_MS = 15000
const snapshotCache = new Map()

function safeReadJson(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function parseWorktreePorcelain(stdout, repoName) {
  const entries = []
  let current = null
  const lines = String(stdout || '').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      const wtPath = line.slice('worktree '.length).trim()
      current = {
        repo: repoName,
        path: wtPath,
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        dirty: false,
        changedCount: 0,
        session: null
      }
    } else if (current) {
      if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim().slice(0, 12)
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        current.branch = ref.replace(/^refs\/heads\//, '')
      } else if (line === 'detached') {
        current.detached = true
      } else if (line === 'bare') {
        current.bare = true
      } else if (line === 'locked' || line.startsWith('locked ')) {
        current.locked = true
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        current.prunable = true
      }
    }
  }
  if (current) entries.push(current)
  return entries
}

function getWorktreeDirtyStatus(wtPath) {
  try {
    if (!existsSync(wtPath)) return { dirty: false, changedCount: 0 }
    const out = execFileSync('git', ['-C', wtPath, 'status', '--porcelain'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const lines = out.split(/\r?\n/).filter((l) => l.trim().length > 0)
    return { dirty: lines.length > 0, changedCount: lines.length }
  } catch {
    return { dirty: false, changedCount: 0 }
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
    if (!dirent.isDirectory()) continue
    if (dirent.name.startsWith('.')) continue
    const full = join(workspaceRoot, dirent.name)
    if (existsSync(join(full, '.git'))) {
      repos.push({ name: dirent.name, path: full })
    }
  }
  repos.sort((a, b) => a.name.localeCompare(b.name))
  return repos
}

function collectSessionsFromDir(dirPath, source, sessions, maxFiles = 50) {
  if (!dirPath || !existsSync(dirPath)) return
  let names = []
  try {
    names = readdirSync(dirPath).filter((n) => n.endsWith('.json') || n.endsWith('.lock'))
  } catch {
    return
  }
  for (const name of names.slice(0, maxFiles)) {
    const full = join(dirPath, name)
    let mtime = null
    try {
      mtime = statSync(full).mtime.toISOString()
    } catch {
      // ignore
    }
    if (name.endsWith('.json')) {
      const data = safeReadJson(full)
      if (!data || typeof data !== 'object') continue
      const id = String(data.sessionId || data.session_id || data.id || data.taskId || data.task_id || basename(name, '.json'))
      sessions.push({
        id,
        source,
        status: String(data.status || data.state || 'active'),
        owner: data.owner || data.agent || data.pool || data.worker || null,
        taskId: data.taskId || data.task_id || null,
        worktree: data.worktree || data.worktreePath || data.cwd || null,
        branch: data.branch || null,
        updatedAt: data.updatedAt || data.updated_at || data.ts || mtime
      })
    } else if (name.endsWith('.lock')) {
      let raw = ''
      try {
        raw = readFileSync(full, 'utf8').trim()
      } catch {
        // ignore
      }
      sessions.push({
        id: basename(name, '.lock'),
        source: `${source}:lock`,
        status: 'locked',
        owner: raw || null,
        taskId: null,
        worktree: null,
        branch: null,
        updatedAt: mtime
      })
    }
  }
}

export function collectSessions(stateDir) {
  const sessions = []
  if (!stateDir || !existsSync(stateDir)) return sessions

  // 1. ring-state.json (top-level or active/)
  for (const rel of ['ring-state.json', join('active', 'ring-state.json')]) {
    const ring = safeReadJson(join(stateDir, rel))
    if (ring && typeof ring === 'object') {
      const list = Array.isArray(ring.sessions)
        ? ring.sessions
        : (ring.active && typeof ring.active === 'object' ? Object.values(ring.active) : [])
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        sessions.push({
          id: String(item.id || item.sessionId || item.session_id || 'ring-session'),
          source: 'ring-state',
          status: String(item.status || item.state || 'active'),
          owner: item.owner || item.agent || item.pool || null,
          taskId: item.taskId || item.task_id || null,
          worktree: item.worktree || item.cwd || null,
          branch: item.branch || null,
          updatedAt: item.updatedAt || item.updated_at || null
        })
      }
    }
  }

  // 2. swarm-sessions / sessions / slots / runs / overnight locks
  const dirs = [
    ['sessions', join(stateDir, 'sessions')],
    ['swarm-sessions', join(stateDir, 'swarm-sessions')],
    ['active-sessions', join(stateDir, 'active', 'sessions')],
    ['slots', join(stateDir, 'slots')],
    ['runs', join(stateDir, 'runs')],
    ['overnight', join(stateDir, 'overnight')]
  ]
  for (const [source, dirPath] of dirs) {
    collectSessionsFromDir(dirPath, source, sessions)
  }

  // Deduplicate by source + id
  const seen = new Set()
  return sessions.filter((s) => {
    const key = `${s.source}:${s.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function collectWorktreesAndSessions({ env = process.env, workspaceRoot, stateDir, bypassCache = false } = {}) {
  const root = workspaceRoot || env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code')
  const sDir = stateDir || env.SWARM_STATE_DIR || join(homedir(), '.local', 'state', 'curl-ai-bridge')
  const cacheKey = `${root}::${sDir}`
  if (!bypassCache) {
    const cached = snapshotCache.get(cacheKey)
    if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
      return cached.value
    }
  }
  const repos = discoverGitRepos(root)
  const sessions = collectSessions(sDir)

  const sessionByWorktree = new Map()
  for (const s of sessions) {
    if (s.worktree) {
      sessionByWorktree.set(resolve(s.worktree), s)
    }
  }

  const worktrees = []
  for (const repo of repos) {
    let stdout = ''
    try {
      stdout = execFileSync('git', ['-C', repo.path, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    } catch {
      continue
    }
    const parsed = parseWorktreePorcelain(stdout, repo.name)
    const repoResolved = resolve(repo.path)
    for (const wt of parsed) {
      const wtResolved = resolve(wt.path)
      const matched = sessionByWorktree.get(wtResolved)
      if (matched) {
        wt.session = {
          id: matched.id,
          source: matched.source,
          status: matched.status,
          owner: matched.owner,
          taskId: matched.taskId
        }
      }
      if (!wt.bare && !wt.prunable && (wtResolved === repoResolved || Boolean(matched))) {
        const st = getWorktreeDirtyStatus(wt.path)
        wt.dirty = st.dirty
        wt.changedCount = st.changedCount
      }
      worktrees.push(wt)
    }
  }

  const dirtyWorktrees = worktrees.filter((w) => w.dirty).length
  const activeLocks = sessions.filter((s) => s.status === 'locked' || s.source.endsWith(':lock')).length

  const value = {
    workspaceRoot: root,
    stateDir: sDir,
    generatedAt: new Date().toISOString(),
    counts: {
      repos: repos.length,
      worktrees: worktrees.length,
      dirtyWorktrees,
      sessions: sessions.length,
      activeLocks
    },
    worktrees,
    sessions
  }
  snapshotCache.set(cacheKey, { ts: Date.now(), value })
  return value
}

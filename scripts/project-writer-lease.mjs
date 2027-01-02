#!/usr/bin/env node
import { safeGitArgs } from '../apps/api/src/gitSafe.js'
import { resolveDefaultProject } from './env.mjs'
// Local-only CLI for project-wide fenced writer leases. No provider or network calls.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'
import {
  STATIC_PROTECTED_PATHS,
  TASK142_RESERVED_PATHS,
  TASK146_PET_INTEGRATION_PATHS
} from '../apps/api/src/projectWriterLease.js'

const MPW_UNQUALIFIED_PREFIXES = Object.freeze(['apps/', 'scripts/', 'docs/', 'schemas/', 'prompts/'])

function assertSafeRelativePath(relPath, rawPath) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.startsWith('/') ||
    relPath.includes('\\') ||
    relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new Error(`task_allowlist_path_invalid:${rawPath}`)
  }
  return relPath
}

function assertNotProtectedPath(relPath, taskId) {
  if (STATIC_PROTECTED_PATHS.includes(relPath)) {
    throw new Error(`task_allowlist_protected_path_rejected:${relPath}`)
  }
  if (TASK142_RESERVED_PATHS.includes(relPath)) {
    const petException = taskId === 146 && TASK146_PET_INTEGRATION_PATHS.includes(relPath)
    if (taskId !== 142 && !petException) {
      throw new Error(`task_allowlist_protected_path_rejected:${relPath}`)
    }
  }
}

export function resolveAllowlistEntry(rawPath, repositories, { taskId = null } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`task_allowlist_path_invalid:${rawPath}`)
  }
  const trimmed = rawPath.trim()
  if (trimmed.includes('\\')) {
    throw new Error(`task_allowlist_path_invalid:${trimmed}`)
  }

  // 1. Explicit "<repoName>:<relPath>" or "<repoName>/<relPath>" prefix
  for (const repo of repositories) {
    const colonPrefix = `${repo.name}:`
    if (trimmed.startsWith(colonPrefix)) {
      const rel = assertSafeRelativePath(trimmed.slice(colonPrefix.length), trimmed)
      assertNotProtectedPath(rel, taskId)
      return { repositoryId: repo.repositoryId, path: rel }
    }
    const slashPrefix = `${repo.name}/`
    if (trimmed.startsWith(slashPrefix)) {
      const rel = assertSafeRelativePath(trimmed.slice(slashPrefix.length), trimmed)
      assertNotProtectedPath(rel, taskId)
      return { repositoryId: repo.repositoryId, path: rel }
    }
  }

  // 2. Reject unknown "<prefix>:" repository qualifiers fail-closed
  if (/^[a-zA-Z0-9._-]+:/.test(trimmed)) {
    throw new Error(`task_allowlist_repository_unknown:${trimmed}`)
  }

  // 3. Absolute path matched against registered repository roots
  if (trimmed.startsWith('/')) {
    for (const repo of repositories) {
      const rootPrefix = repo.rootPath.endsWith('/') ? repo.rootPath : `${repo.rootPath}/`
      if (trimmed.startsWith(rootPrefix)) {
        const rel = assertSafeRelativePath(trimmed.slice(rootPrefix.length), trimmed)
        assertNotProtectedPath(rel, taskId)
        return { repositoryId: repo.repositoryId, path: rel }
      }
    }
    throw new Error(`task_allowlist_repository_unknown:${trimmed}`)
  }

  // 4. Unqualified relative path: backward-compatible only for unambiguous MPW roots
  const rel = assertSafeRelativePath(trimmed, trimmed)
  const mpwRepo = repositories.find((r) => r.repositoryId === 1)
  if (mpwRepo && MPW_UNQUALIFIED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    assertNotProtectedPath(rel, taskId)
    return { repositoryId: mpwRepo.repositoryId, path: rel }
  }

  throw new Error(`task_allowlist_repository_ambiguous:${trimmed}`)
}

export function parseTaskAllowlistLines(relevantFilesText, repositories, { taskId = null } = {}) {
  const raw = String(relevantFilesText || '')
  // AUTH-C-308: planning-gate scopes may be stored as a JSON object of
  // { CREATE: [paths], MODIFY: [paths], DELETE: [paths] } — normalize it to the
  // canonical line shape before parsing.
  let lines
  if (raw.trim().startsWith('{')) {
    let doc
    try { doc = JSON.parse(raw) } catch { throw new Error('task_allowlist_line_invalid:{json}') }
    lines = ['CREATE', 'MODIFY', 'DELETE'].flatMap((op) =>
      (Array.isArray(doc?.[op]) ? doc[op] : []).map((p) => `${op} ${p}`)
    )
  } else {
    lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  }
  if (lines.length === 0) {
    throw new Error('task_allowlist_empty')
  }
  return lines.map((line) => {
    const match = line.match(/^(CREATE|MODIFY|DELETE)\s+([^\s]+)(?:\s+—.*)?$/)
    if (!match) {
      throw new Error(`task_allowlist_line_invalid:${line}`)
    }
    const resolved = resolveAllowlistEntry(match[2], repositories, { taskId })
    return {
      repositoryId: resolved.repositoryId,
      path: resolved.path,
      operations: [match[1]]
    }
  })
}

async function runCli() {
  const args = process.argv.slice(2)
  const command = args.shift() || 'status'
  function opt(name, fallback = null) {
    const i = args.indexOf(`--${name}`)
    return i < 0 ? fallback : (args[i + 1] ?? fallback)
  }
  function required(name) {
    const v = opt(name)
    if (!v) throw new Error(`missing --${name}`)
    return v
  }
  const dbPath = opt('db', undefined)
  const db = dbPath ? createDatabase(dbPath) : createDatabase()
  try {
    const leases = db.writerLeases
    if (command === 'status') {
      console.log(JSON.stringify(leases.status(opt('project', resolveDefaultProject())), null, 2))
    } else if (command === 'reclaim-expired') {
      console.log(JSON.stringify(leases.reclaimExpired(opt('project', resolveDefaultProject())), null, 2))
    } else if (command === 'acquire') {
      const taskId = Number(required('task'))
      const task = db.db.prepare(
        'SELECT id, project, worktree_path, relevant_files, status, work_blocked, important_context FROM tasks WHERE id = ?'
      ).get(taskId)
      if (!task) throw new Error('task_not_found')
      // AUTH-C-308: a blocked task is normally un-acquirable, which made
      // unblock->close circular (the lease is the only path to change status).
      // Escape hatch: the operator may unblock a task ONLY with a recorded
      // authority grant (unblock:board-task) — mechanical, fail-closed when no
      // authority state exists, and auditable via --unblock-reason + auth-ref.
      let unblocked = false
      if (task.status === 'blocked' || task.work_blocked.trim()) {
        const { operatorAuthorizationGate } = await import('../apps/api/src/toolchain/dispatch/auth-authority.js')
        const gate = operatorAuthorizationGate({ action: 'unblock:board-task', env: process.env })
        if (!gate.authorized || !opt('unblock-reason')) {
          throw new Error(gate.authorized ? 'task_blocked:unblock_reason_required' : `task_blocked:${gate.reason}`)
        }
        unblocked = true
      }
      if (!unblocked && (
        !task.important_context.includes('state=complete') ||
        !task.important_context.includes('disposition=ready_for_serialized_implementation')
      )) {
        throw new Error('task_planning_gate_not_complete')
      }
      const repoRows = db.db.prepare(
        'SELECT id AS repositoryId, name, root_path AS rootPath FROM repositories WHERE id IN (1, 4) ORDER BY id'
      ).all()
      if (repoRows.length !== 2) {
        throw new Error('writer_repositories_incomplete')
      }
      const repositories = repoRows.map((r) => ({
        ...r,
        branch: execFileSync('git', safeGitArgs(r.rootPath, ['branch', '--show-current']), { encoding: 'utf8' }).trim(),
        headCommit: execFileSync('git', safeGitArgs(r.rootPath, ['rev-parse', 'HEAD']), { encoding: 'utf8' }).trim()
      }))
      const bootstrapLink = process.argv.includes('--bootstrap-link')
      if (opt('project', task.project) !== task.project) throw Error('writer_lease_project_mismatch')
      const files = (unblocked || bootstrapLink) ? [] : parseTaskAllowlistLines(task.relevant_files, repositories, { taskId })
      if (bootstrapLink) {
        if (task.worktree_path) throw Error('writer_bootstrap_link_already_linked')
      } else if (!unblocked) {
        const registration = db.db.prepare(
          'SELECT repository_id, branch, head_commit FROM git_worktrees WHERE worktree_path=?'
        ).get(task.worktree_path)
        if (!registration) throw Error('writer_worktree_not_registered')
        const repo = repositories.find(r => r.repositoryId === registration.repository_id)
        if (!repo) throw Error('writer_worktree_repository_mismatch')
        repo.worktreePath = task.worktree_path
        repo.worktreeBranch = registration.branch
        repo.worktreeHead = registration.head_commit
      }
      const lease = leases.acquire({
        projectId: opt('project', task.project),
        taskId,
        runId: required('run-id'),
        workerId: required('worker-id'),
        ownerId: opt('owner-id', opt('worker-id')),
        authorizationRef: required('auth-ref'),
        ttlMs: Number(opt('ttl-ms', '30000')),
        idempotencyKey: opt('idempotency-key'),
        repositories,
        allowlist: { files, mutations: ['tasks', 'task_events'] }
      })
      console.log(JSON.stringify(lease, null, 2))
    } else if (command === 'renew') {
      console.log(JSON.stringify(
        leases.renew(required('lease'), Number(required('generation')), required('owner'), Number(opt('ttl-ms', '30000'))),
        null,
        2
      ))
    } else if (command === 'release') {
      console.log(JSON.stringify(
        leases.release(required('lease'), Number(required('generation')), required('owner'), opt('reason', 'released')),
        null,
        2
      ))
    } else if (command === 'write') {
      const id = required('lease')
      const generation = Number(required('generation'))
      const repoId = Number(required('repository-id'))
      const path = required('path')
      const operation = required('operation')
      const content = readFileSync(required('content-file'))
      console.log(JSON.stringify(
        db.writerLeaseGuard.withFencedMutation(id, generation, { repositoryId: repoId, path, operation }, content.toString('utf8'), { taskId: Number(required('task')), projectId: required('project'), ownerId: required('owner') }),
        null,
        2
      ))
    } else if (command === 'assert') {
      const id = required('lease')
      const generation = Number(required('generation'))
      console.log(JSON.stringify(
        db.writerLeaseGuard.assertCurrentWriterLease(id, generation, [], { mutation: opt('mutation'), taskId: Number(required('task')), projectId: required('project'), ownerId: required('owner') }),
        null,
        2
      ))
    } else {
      throw new Error(`unknown_command:${command}`)
    }
  } finally {
    db.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli()
}

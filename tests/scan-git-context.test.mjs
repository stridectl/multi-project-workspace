// Objective: Cover the scan-git-context CLI's scan/list/check commands,
// repository scoping, worktree bookkeeping and exit codes.
// Requirements: Every test builds throwaway Git repositories and a throwaway
// SQLite database under the OS temp directory; the real workspace database is
// never opened and no network is used.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/scan-git-context.mjs')
const USAGE =
  'Usage: scan-git-context.mjs [scan|list|check] [--repo NAME] [--database PATH] [--quiet]\n'

const real = (target) => realpathSync(resolve(target))

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function initRepo(root) {
  mkdirSync(root, { recursive: true })
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'scan-test@example.invalid'])
  git(root, ['config', 'user.name', 'Scan Test'])
  writeFileSync(join(root, 'file.txt'), 'hello\n')
  git(root, ['add', 'file.txt'])
  git(root, ['commit', '-q', '-m', 'init'])
}

/** Create a linked worktree beside the repository; branch null means detached. */
function addWorktree(repo, name, branch) {
  const path = join(repo, '..', 'worktrees', name)
  mkdirSync(dirname(path), { recursive: true })
  if (branch === null) git(repo, ['worktree', 'add', '-q', '--detach', path])
  else git(repo, ['worktree', 'add', '-q', '-b', branch, path])
  return path
}

function withWorkspace(run) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-git-context-test-'))
  const workspace = {
    dir,
    database: join(dir, 'workspace.sqlite'),

    repo(name, remote) {
      const root = join(dir, 'repos', name)
      initRepo(root)
      if (remote) git(root, ['remote', 'add', 'origin', remote])
      this.register(root, name)
      return root
    },

    worktree(repo, name, branch = `feature/${name}`) {
      return addWorktree(repo, name, branch)
    },

    register(rootPath, name) {
      const database = createDatabase(this.database)
      try {
        database.ensureRepository(rootPath, { name })
      } finally {
        database.close()
      }
    },

    run(args) {
      // --database goes right after the command so the command stays argv[0].
      return spawnSync(
        process.execPath,
        [CLI, args[0], '--database', this.database, ...args.slice(1)],
        { encoding: 'utf8', timeout: 30_000 }
      )
    },

    listRows(repo) {
      const result = this.run(['list', '--repo', repo])
      assert.equal(result.status, 0, `list --repo ${repo} exited ${result.status}: ${result.stderr}`)
      return result.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [repository, worktreePath, branch, headCommit, remoteUrl] = line.split(' | ')
          return { repository, worktreePath: real(worktreePath), branch, headCommit, remoteUrl }
        })
    },

    databaseRows() {
      const database = createDatabase(this.database)
      try {
        return database.listGitWorktrees()
      } finally {
        database.close()
      }
    }
  }

  try {
    return run(workspace)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('scan records every worktree with its branch, HEAD and the origin URL', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1', 'https://example.invalid/group/repo1.git')
    const linked = workspace.worktree(repo, 'one', 'feature/one')
    const head = git(repo, ['rev-parse', 'HEAD']).trim()

    const scanned = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(scanned.status, 0)
    assert.equal(scanned.stdout, 'Scanned repo1: 2 Git worktrees.\n')
    assert.equal(scanned.stderr, '')

    const rows = workspace.listRows('repo1')
    assert.equal(rows.length, 2)
    const byPath = new Map(rows.map((row) => [row.worktreePath, row]))

    const main = byPath.get(real(repo))
    assert.equal(main.repository, 'repo1')
    assert.equal(main.branch, 'main')
    assert.equal(main.headCommit, head)
    assert.equal(main.remoteUrl, 'https://example.invalid/group/repo1.git')

    const feature = byPath.get(real(linked))
    assert.equal(feature.branch, 'feature/one')
    assert.equal(feature.headCommit, head)
    assert.equal(feature.remoteUrl, 'https://example.invalid/group/repo1.git')
  })
})

test('scan is idempotent and refreshes a changed branch instead of duplicating rows', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    const linked = workspace.worktree(repo, 'one', 'feature/one')

    const first = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(first.status, 0)
    assert.equal(first.stdout, 'Scanned repo1: 2 Git worktrees.\n')

    const second = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(second.status, 0)
    assert.equal(second.stdout, 'Scanned repo1: 2 Git worktrees.\n')
    assert.equal(workspace.databaseRows().length, 2)

    git(linked, ['checkout', '-q', '-b', 'feature/renamed'])
    const third = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(third.status, 0)
    assert.equal(third.stdout, 'Scanned repo1: 2 Git worktrees.\n')

    const rows = workspace.listRows('repo1')
    assert.equal(rows.length, 2)
    assert.equal(rows.find((row) => row.worktreePath === real(linked)).branch, 'feature/renamed')
  })
})

test('scan --repo scopes both the scan and the list to the named repository', () => {
  withWorkspace((workspace) => {
    const alpha = workspace.repo('alpha', 'https://example.invalid/alpha.git')
    const beta = workspace.repo('beta')
    workspace.worktree(alpha, 'one', 'feature/one')
    workspace.worktree(beta, 'two', 'feature/two')

    const scanned = workspace.run(['scan', '--repo', 'beta'])
    assert.equal(scanned.status, 0)
    assert.equal(scanned.stdout, 'Scanned beta: 2 Git worktrees.\n')

    assert.equal(workspace.run(['list', '--repo', 'alpha']).stdout, '')
    assert.equal(workspace.run(['list', '--repo', 'alpha']).stderr, 'Total: 0\n')

    const betaRows = workspace.listRows('beta')
    assert.equal(betaRows.length, 2)
    assert.ok(betaRows.every((row) => row.repository === 'beta'))
    assert.deepEqual(betaRows.map((row) => row.branch).sort(), ['feature/two', 'main'])

    const all = workspace.run(['list'])
    assert.equal(all.status, 0)
    assert.equal(all.stdout, workspace.run(['list', '--repo', 'beta']).stdout)
    assert.equal(all.stderr, 'Total: 2\n')
  })
})

test('list --quiet suppresses only the Total line', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    workspace.worktree(repo, 'two', 'feature/two')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    const full = workspace.run(['list', '--repo', 'repo1'])
    assert.equal(full.status, 0)
    const lines = full.stdout.split('\n').filter(Boolean)
    assert.equal(lines.length, 3)
    for (const line of lines) {
      const [repository, , branch] = line.split(' | ')
      assert.equal(repository, 'repo1')
      assert.notEqual(branch, '')
    }
    assert.equal(full.stderr, 'Total: 3\n')

    const quiet = workspace.run(['list', '--repo', 'repo1', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, full.stdout)
    assert.equal(quiet.stderr, '')
  })
})

test('scan skips a repository whose root no longer exists', () => {
  withWorkspace((workspace) => {
    const ghost = join(workspace.dir, 'repos', 'ghost')
    workspace.register(ghost, 'ghost')

    const scanned = workspace.run(['scan', '--repo', 'ghost'])
    assert.equal(scanned.status, 0)
    assert.equal(scanned.stdout, '')
    assert.equal(scanned.stderr, `Skipped ghost: root missing (${ghost}).\n`)

    const quiet = workspace.run(['scan', '--repo', 'ghost', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, '')
    assert.equal(quiet.stderr, '')

    const listed = workspace.run(['list', '--repo', 'ghost'])
    assert.equal(listed.status, 0)
    assert.equal(listed.stdout, '')
    // The skipped repository is still reported before the total.
    assert.equal(
      listed.stderr,
      `Skipped ghost: root missing (${ghost}).\nTotal: 0\n`
    )
  })
})

test('scan skips a non-Git root and continues with the other repositories', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    const plain = join(workspace.dir, 'repos', 'plain')
    mkdirSync(plain, { recursive: true })
    workspace.register(plain, 'plain')

    const scanned = workspace.run(['scan'])
    assert.equal(scanned.status, 0)
    // A fresh database auto-registers the workspace root as its first
    // repository, so the scan output includes that repository too.
    assert.match(scanned.stdout, /^Scanned repo1: 2 Git worktrees\.\n/m)
    assert.equal(scanned.stderr, `Skipped plain: not a Git repository (${plain}).\n`)

    const rows = workspace.listRows('repo1')
    assert.equal(rows.length, 2)

    const allListed = workspace.run(['list'])
    assert.equal(allListed.status, 0)
    const allLines = allListed.stdout.split('\n').filter(Boolean)
    assert.ok(allLines.some((line) => line.startsWith('repo1 | ')))
    assert.equal(
      allListed.stderr,
      `Skipped plain: not a Git repository (${plain}).\nTotal: ${allLines.length}\n`
    )
  })
})

test('check exits 0 and reports that every worktree is tracked', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    workspace.worktree(repo, 'two', 'feature/two')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 0)
    assert.equal(checked.stdout, 'repo1: all 3 Git worktrees are tracked.\n')
    assert.equal(checked.stderr, '')

    const quiet = workspace.run(['check', '--repo', 'repo1', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, '')
    assert.equal(quiet.stderr, '')
  })
})

test('check exits 1 and lists worktrees that appeared after the scan', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    const added = workspace.worktree(repo, 'late', 'feature/late')
    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 1)
    assert.equal(checked.stdout, `Missing tracked worktrees in repo1:\n  ${real(added)}\n`)
    assert.equal(checked.stderr, '')
  })
})

test('an unknown --repo exits 2 without scanning or writing', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    const before = workspace.run(['list']).stdout

    const result = workspace.run(['scan', '--repo', 'ghost'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'Unknown repository: ghost.\n')
    assert.equal(workspace.run(['list']).stdout, before)
    assert.equal(workspace.run(['list']).stderr, 'Total: 0\n')
  })
})

test('an unknown command or an empty --repo exits 2 with a usage error', () => {
  withWorkspace((workspace) => {
    const command = workspace.run(['frobnicate'])
    assert.equal(command.status, 2)
    assert.equal(command.stdout, '')
    assert.equal(command.stderr, USAGE)

    const emptyRepo = workspace.run(['scan', '--repo', ''])
    assert.equal(emptyRepo.status, 2)
    assert.equal(emptyRepo.stdout, '')
    assert.equal(emptyRepo.stderr, '--repo requires a repository name.\n')
  })
})

test('a detached worktree is recorded with an empty branch', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1', 'https://example.invalid/repo1.git')
    const detached = workspace.worktree(repo, 'detached', null)
    const head = git(repo, ['rev-parse', 'HEAD']).trim()

    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)
    const rows = workspace.listRows('repo1')
    assert.equal(rows.length, 2)
    const row = rows.find((entry) => entry.worktreePath === real(detached))
    assert.ok(row, 'detached worktree should be listed')
    assert.equal(row.branch, '')
    assert.equal(row.headCommit, head)
    assert.equal(row.remoteUrl, 'https://example.invalid/repo1.git')
  })
})

test('a repository without an origin records an empty remote URL', () => {
  withWorkspace((workspace) => {
    const repo = workspace.repo('repo1')
    workspace.worktree(repo, 'one', 'feature/one')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    const rows = workspace.listRows('repo1')
    assert.equal(rows.length, 2)
    assert.ok(rows.every((row) => row.remoteUrl === ''))
  })
})
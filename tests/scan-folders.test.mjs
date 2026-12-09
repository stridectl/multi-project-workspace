// Objective: Cover the scan-folders CLI's scan/list/check commands and their
// repository scoping, exit codes, and pruning rules.
// Requirements: Every test runs the real CLI against a throwaway database and
// temporary repository roots; nothing touches the real workspace database.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/scan-folders.mjs')

/**
 * Run one test against an isolated workspace: a temporary database plus
 * temporary repository roots. The CLI always receives --database so it can
 * never create or read the real workspace database.
 */
function withWorkspace(run) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-folders-test-'))
  const workspace = {
    dir,
    database: join(dir, 'workspace.sqlite'),

    // Create a repository root (and any folders inside it) and register it
    // under a name so the CLI can address it with --repo.
    root(name, folders = []) {
      const rootPath = join(dir, name)
      for (const folder of folders) {
        mkdirSync(join(rootPath, folder), { recursive: true })
      }
      return rootPath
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
      // --database goes right after the command so the command stays argv[0]
      // and a trailing --repo in args stays last in the real argv.
      return spawnSync(
        process.execPath,
        [CLI, args[0], '--database', this.database, ...args.slice(1)],
        { encoding: 'utf8', timeout: 30_000 }
      )
    },

    rows(output) {
      return output.split('\n').filter(Boolean)
    }
  }

  try {
    return run(workspace)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('scan inserts new folders and then reports them as already tracked', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('repo1', ['src', 'src/lib', 'docs']), 'repo1')

    const first = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(first.status, 0)
    assert.equal(first.stdout, 'Scanned repo1: 3 folders: 3 inserted, 0 already tracked.\n')
    assert.equal(first.stderr, '')

    const second = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(second.status, 0)
    assert.equal(second.stdout, 'Scanned repo1: 3 folders: 0 inserted, 3 already tracked.\n')
  })
})

test('scan --quiet stays silent but still records folders', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('repo1', ['src', 'docs']), 'repo1')

    const quiet = workspace.run(['scan', '--repo', 'repo1', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, '')
    assert.equal(quiet.stderr, '')

    const listed = workspace.run(['list', '--repo', 'repo1'])
    assert.deepEqual(workspace.rows(listed.stdout).sort(), ['repo1/docs', 'repo1/src'])
    assert.equal(listed.stderr, 'Total: 2\n')
  })
})

test('scan --repo targets only the named repository', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('alpha', ['src']), 'alpha')
    workspace.register(workspace.root('beta', ['pkg', 'docs']), 'beta')

    const alpha = workspace.run(['scan', '--repo', 'alpha'])
    assert.equal(alpha.status, 0)
    assert.equal(alpha.stdout, 'Scanned alpha: 1 folders: 1 inserted, 0 already tracked.\n')

    const beta = workspace.run(['scan', '--repo', 'beta'])
    assert.equal(beta.status, 0)
    assert.equal(beta.stdout, 'Scanned beta: 2 folders: 2 inserted, 0 already tracked.\n')

    const listed = workspace.run(['list', '--repo', 'beta'])
    assert.deepEqual(workspace.rows(listed.stdout), ['beta/docs', 'beta/pkg'])
  })
})

test('list prints repo/path rows and a Total on stderr; --quiet drops only the Total', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('alpha', ['src']), 'alpha')
    workspace.register(workspace.root('beta', ['pkg']), 'beta')
    workspace.run(['scan', '--repo', 'alpha'])
    workspace.run(['scan', '--repo', 'beta'])

    const listed = workspace.run(['list'])
    assert.equal(listed.status, 0)
    assert.deepEqual(workspace.rows(listed.stdout).sort(), ['alpha/src', 'beta/pkg'])
    assert.equal(listed.stderr, 'Total: 2\n')

    const quiet = workspace.run(['list', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, listed.stdout)
    assert.equal(quiet.stderr, '')
  })
})

test('check reports success when every folder is tracked', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('repo1', ['lib', 'docs']), 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 0)
    assert.equal(checked.stdout, 'repo1: all 2 folders are tracked.\n')
    assert.equal(checked.stderr, '')
  })
})

test('check exits 1 and reports folders that appear after the scan', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1', ['src'])
    workspace.register(root, 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    mkdirSync(join(root, 'new-dir'), { recursive: true })

    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 1)
    assert.equal(checked.stdout, 'Missing tracked folders in repo1:\n  repo1/new-dir\n')
  })
})

test('scan skips a missing root; check reports the drift', () => {
  withWorkspace((workspace) => {
    const missingRoot = join(workspace.dir, 'gone')
    workspace.register(missingRoot, 'ghost')

    const scanned = workspace.run(['scan', '--repo', 'ghost'])
    assert.equal(scanned.status, 0)
    assert.equal(scanned.stdout, '')
    assert.ok(scanned.stderr.startsWith('Skipped ghost: root missing ('))
    assert.ok(scanned.stderr.includes(missingRoot))

    const quiet = workspace.run(['scan', '--repo', 'ghost', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, '')
    assert.equal(quiet.stderr, '')

    const checked = workspace.run(['check', '--repo', 'ghost'])
    assert.equal(checked.status, 1)
    assert.equal(checked.stdout, `Repository ghost root is missing: ${missingRoot}\n`)
  })
})

test('an unknown --repo name exits 2 without scanning', () => {
  withWorkspace((workspace) => {
    workspace.register(workspace.root('repo1', ['src']), 'repo1')
    const before = workspace.run(['list', '--repo', 'repo1']).stdout

    const result = workspace.run(['scan', '--repo', 'ghost'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'Unknown repository: ghost.\n')
    assert.equal(workspace.run(['list', '--repo', 'repo1']).stdout, before)
  })
})

test('an unknown command exits 2 with usage on stderr', () => {
  withWorkspace((workspace) => {
    const result = workspace.run(['frobnicate'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(
      result.stderr,
      'Usage: scan-folders.mjs [scan|list|check] [--repo NAME] [--database PATH] [--quiet]\n'
    )
  })
})

test('--repo without a value exits 2', () => {
  withWorkspace((workspace) => {
    const result = workspace.run(['scan', '--repo'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '--repo requires a repository name.\n')
  })
})

test('the folder walk prunes vendor and transient paths but keeps .github', () => {
  withWorkspace((workspace) => {
    workspace.register(
      workspace.root('repo1', [
        'src',
        'node_modules/pkg',
        'dist',
        '__pycache__',
        'data/db',
        '.venv',
        '.hidden',
        '.github/workflows',
        'a/b/c'
      ]),
      'repo1'
    )

    const scanned = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(scanned.status, 0)
    assert.equal(scanned.stdout, 'Scanned repo1: 6 folders: 6 inserted, 0 already tracked.\n')

    const listed = workspace.run(['list', '--repo', 'repo1'])
    assert.deepEqual(workspace.rows(listed.stdout), [
      'repo1/.github',
      'repo1/.github/workflows',
      'repo1/a',
      'repo1/a/b',
      'repo1/a/b/c',
      'repo1/src'
    ])
  })
})
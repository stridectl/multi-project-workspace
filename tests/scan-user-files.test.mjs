// Objective: Cover the scan-user-files CLI's scan/list/check commands, their
// repository scoping, exit codes, header syncing, and pruning rules.
// Requirements: Every test runs the real CLI against a throwaway database and
// temporary repository roots; nothing touches the real workspace database.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'
import { listWorkspaceUserFiles } from '../apps/api/src/workspaceScan.js'

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI = resolve(ROOT_DIR, 'scripts/scan-user-files.mjs')

/**
 * Run one test against an isolated workspace: a temporary database plus
 * temporary repository roots. The CLI always receives --database so it can
 * never create or read the real workspace database.
 */
function withWorkspace(run) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-user-files-test-'))
  const workspace = {
    dir,
    database: join(dir, 'workspace.sqlite'),

    // Create a repository root (and any folders inside it) and register it
    // under a name so the CLI can address it with --repo.
    root(name) {
      const rootPath = join(dir, name)
      mkdirSync(rootPath, { recursive: true })
      return rootPath
    },

    // Create a nested file inside a root, making parent folders as needed.
    write(rootPath, relativePath, contents) {
      const filePath = join(rootPath, relativePath)
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents)
      return filePath
    },

    register(rootPath, name) {
      const database = createDatabase(this.database)
      try {
        database.ensureRepository(rootPath, { name })
      } finally {
        database.close()
      }
    },

    open() {
      return createDatabase(this.database)
    },

    run(args) {
      // --database goes right after the command so the command stays argv[0]
      // and any trailing --repo in args stays last in the real argv.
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

const scanned = (name, total, counts) =>
  `Scanned ${name}: ${total} user files: ${counts}.\n`
const cleanCounts = (inserted, synced = 0, refreshed = 0, unchanged = 0, missing = 0, restored = 0) =>
  `${inserted} inserted, ${synced} synced, ${refreshed} refreshed, ${unchanged} unchanged, ${missing} missing, ${restored} restored`

test('scan inserts every user file, then a rescan reports them all as unchanged', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'docs/a.md', '# Objective: Docs\n\nBody.\n')
    workspace.write(root, 'src/tool.mjs', '// Objective: Tool\nexport const value = 1\n')
    workspace.register(root, 'repo1')

    const first = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(first.status, 0)
    assert.equal(first.stdout, scanned('repo1', 2, cleanCounts(2)))
    assert.equal(first.stderr, '')

    const second = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(second.status, 0)
    assert.equal(second.stdout, scanned('repo1', 2, cleanCounts(0, 0, 0, 2)))
  })
})

test('scan syncs headers through the CLI, keeps manual edits on unchanged rescans, and syncs later edits', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(
      root,
      'src/tool.mjs',
      '// Objective: Original\n// Decisions: Keep it small\nexport const value = 1\n'
    )
    workspace.register(root, 'repo1')

    const first = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(first.status, 0)
    assert.equal(first.stdout, scanned('repo1', 1, cleanCounts(1)))

    const database = workspace.open()
    let row
    try {
      const repository = database.getRepositoryByName('repo1')
      row = database.listUserFiles({ repositoryId: repository.id })[0]
      assert.equal(row.path, 'src/tool.mjs')
      assert.equal(row.objective, 'Original')
      assert.equal(row.decisions, 'Keep it small')

      // A manual edit survives a rescan whose content hash is unchanged.
      database.updateUserFile(row.id, { objective: 'Manually curated' })
    } finally {
      database.close()
    }

    const skipped = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(skipped.status, 0)
    assert.equal(skipped.stdout, scanned('repo1', 1, cleanCounts(0, 0, 0, 1)))
    const afterSkip = workspace.open()
    try {
      assert.equal(
        afterSkip.listUserFiles({ repositoryId: afterSkip.getRepositoryByName('repo1').id })[0].objective,
        'Manually curated'
      )
    } finally {
      afterSkip.close()
    }

    // Changing the header syncs only the field that differs.
    workspace.write(
      root,
      'src/tool.mjs',
      '// Objective: Revised\n// Decisions: Keep it small\nexport const value = 2\n'
    )
    const synced = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(synced.status, 0)
    assert.equal(synced.stdout, scanned('repo1', 1, cleanCounts(0, 1)))

    const detailed = workspace.open()
    try {
      const tracked = detailed.getUserFileDetail(row.id)
      assert.equal(tracked.objective, 'Revised')
      assert.equal(tracked.decisions, 'Keep it small')
      const objectiveEvents = detailed
        .getUserFileDetail(row.id)
        .activity.filter((event) => event.action === 'synced' && event.field === 'objective')
      const last = objectiveEvents.at(-1)
      // The trail is newest first: the latest sync, then the original creation.
      assert.deepEqual(
        [
          [objectiveEvents[0].oldValue, objectiveEvents[0].newValue],
          last.oldValue,
          last.newValue
        ],
        [['Manually curated', 'Revised'], '', 'Original']
      )
    } finally {
      detailed.close()
    }
  })
})

test('scan --repo targets only the named repository', () => {
  withWorkspace((workspace) => {
    const alpha = workspace.root('alpha')
    const beta = workspace.root('beta')
    workspace.write(alpha, 'src/a.md', '# Objective: Alpha\n')
    workspace.write(beta, 'docs/b.md', '# Objective: Beta\n')
    workspace.register(alpha, 'alpha')
    workspace.register(beta, 'beta')

    const scannedResult = workspace.run(['scan', '--repo', 'alpha'])
    assert.equal(scannedResult.status, 0)
    assert.equal(scannedResult.stdout, scanned('alpha', 1, cleanCounts(1)))

    const listed = workspace.run(['list', '--repo', 'alpha'])
    assert.equal(listed.status, 0)
    assert.deepEqual(workspace.rows(listed.stdout), ['alpha/src/a.md'])
    assert.equal(listed.stderr, 'Total: 1\n')
  })
})

test('list prints repo/path rows, marks rows missing on disk, and reports the total on stderr', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'docs/a.md', '# Objective: A\n')
    workspace.write(root, 'docs/b.md', '# Objective: B\n')
    workspace.register(root, 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    rmSync(join(root, 'docs', 'a.md'))
    const scannedResult = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(scannedResult.status, 0)
    assert.match(scannedResult.stdout, /1 missing/)

    const listed = workspace.run(['list', '--repo', 'repo1'])
    assert.equal(listed.status, 0)
    assert.deepEqual(workspace.rows(listed.stdout), [
      'repo1/docs/a.md (missing)',
      'repo1/docs/b.md'
    ])
    assert.equal(listed.stderr, 'Total: 2\n')

    const quiet = workspace.run(['list', '--repo', 'repo1', '--quiet'])
    assert.equal(quiet.status, 0)
    assert.equal(quiet.stdout, listed.stdout)
    assert.equal(quiet.stderr, '')
  })
})

test('check passes when every file is tracked and reports stale rows without failing', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'docs/a.md', '# Objective: A\n')
    workspace.write(root, 'docs/b.md', '# Objective: B\n')
    workspace.register(root, 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    rmSync(join(root, 'docs', 'b.md'))
    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 0)
    assert.equal(
      checked.stdout,
      'repo1: all 2 user files are tracked.\n' +
        'Stale tracked user files in repo1 (missing on disk, kept for history):\n' +
        '  repo1/docs/b.md\n'
    )
  })
})

test('check exits 1 for files that appear after the scan and does not track them itself', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'docs/a.md', '# Objective: A\n')
    workspace.register(root, 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    workspace.write(root, 'docs/new.md', '# Objective: New\n')
    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 1)
    assert.equal(checked.stdout, 'Missing tracked user files in repo1:\n  repo1/docs/new.md\n')

    const database = workspace.open()
    try {
      assert.equal(
        database.listUserFiles({ repositoryId: database.getRepositoryByName('repo1').id }).length,
        1,
        'check must not create or prune rows'
      )
    } finally {
      database.close()
    }
  })
})

test('scan skips a missing root; --quiet suppresses the warning; check reports the drift', () => {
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

test('an unknown --repo name exits 2 and writes nothing', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'src/a.md', '# Objective: A\n')
    workspace.register(root, 'repo1')

    const result = workspace.run(['scan', '--repo', 'ghost'])
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'Unknown repository: ghost.\n')

    const database = workspace.open()
    try {
      assert.equal(database.listUserFiles().length, 0, 'the failed scan wrote no rows')
    } finally {
      database.close()
    }

    const listed = workspace.run(['list'])
    assert.deepEqual(workspace.rows(listed.stdout), [])
  })
})

test('invalid arguments exit 2 with usage or a missing --repo value', () => {
  withWorkspace((workspace) => {
    const unknownCommand = workspace.run(['frobnicate'])
    assert.equal(unknownCommand.status, 2)
    assert.equal(unknownCommand.stdout, '')
    assert.equal(
      unknownCommand.stderr,
      'Usage: scan-user-files.mjs [scan|list|check] [--repo NAME] [--database PATH] [--quiet]\n'
    )

    const missingRepoValue = workspace.run(['scan', '--repo'])
    assert.equal(missingRepoValue.status, 2)
    assert.equal(missingRepoValue.stdout, '')
    assert.equal(missingRepoValue.stderr, '--repo requires a repository name.\n')
  })
})

test('the walk prunes vendor, transient and hidden paths but keeps .github and tracked extensions', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    workspace.write(root, 'README.md', '# Objective: Readme\n')
    workspace.write(root, 'docs/guide.md', '# Objective: Guide\n')
    workspace.write(root, 'src/tool.mjs', 'export const value = 1\n')
    workspace.write(root, '.github/workflows/ci.yml', 'name: ci\n')
    workspace.write(root, 'node_modules/pkg/index.js', 'export const x = 1\n')
    workspace.write(root, 'dist/bundle.js', 'console.log(1)\n')
    workspace.write(root, '.hidden/secret.md', '# Objective: Hidden\n')
    workspace.write(root, '__pycache__/module.py', '# Objective: Cache\n')
    workspace.write(root, 'notes.txt', 'not a tracked extension\n')
    workspace.write(root, 'data/db.json', '{}\n')
    workspace.register(root, 'repo1')

    const result = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(result.status, 0)
    assert.equal(result.stdout, scanned('repo1', 4, cleanCounts(4)))

    const listed = workspace.run(['list', '--repo', 'repo1'])
    assert.deepEqual(workspace.rows(listed.stdout), [
      'repo1/.github/workflows/ci.yml',
      'repo1/docs/guide.md',
      'repo1/README.md',
      'repo1/src/tool.mjs'
    ])
  })
})

test('scan without --repo covers every registered repository and prints the total', () => {
  withWorkspace((workspace) => {
    const alpha = workspace.root('alpha')
    const beta = workspace.root('beta')
    workspace.write(alpha, 'src/a.md', '# Objective: Alpha\n')
    workspace.write(beta, 'docs/b.md', '# Objective: Beta\n')
    workspace.write(beta, 'docs/c.md', '# Objective: Gamma\n')
    workspace.register(alpha, 'alpha')
    workspace.register(beta, 'beta')

    // A fresh database makes the CLI auto-register the workspace root (the
    // checkout running this test) as an extra repository, so the no-repo scan
    // covers it too. Count its files the same way the scanner does.
    const worktreeName = basename(ROOT_DIR)
    const worktreeFiles = listWorkspaceUserFiles(ROOT_DIR).length

    const result = workspace.run(['scan'])
    assert.equal(result.status, 0)
    assert.equal(
      result.stdout,
      scanned('alpha', 1, cleanCounts(1)) +
        scanned('beta', 2, cleanCounts(2)) +
        scanned(worktreeName, worktreeFiles, cleanCounts(worktreeFiles)) +
        `Total across 3 repositories: ${3 + worktreeFiles} user files: ${cleanCounts(3 + worktreeFiles)}.\n`
    )
  })
})

test('a file that disappears and comes back is reported missing, then restored with its history', () => {
  withWorkspace((workspace) => {
    const root = workspace.root('repo1')
    const filePath = workspace.write(root, 'docs/a.md', '# Objective: A\n\nBody.\n')
    workspace.register(root, 'repo1')
    assert.equal(workspace.run(['scan', '--repo', 'repo1']).status, 0)

    rmSync(filePath)
    const missingScan = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(missingScan.status, 0)
    assert.match(missingScan.stdout, /1 missing/)

    const database = workspace.open()
    let rowId
    try {
      const repository = database.getRepositoryByName('repo1')
      const tracked = database.getUserFileByPath('docs/a.md', repository.id)
      assert.ok(tracked, 'the row survives deletion')
      assert.ok(tracked.missingAt)
      rowId = tracked.id
    } finally {
      database.close()
    }

    workspace.write(root, 'docs/a.md', '# Objective: A\n\nBody.\n')
    const restoredScan = workspace.run(['scan', '--repo', 'repo1'])
    assert.equal(restoredScan.status, 0)
    assert.equal(restoredScan.stdout, scanned('repo1', 1, cleanCounts(0, 0, 0, 1, 0, 1)))

    const detailed = workspace.open()
    try {
      const tracked = detailed.getUserFileDetail(rowId)
      assert.equal(tracked.missingAt, null)
      const actions = tracked.activity.map((event) => event.action)
      assert.ok(actions.includes('missing'))
      assert.ok(actions.includes('restored'))
      assert.equal(detailed.listUserFiles({ repositoryId: detailed.getRepositoryByName('repo1').id }).length, 1)
    } finally {
      detailed.close()
    }

    const listed = workspace.run(['list', '--repo', 'repo1'])
    assert.deepEqual(workspace.rows(listed.stdout), ['repo1/docs/a.md'])

    const checked = workspace.run(['check', '--repo', 'repo1'])
    assert.equal(checked.status, 0)
    assert.equal(checked.stdout, 'repo1: all 1 user files are tracked.\n')
  })
})
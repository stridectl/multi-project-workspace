import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDatabase } from '../apps/api/src/database.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const reposScript = resolve(repoRoot, 'scripts', 'repos.mjs')

// The CLI is a process, so drive it with spawnSync and assert on the exit
// code, stdout and stderr a caller would actually observe.
function runRepos(databasePath, args) {
  const result = spawnSync(process.execPath, [reposScript, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_PATH: databasePath },
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function listRepositories(databasePath) {
  const result = runRepos(databasePath, ['list'])
  assert.equal(result.status, 0, `list exited with ${result.status}: ${result.stderr}`)
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
}

describe('scripts/repos.mjs - CLI integration', () => {
  let tempDir
  let databasePath

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'repos-cli-test-'))
    databasePath = join(tempDir, 'test.sqlite')
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('list on a fresh database shows the workspace root', () => {
    const result = runRepos(databasePath, ['list'])

    assert.equal(result.status, 0)
    assert.ok(result.stdout.includes(repoRoot))
    assert.doesNotMatch(result.stderr, /No repositories registered/)
  })

  test('list shows registered repositories', () => {
    const repoPath = join(tempDir, 'repo1')
    mkdirSync(repoPath, { recursive: true })

    const added = runRepos(databasePath, ['add', repoPath])
    assert.equal(added.status, 0, added.stderr)

    const lines = listRepositories(databasePath)
    const listed = lines.find((line) => line.includes(repoPath))
    assert.ok(listed, `expected ${repoPath} in:\n${lines.join('\n')}`)
    assert.ok(listed.includes('repo1'))
  })

  test('add registers a directory with an auto-generated name', () => {
    const repoPath = join(tempDir, 'new-repo')
    mkdirSync(repoPath, { recursive: true })

    const result = runRepos(databasePath, ['add', repoPath])

    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes('Registered'))
    assert.ok(result.stdout.includes('new-repo'))
    assert.ok(result.stdout.includes(repoPath))

    const lines = listRepositories(databasePath)
    const listed = lines.find((line) => line.includes(repoPath))
    assert.ok(listed, `expected ${repoPath} in:\n${lines.join('\n')}`)
    assert.ok(listed.includes('new-repo'))
  })

  test('add accepts an explicit name', () => {
    const repoPath = join(tempDir, 'another-repo')
    mkdirSync(repoPath, { recursive: true })

    const result = runRepos(databasePath, ['add', repoPath, '--name', 'my-custom-name'])

    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes('my-custom-name'))

    const lines = listRepositories(databasePath)
    assert.ok(lines.some((line) => line.includes('my-custom-name') && line.includes(repoPath)))
  })

  test('add rejects a non-existent directory', () => {
    const result = runRepos(databasePath, ['add', join(tempDir, 'does-not-exist')])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('must be an existing directory'))
  })

  test('add rejects a file instead of a directory', () => {
    const filePath = join(tempDir, 'some-file.txt')
    writeFileSync(filePath, 'content')

    const result = runRepos(databasePath, ['add', filePath])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('must be an existing directory'))
  })

  test('add rejects an already registered root', () => {
    const repoPath = join(tempDir, 'existing-repo')
    mkdirSync(repoPath, { recursive: true })

    assert.equal(runRepos(databasePath, ['add', repoPath]).status, 0)
    const result = runRepos(databasePath, ['add', repoPath])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('already registered'))
  })

  test('add rejects a root nested inside an existing repository', () => {
    const parentRepo = join(tempDir, 'parent-repo')
    const childRepo = join(parentRepo, 'child')
    mkdirSync(childRepo, { recursive: true })

    assert.equal(runRepos(databasePath, ['add', parentRepo]).status, 0)
    const result = runRepos(databasePath, ['add', childRepo])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('overlaps'))
  })

  test('add rejects a root that is the parent of an existing repository', () => {
    const childRepo = join(tempDir, 'parent-repo', 'child-repo')
    mkdirSync(childRepo, { recursive: true })

    assert.equal(runRepos(databasePath, ['add', childRepo]).status, 0)
    const result = runRepos(databasePath, ['add', join(tempDir, 'parent-repo')])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('overlaps'))
  })

  test('add rejects a duplicate explicit name', () => {
    const repo1 = join(tempDir, 'repo1')
    const repo2 = join(tempDir, 'repo2')
    mkdirSync(repo1, { recursive: true })
    mkdirSync(repo2, { recursive: true })

    assert.equal(runRepos(databasePath, ['add', repo1, '--name', 'shared-name']).status, 0)
    const result = runRepos(databasePath, ['add', repo2, '--name', 'shared-name'])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('already uses this name'))
  })

  test('add --name without a value shows usage', () => {
    const result = runRepos(databasePath, ['add', join(tempDir, 'some-path'), '--name'])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('Usage:'))
  })

  test('add without a path shows usage', () => {
    const result = runRepos(databasePath, ['add'])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('Usage:'))
  })

  test('unknown command shows usage', () => {
    const result = runRepos(databasePath, ['unknown-command'])

    assert.equal(result.status, 2)
    assert.ok(result.stderr.includes('Usage:'))
  })
})

describe('scripts/repos.mjs - database integration', () => {
  let tempDir
  let databasePath
  let database

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'repos-db-test-'))
    databasePath = join(tempDir, 'test.sqlite')
    database = createDatabase(databasePath, { rootDir: tempDir })
  })

  afterEach(() => {
    database.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('ensureRepository creates new repository with basename as default name', () => {
    const repoPath = join(tempDir, 'my-project')
    mkdirSync(repoPath, { recursive: true })

    const { repository, created } = database.ensureRepository(repoPath)

    assert.equal(created, true)
    assert.equal(repository.name, 'my-project')
    assert.equal(repository.rootPath, repoPath)
  })

  test('ensureRepository returns existing repository on second call', () => {
    const repoPath = join(tempDir, 'persistent-repo')
    mkdirSync(repoPath, { recursive: true })

    const first = database.ensureRepository(repoPath)
    const second = database.ensureRepository(repoPath)

    assert.equal(first.created, true)
    assert.equal(second.created, false)
    assert.equal(first.repository.id, second.repository.id)
  })

  test('ensureRepository suffixes colliding names when no explicit name given', () => {
    const repo1 = join(tempDir, 'repo')
    const repo2 = join(tempDir, 'nested', 'repo')
    mkdirSync(repo1, { recursive: true })
    mkdirSync(repo2, { recursive: true })

    database.ensureRepository(repo1) // name = 'repo'
    const { repository } = database.ensureRepository(repo2) // should become 'repo-2'

    assert.equal(repository.name, 'repo-2')
  })

  test('ensureRepository throws when explicit name is taken', () => {
    const repo1 = join(tempDir, 'repo1')
    const repo2 = join(tempDir, 'repo2')
    mkdirSync(repo1, { recursive: true })
    mkdirSync(repo2, { recursive: true })

    database.ensureRepository(repo1, { name: 'taken-name' })

    assert.throws(() => {
      database.ensureRepository(repo2, { name: 'taken-name' })
    }, /UNIQUE constraint failed/)
  })

  test('getRepositoryByRoot finds repository by exact root path', () => {
    const repoPath = join(tempDir, 'find-me')
    mkdirSync(repoPath, { recursive: true })
    database.ensureRepository(repoPath)

    const found = database.getRepositoryByRoot(repoPath)

    assert.ok(found)
    assert.equal(found.rootPath, repoPath)
  })

  test('getRepositoryByRoot returns null for unregistered root', () => {
    const found = database.getRepositoryByRoot(join(tempDir, 'unknown'))

    assert.equal(found, null)
  })

  test('getRepositoryByName finds repository by name', () => {
    const repoPath = join(tempDir, 'named-repo')
    mkdirSync(repoPath, { recursive: true })
    database.ensureRepository(repoPath, { name: 'custom-name' })

    const found = database.getRepositoryByName('custom-name')

    assert.ok(found)
    assert.equal(found.name, 'custom-name')
  })

  test('listRepositories returns all repositories with counts', () => {
    const repo1 = join(tempDir, 'repo1')
    const repo2 = join(tempDir, 'repo2')
    mkdirSync(repo1, { recursive: true })
    mkdirSync(repo2, { recursive: true })
    database.ensureRepository(repo1)
    database.ensureRepository(repo2, { name: 'second-repo' })

    const repos = database.listRepositories().filter(
      (repository) => repository.rootPath === repo1 || repository.rootPath === repo2
    )

    assert.equal(repos.length, 2)
    assert.ok(repos.every((repository) => typeof repository.fileCount === 'number'))
    assert.ok(repos.every((repository) => typeof repository.folderCount === 'number'))
    assert.ok(repos.every((repository) => typeof repository.worktreeCount === 'number'))
  })
})
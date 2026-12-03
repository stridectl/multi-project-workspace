import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findGitRoot, safeGitArgs } from '../src/gitSafe.js'

test('findGitRoot resolves nested paths to the nearest repository or worktree root', () => {
  const root = mkdtempSync(join(tmpdir(), 'git-safe-root-'))
  try {
    execFileSync('git', ['init', '-q', root])
    const nested = join(root, 'one', 'two')
    mkdirSync(nested, { recursive: true })
    assert.equal(findGitRoot(nested), root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('safeGitArgs scopes safe.directory to the exact repository and never uses a wildcard', () => {
  const root = mkdtempSync(join(tmpdir(), 'git-safe-args-'))
  try {
    execFileSync('git', ['init', '-q', root])
    const nested = join(root, 'nested')
    mkdirSync(nested)
    const args = safeGitArgs(nested, ['status', '--short'])
    assert.deepEqual(args.slice(0, 4), ['-c', 'safe.directory=' + root, '-C', root])
    assert.deepEqual(args.slice(4), ['status', '--short'])
    assert.equal(args.some((value) => value === 'safe.directory=*'), false)
    const result = execFileSync('git', args, { encoding: 'utf8' })
    assert.equal(result, '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('safeGitArgs rejects empty paths and non-string arguments', () => {
  assert.throws(() => safeGitArgs('', ['status']), /git_repository_path_required/)
  assert.throws(() => safeGitArgs('/tmp', ['status', 1]), /git_arguments_must_be_strings/)
})

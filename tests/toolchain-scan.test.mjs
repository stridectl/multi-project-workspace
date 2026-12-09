import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { scanToolchain, TOOLCHAIN_SCHEMA_VERSION } from '../apps/api/src/toolchain/index.js'

const isolated = (fn) => {
  const root = mkdtempSync(path.join(tmpdir(), 'toolchain-scan-'))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const options = (root, extra = {}) => ({
  platform: 'linux', arch: 'x64', release: 'test-kernel', env: { HOME: root, PATH: '' },
  fileExists: (p) => p.startsWith(root) && p.includes('bin/'),
  isBrokenSymlink: () => false,
  runCommand: () => ({ status: 0, stdout: 'v99.1.2\n', stderr: '' }),
  readText: () => 'PRETTY_NAME="Test Linux"',
  ...extra
})

test('scan returns stable read-only inventory shape with injected clock', () => isolated((root) => {
  const result = scanToolchain(options(root, { now: () => '2025-01-02T03:04:05Z' }))
  assert.equal(result.schemaVersion, TOOLCHAIN_SCHEMA_VERSION)
  assert.equal(result.mode, 'scan'); assert.equal(result.readOnly, true)
  assert.equal(result.scannedAt, '2025-01-02T03:04:05.000Z')
  assert.equal(result.os.distro, 'Test Linux')
  for (const key of ['shells', 'node', 'python', 'packageManagers', 'utilities', 'aiClis']) assert.ok(result[key])
}))

test('scan detects WSL from distro environment', () => isolated((root) => {
  const result = scanToolchain(options(root, { env: { HOME: root, PATH: '', WSL_DISTRO_NAME: 'Ubuntu' } }))
  assert.equal(result.os.isWsl, true); assert.equal(result.os.wslDistro, 'Ubuntu')
}))

test('scan reports shell from environment and missing tools cleanly', () => isolated((root) => {
  const result = scanToolchain(options(root, { env: { HOME: root, PATH: '', SHELL: '/bin/zsh' }, fileExists: () => false }))
  assert.equal(result.shells.currentShell, '/bin/zsh')
  assert.equal(result.node.active.available, false)
  assert.equal(result.python.active.available, false)
}))

test('scan discovers a project venv in supplied cwd', () => isolated((root) => {
  mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true })
  writeFileSync(path.join(root, '.venv', 'pyvenv.cfg'), 'home = test')
  const result = scanToolchain(options(root, { cwd: root }))
  assert.equal(result.python.projectVenv.detected, true)
  assert.equal(result.python.projectVenv.root, path.join(root, '.venv'))
}))

test('CLI --json emits parseable inventory', () => {
  const result = spawnSync(process.execPath, ['scripts/toolchain-scan.mjs', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const inventory = JSON.parse(result.stdout)
  assert.equal(inventory.schemaVersion, TOOLCHAIN_SCHEMA_VERSION); assert.equal(inventory.readOnly, true)
})

test('CLI default output is readable and identifies scan as read-only', () => {
  const result = spawnSync(process.execPath, ['scripts/toolchain-scan.mjs'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^Toolchain Scan \(toolchain-inventory\/v1\.0, read-only\)/)
  assert.match(result.stdout, /Current Shell:/); assert.match(result.stdout, /AI CLIs available:/)
})

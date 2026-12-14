import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const cli = join(repoRoot, 'scripts/swarm-cli.sh')

function runCli(t, stateEnv, args = ['env', '--json']) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-state-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const stateRoot = join(root, 'state')
  const env = {
    ...process.env,
    HOME: home,
    MPW_DIR: repoRoot,
    SWARM_WORKSPACE_ROOT: root,
    SWARM_BOARD_DB: join(root, 'workspace.sqlite'),
    PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':')
  }
  for (const key of [
    'SWARM_STATE_DIR', 'SWARM_STATE_ROOT', 'SWARM_STATE_LAYOUT',
    'SWARM_MIGRATION_GENERATION', 'SWARM_MIGRATION_MANIFEST_ROOT',
    'SWARM_MIGRATION_WITNESS_ROOT'
  ]) delete env[key]
  env.SWARM_STATE_DIR = stateRoot
  Object.assign(env, stateEnv)
  const result = spawnSync('/bin/bash', [cli, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 10000
  })
  return { result, stateRoot }
}

test('CLI accepts explicit legacy Gen-1 mode and reports it in env output', (t) => {
  const { result, stateRoot } = runCli(t, {
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '1'
  })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.SWARM_STATE_DIR, stateRoot)
  assert.equal(output.SWARM_STATE_LAYOUT, 'legacy')
  assert.equal(output.SWARM_MIGRATION_GENERATION, '1')
})

test('CLI rejects canonical layout paired with Gen-1 before command execution', (t) => {
  const { result } = runCli(t, {
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '1',
    SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/manifest',
    SWARM_MIGRATION_WITNESS_ROOT: '/tmp/witness'
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /state_layout_generation_mismatch/)
  assert.equal(result.stdout, '')
})

test('CLI rejects legacy layout paired with Gen-2 before command execution', (t) => {
  const { result } = runCli(t, {
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '2'
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /state_layout_generation_mismatch/)
  assert.equal(result.stdout, '')
})

test('CLI rejects missing Gen-2 manifest or witness roots', (t) => {
  const { result } = runCli(t, {
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/manifest'
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /canonical_migration_context_invalid/)
  assert.equal(result.stdout, '')
})

test('CLI rejects present but unverifiable Gen-2 migration evidence', (t) => {
  const { result, stateRoot } = runCli(t, {
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: join(stateRootPlaceholder(), 'manifest'),
    SWARM_MIGRATION_WITNESS_ROOT: join(stateRootPlaceholder(), 'witness')
  })
  assert.equal(result.status, 78)
  assert.match(result.stderr, /canonical_migration_evidence_invalid/)
  assert.equal(result.stdout, '')
})

function stateRootPlaceholder() {
  // Absolute, nonexistent fixture path: presence of a string must not substitute
  // for verification of marker, witness, manifests, receipt, and digest chain.
  return join(tmpdir(), 'missing-swarm-migration-evidence')
}

test('CLI rejects implicit legacy defaults for a non-default state root', (t) => {
  const { result } = runCli(t, {})
  assert.equal(result.status, 78)
  assert.match(result.stderr, /state_mode_required/)
  assert.equal(result.stdout, '')
})

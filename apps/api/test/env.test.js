import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SWARM_STATE_ROOT,
  loadWorkspaceEnv,
  normalizeEnvNames,
  parseDotEnv,
  parseDotEnvFallback,
  parseDotEnvDocument,
  resolveEnvFilePath,
  resolveSwarmStateEnv,
  validateEnvContract
} from '../../../scripts/env.mjs'
import { statePaths } from '../../../scripts/swarm-state-paths.mjs'

let temporaryDirectory

afterEach(async () => {
  if (temporaryDirectory) {
    await rm(temporaryDirectory, { recursive: true, force: true })
    temporaryDirectory = undefined
  }
})

test('workspace dotenv loader parses standard values and preserves shell overrides', async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'workspace-env-'))
  const envFile = join(temporaryDirectory, '.env')
  await writeFile(envFile, [
    'PORT=3200',
    'LOCAL_AI_CONTEXT=1024',
    '# comment',
    ''
  ].join('\n'))
  const env = { PORT: '4100' }

  const parsed = loadWorkspaceEnv({ env, envFile })

  assert.equal(parsed.PORT, '3200')
  assert.equal(env.PORT, '4100')
  assert.equal(env.LOCAL_AI_CONTEXT, '1024')
  assert.deepEqual(parsed.collisions, [{
    key: 'PORT',
    winner: 'process.env',
    shadowedSource: envFile
  }])
})

test('workspace env parser is shared and canonical alias conflicts are name-only', () => {
  assert.deepEqual(parseDotEnv('export A="quoted value"\nB=plain # note'), {
    A: 'quoted value',
    B: 'plain'
  })
  const normalized = normalizeEnvNames({
    SWARM_DEFAULT_PROJECT: 'canonical',
    WORKSPACE_DEFAULT_PROJECT: 'legacy'
  })
  assert.equal(normalized.values.SWARM_DEFAULT_PROJECT, 'canonical')
  assert.deepEqual(normalized.conflicts, [{
    canonical: 'SWARM_DEFAULT_PROJECT',
    names: ['SWARM_DEFAULT_PROJECT', 'WORKSPACE_DEFAULT_PROJECT']
  }])
  assert.equal(JSON.stringify(normalized.conflicts).includes('canonical"'), true)
  assert.equal(JSON.stringify(normalized.conflicts).includes('legacy'), false)
  // Provider-key convergences declared in the v4 contract aliases.
  const providerKeys = normalizeEnvNames({
    GOOGLE_API_KEY: 'g-key',
    OPENCODE_AI_API_KEY: 'o-key',
    SWARM_BOARD_DB: '/tmp/board.sqlite'
  })
  assert.equal(providerKeys.values.GEMINI_API_KEY, 'g-key')
  assert.equal(providerKeys.values.OPENCODE_API_KEY, 'o-key')
  assert.equal(providerKeys.values.DATABASE_PATH, '/tmp/board.sqlite')
})

test('env contract detects alias collisions and dotenv duplicate/case-colliding names', () => {
  const invalidContract = {
    schemaVersion: 'workspace-env-name-aliases/v1',
    aliases: { CANONICAL_A: ['LEGACY'], CANONICAL_B: ['LEGACY'] },
    canonicalKeys: {},
    loaderProfiles: {}
  }
  assert.throws(() => validateEnvContract(invalidContract), /alias_name_collision/)

  const document = parseDotEnvDocument('NODE_BIN=/one\nNODE_BIN=/two\nnode_bin=/three\n')
  assert.equal(document.values.NODE_BIN, '/two')
  assert.deepEqual(document.duplicateKeys, ['NODE_BIN'])
  assert.deepEqual(document.caseCollisions, [['NODE_BIN', 'node_bin']])
})

test('dependency-free dotenv fallback matches shared parser for supported syntax', () => {
  const fixture = [
    'export SIMPLE=value # note',
    'QUOTED="two words and \\"quotes\\""',
    "SINGLE='literal # hash'",
    'MULTILINE="first line',
    'second line"',
    'WINDOWS_PATH="C:\\\\Program Files\\\\Tool"'
  ].join('\n')
  assert.deepEqual(parseDotEnvFallback(fixture), parseDotEnv(fixture))
})

test('loader profiles anchor relative selectors at their declared root', () => {
  assert.equal(
    resolveEnvFilePath('bridge', {
      baseDir: '/repo/curl-ai-bridge',
      env: { BRIDGE_ENV_FILE: 'config/env/gemini.env.example' }
    }),
    '/repo/curl-ai-bridge/config/env/gemini.env.example'
  )
})

test('workspace dotenv loader reports duplicate and case-colliding keys without values', async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'workspace-env-collisions-'))
  const envFile = join(temporaryDirectory, '.env')
  await writeFile(envFile, 'NODE_BIN=/first\nNODE_BIN=/second\nnode_bin=/third\n')
  const parsed = loadWorkspaceEnv({ env: {}, envFile })
  assert.deepEqual(parsed.collisions, [
    { type: 'duplicate_key', key: 'NODE_BIN', source: envFile },
    { type: 'case_collision', keys: ['NODE_BIN', 'node_bin'], source: envFile }
  ])
  assert.equal(JSON.stringify(parsed.collisions).includes('/first'), false)
})

test('process alias beats canonical value from .env and is normalized for callers', async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'workspace-env-alias-'))
  const envFile = join(temporaryDirectory, '.env')
  await writeFile(envFile, 'SWARM_DEFAULT_PROJECT=file-project\n')
  const env = { WORKSPACE_DEFAULT_PROJECT: 'shell-project' }

  loadWorkspaceEnv({ env, envFile })

  assert.equal(env.SWARM_DEFAULT_PROJECT, 'shell-project')
})

test('workspace launcher passes shell environment to child processes', () => {
  const launcher = fileURLToPath(new URL('../../../scripts/with-env.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [
    launcher,
    process.execPath,
    '-e',
    'process.stdout.write(process.env.WORKSPACE_TEST_VALUE)'
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      WORKSPACE_TEST_VALUE: 'inherited'
    }
  })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'inherited')
})

test('swarm state env resolver applies the declared legacy alias and default root', () => {
  const viaAlias = resolveSwarmStateEnv({ SWARM_STATE_ROOT: '/tmp/state-via-alias' })
  assert.equal(viaAlias.stateDir, '/tmp/state-via-alias')
  assert.ok(viaAlias.diagnostics.some((entry) => entry.type === 'alias_used' && entry.alias === 'SWARM_STATE_ROOT'))
  assert.equal(viaAlias.layout, 'legacy')
  assert.equal(viaAlias.migrationGeneration, '1')

  const canonicalWins = resolveSwarmStateEnv({ SWARM_STATE_DIR: '/tmp/state-canonical', SWARM_STATE_ROOT: '/tmp/state-legacy' })
  assert.equal(canonicalWins.stateDir, '/tmp/state-canonical')

  const fallback = resolveSwarmStateEnv({})
  assert.equal(fallback.stateDir, DEFAULT_SWARM_STATE_ROOT)
  assert.equal(fallback.manifestRoot, null)
  assert.equal(fallback.witnessRoot, null)
  assert.equal(fallback.dispatchStateDir, null)
  assert.deepEqual(fallback.diagnostics, [])
})

test('swarm state env resolver reports canonical migration context without values', () => {
  const missing = resolveSwarmStateEnv({ SWARM_STATE_LAYOUT: 'canonical' })
  assert.equal(missing.layout, 'canonical')
  const missingDiagnostic = missing.diagnostics.find((entry) => entry.type === 'canonical_migration_context_missing')
  assert.ok(missingDiagnostic)
  assert.deepEqual(missingDiagnostic.missing, ['SWARM_MIGRATION_MANIFEST_ROOT', 'SWARM_MIGRATION_WITNESS_ROOT'])

  const withManifest = resolveSwarmStateEnv({
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/manifest-root',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_WITNESS_ROOT: '/tmp/witness-root'
  })
  assert.equal(withManifest.migrationGeneration, '2')
  assert.equal(withManifest.witnessRoot, '/tmp/witness-root')
  assert.ok(!withManifest.diagnostics.some((entry) => entry.type === 'canonical_migration_context_missing'))

  const invalidLayout = resolveSwarmStateEnv({ SWARM_STATE_LAYOUT: 'bogus' })
  assert.equal(invalidLayout.layout, null)
  assert.ok(invalidLayout.diagnostics.some((entry) => entry.type === 'invalid_layout'))
  const blankLayout = resolveSwarmStateEnv({ SWARM_STATE_LAYOUT: '   ' })
  assert.equal(blankLayout.layout, null)
  assert.ok(blankLayout.diagnostics.some((entry) => entry.type === 'invalid_layout'))

  const invalidGeneration = resolveSwarmStateEnv({ SWARM_MIGRATION_GENERATION: '3' })
  assert.equal(invalidGeneration.migrationGeneration, null)
  assert.ok(invalidGeneration.diagnostics.some((entry) => entry.type === 'invalid_migration_generation'))

  const canonicalWithGeneration1 = resolveSwarmStateEnv({
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '1'
  })
  assert.ok(canonicalWithGeneration1.diagnostics.some((entry) => entry.type === 'state_layout_generation_mismatch'))

  const legacyWithGeneration2 = resolveSwarmStateEnv({
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '2'
  })
  assert.ok(legacyWithGeneration2.diagnostics.some((entry) => entry.type === 'state_layout_generation_mismatch'))
})

test('swarm state paths resolve through the shared swarm state env resolver', () => {
  const paths = statePaths({ SWARM_STATE_DIR: '/tmp/state-shared', SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/manifest', SWARM_MIGRATION_WITNESS_ROOT: '/tmp/witness' })
  assert.equal(paths.root, '/tmp/state-shared')
  assert.equal(paths.layout, 'canonical')
  assert.equal(paths.queueActiveDir, '/tmp/state-shared/active/queue/active')
  const legacyAliasPaths = statePaths({ SWARM_STATE_ROOT: '/tmp/state-alias-legacy' })
  assert.equal(legacyAliasPaths.root, '/tmp/state-alias-legacy')
  assert.equal(legacyAliasPaths.layout, 'legacy')
  assert.throws(() => statePaths({ SWARM_STATE_LAYOUT: 'bogus' }), /state_layout_invalid/)
})

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  loadWorkspaceEnv,
  normalizeEnvNames,
  parseDotEnv,
  parseDotEnvFallback,
  parseDotEnvDocument,
  resolveEnvFilePath,
  validateEnvContract
} from '../../../scripts/env.mjs'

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

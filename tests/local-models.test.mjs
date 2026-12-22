import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { planLocalModelLaunches } from '../apps/api/src/modelRegistryHost.js'

const LAUNCH_SCRIPT = fileURLToPath(new URL('../scripts/local-models.mjs', import.meta.url))

function cleanLocalEnv(overrides = {}) {
  const env = { ...process.env }
  for (const key of [
    'LOCAL_AI_MODEL_DIR',
    'LOCAL_AI_0_5B_MODEL',
    'LOCAL_AI_1_5B_MODEL',
    'LOCAL_AI_0_5B_PORT',
    'LOCAL_AI_1_5B_PORT',
    'LOCAL_AI_URL',
    'LOCAL_AI_CONTEXT',
    'LOCAL_AI_THREADS',
    'LLAMA_SERVER',
    'LOCAL_FAKE_ARGS'
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function plan(options = {}) {
  return planLocalModelLaunches({
    env: {},
    availableMemoryMb: 100_000,
    fileExists: () => false,
    ...options
  })
}

describe('planLocalModelLaunches', () => {
  test('returns both local models with default paths, ports, and memory requirements', () => {
    const homeDir = '/home/operator'
    const plans = plan({ env: {}, homeDir, availableMemoryMb: 100_000 })

    assert.deepEqual(plans.map((entry) => entry.id), ['local-0.5b', 'local-1.5b'])
    assert.deepEqual(plans.map((entry) => entry.launchKey), ['0.5b', '1.5b'])
    assert.deepEqual(plans.map((entry) => entry.port), [8080, 8081])
    assert.deepEqual(plans.map((entry) => entry.minAvailableMemoryMb), [1024, 1792])
    assert.equal(
      plans[0].modelPath,
      path.join(homeDir, '.local', 'share', 'llama.cpp', 'models', 'Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf')
    )
    assert.equal(
      plans[1].modelPath,
      path.join(homeDir, '.local', 'share', 'llama.cpp', 'models', 'Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf')
    )
    assert.deepEqual(plans.map((entry) => entry.exists), [false, false])
  })

  test('selects one launch key and rejects unknown models', () => {
    const small = plan({ requested: '0.5b' })
    assert.deepEqual(small.map((entry) => entry.id), ['local-0.5b'])

    const large = plan({ requested: '1.5b' })
    assert.deepEqual(large.map((entry) => entry.id), ['local-1.5b'])

    assert.throws(
      () => plan({ requested: '7b' }),
      /Unknown local model "7b"\. Use all, 0\.5b, or 1\.5b\./
    )
  })

  test('honors LOCAL_AI_MODEL_DIR and per-model model file overrides', () => {
    const resolvedPaths = []
    const plans = plan({
      env: {
        LOCAL_AI_MODEL_DIR: '/models',
        LOCAL_AI_0_5B_MODEL: '/custom/qwen05.gguf',
        LOCAL_AI_1_5B_MODEL: '/custom/qwen15.gguf'
      },
      homeDir: '/ignored',
      fileExists: (modelPath) => {
        resolvedPaths.push(modelPath)
        return modelPath === '/custom/qwen05.gguf'
      }
    })

    assert.deepEqual(resolvedPaths, ['/custom/qwen05.gguf', '/custom/qwen15.gguf'])
    assert.equal(plans[0].modelPath, '/custom/qwen05.gguf')
    assert.equal(plans[1].modelPath, '/custom/qwen15.gguf')
    assert.deepEqual(plans.map((entry) => entry.exists), [true, false])
  })

  test('reserves each started model before testing whether the next fits', () => {
    const plans = plan({ availableMemoryMb: 2000, fileExists: () => true })

    assert.equal(plans[0].fits, true)
    assert.equal(plans[1].fits, false)
  })

  test('treats memory requirements as inclusive and accounts for reserved memory exactly', () => {
    const exactFirst = plan({ availableMemoryMb: 1024, fileExists: () => true })
    assert.equal(exactFirst[0].fits, true)
    assert.equal(exactFirst[1].fits, false)

    const both = plan({ availableMemoryMb: 2816, fileExists: () => true })
    assert.deepEqual(both.map((entry) => entry.fits), [true, true])
  })

  test('does not reserve memory for missing model files', () => {
    const plans = plan({
      availableMemoryMb: 2500,
      fileExists: (modelPath) => modelPath.includes('1.5B-Instruct')
    })

    assert.equal(plans[0].exists, false)
    assert.equal(plans[0].fits, true)
    assert.equal(plans[1].exists, true)
    assert.equal(plans[1].fits, true)
  })

  test('reads per-model minimum memory overrides', () => {
    const plans = plan({
      env: {
        LOCAL_AI_MIN_AVAILABLE_MEMORY_MB: '3000',
        LOCAL_AI_1_5B_MIN_AVAILABLE_MEMORY_MB: '4000'
      },
      availableMemoryMb: 3500,
      fileExists: () => true
    })

    assert.equal(plans[0].minAvailableMemoryMb, 3000)
    assert.equal(plans[1].minAvailableMemoryMb, 4000)
    assert.equal(plans[0].fits, true)
    assert.equal(plans[1].fits, false)
  })

  test('validates minimum memory environment values', () => {
    const zero = plan({
      env: { LOCAL_AI_MIN_AVAILABLE_MEMORY_MB: '0' },
      availableMemoryMb: 0,
      fileExists: () => false
    })
    assert.equal(zero[0].minAvailableMemoryMb, 0)
    assert.equal(zero[0].fits, true)

    assert.throws(
      () => plan({
        env: { LOCAL_AI_1_5B_MIN_AVAILABLE_MEMORY_MB: '-1' },
        availableMemoryMb: 100_000
      }),
      /LOCAL_AI_1_5B_MIN_AVAILABLE_MEMORY_MB must be a non-negative number\./
    )
  })

  test('resolves ports from overrides, URLs, and defaults', () => {
    const explicit = plan({
      env: {
        LOCAL_AI_0_5B_PORT: '9090',
        LOCAL_AI_1_5B_PORT: '9222',
        LOCAL_AI_URL: 'http://127.0.0.1:9333'
      }
    })
    assert.deepEqual(explicit.map((entry) => entry.port), [9090, 9222])

    const fallback = plan({ env: { LOCAL_AI_URL: 'http://127.0.0.1:9333' } })
    assert.equal(fallback[0].port, 9333)
    assert.equal(fallback[1].port, 8081)

    const fromUrl = plan({ env: { LOCAL_AI_0_5B_URL: 'http://127.0.0.1:9444/v1' } })
    assert.equal(fromUrl[0].port, 9444)
  })
})

describe('local-models.mjs launcher', () => {
  test('exits 1 when no model files exist', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'local-models-none-'))
    try {
      const result = spawnSync(process.execPath, [LAUNCH_SCRIPT], {
        env: cleanLocalEnv({ LOCAL_AI_MODEL_DIR: dir }),
        encoding: 'utf8'
      })

      assert.equal(result.status, 1)
      assert.match(result.stderr, /No local models could be started\./)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('warns about missing models and forwards llama-server arguments', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'local-models-start-'))
    const argsFile = path.join(dir, 'args.txt')
    const modelFile = path.join(dir, 'Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf')
    const fakeLlamaServer = path.join(dir, 'fake-llama-server')
    try {
      await writeFile(modelFile, '')
      await writeFile(
        fakeLlamaServer,
        "#!/usr/bin/env node\n" +
        "const fs = require('node:fs')\n" +
        "fs.writeFileSync(process.env.LOCAL_FAKE_ARGS, process.argv.slice(2).join('\\n'))\n" +
        "process.exit(7)\n"
      )
      await chmod(fakeLlamaServer, 0o755)

      const result = spawnSync(process.execPath, [LAUNCH_SCRIPT], {
        env: cleanLocalEnv({
          LOCAL_AI_MODEL_DIR: dir,
          LOCAL_AI_0_5B_MODEL: modelFile,
          LOCAL_AI_0_5B_PORT: '8123',
          LOCAL_AI_CONTEXT: '4096',
          LOCAL_AI_THREADS: '8',
          LLAMA_SERVER: fakeLlamaServer,
          LOCAL_FAKE_ARGS: argsFile
        }),
        encoding: 'utf8'
      })

      assert.equal(result.status, 7)
      assert.match(result.stderr, /Qwen2\.5-Coder 0\.5B \(local\) exited \(7\)/)
      assert.match(
        result.stdout,
        /Starting Qwen2\.5-Coder 0\.5B \(local\) on http:\/\/127\.0\.0\.1:8123/
      )
      assert.match(result.stderr, /Skipping .*1\.5B.*model file not found at .*\.gguf/)
      assert.deepEqual((await readFile(argsFile, 'utf8')).trim().split('\n'), [
        '-m', modelFile,
        '--host', '127.0.0.1',
        '--port', '8123',
        '-c', '4096',
        '-t', '8'
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('exits 1 when llama-server is missing despite an existing model file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'local-models-no-binary-'))
    try {
      const modelFile = path.join(dir, 'Qwen2.5-Coder-0.5B-Instruct-Q4_K_M.gguf')
      await writeFile(modelFile, '')

      const result = spawnSync(process.execPath, [LAUNCH_SCRIPT], {
        env: cleanLocalEnv({
          LOCAL_AI_MODEL_DIR: dir,
          LOCAL_AI_0_5B_MODEL: modelFile,
          LLAMA_SERVER: '/nonexistent/llama-server'
        }),
        encoding: 'utf8'
      })

      assert.equal(result.status, 1)
      assert.match(result.stderr, /llama-server was not found\./)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
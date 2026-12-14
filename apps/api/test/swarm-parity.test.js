import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveEnv, listWorkflows, createSwarmServer } from '../../../packages/swarm-sdk/src/index.mjs'

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

test('cross-surface parity: CLI --json === HTTP swarm-api === Node SDK === Python SDK', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'swarm-parity-'))
  const testEnv = {
    ...process.env,
    SWARM_STATE_DIR: stateDir,
    SWARM_STATE_LAYOUT: 'legacy',
    SWARM_MIGRATION_GENERATION: '1',
    SWARM_WINDOW_SEC: '420',
    SWARM_HORIZON_MS: '9000000'
  }

  const { server } = createSwarmServer({ env: testEnv })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/api/swarm`

  try {
    // 1. Node SDK
    const sdkEnv = resolveEnv(testEnv)
    const sdkWorkflowIds = listWorkflows({ env: testEnv }).map((w) => w.id)

    // 2. HTTP swarm-api
    const httpEnv = await (await fetch(`${baseUrl}/env`)).json()
    const httpWorkflows = await (await fetch(`${baseUrl}/workflows`)).json()
    const httpStatus = await (await fetch(`${baseUrl}/status`)).json()
    const httpWorkflowIds = httpWorkflows.data.map((w) => w.id)

    // 3. CLI --json
    const { stdout: cliEnvRaw } = await execFileAsync('bash', [join(ROOT, 'scripts/swarm-cli.sh'), 'env', '--json'], {
      env: testEnv,
      encoding: 'utf8'
    })
    const cliEnv = JSON.parse(cliEnvRaw)

    // 4. Python SDK (against live HTTP swarm-api)
    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(join(ROOT, 'packages/swarm-sdk-py'))})`,
      'from swarm_sdk import SwarmClient',
      `c = SwarmClient(base_url=${JSON.stringify(baseUrl)}, fallback_cli=False)`,
      'print(json.dumps({"env": c.env()["data"], "status": c.status()["data"], "workflows": [w["id"] for w in c.workflows()["data"]]}))'
    ].join('; ')
    const { stdout: pyStdout } = await execFileAsync('python3', ['-c', pyScript], { encoding: 'utf8' })
    const pyOut = JSON.parse(pyStdout)

    // Parity assertions across all 4 surfaces
    for (const key of ['SWARM_STATE_DIR', 'SWARM_WINDOW_SEC', 'SWARM_HORIZON_MS', 'killSwitch']) {
      assert.equal(httpEnv.data[key], sdkEnv[key], `HTTP vs Node SDK mismatch on ${key}`)
      assert.equal(cliEnv[key], sdkEnv[key], `CLI vs Node SDK mismatch on ${key}`)
      assert.equal(pyOut.env[key], sdkEnv[key], `Python SDK vs Node SDK mismatch on ${key}`)
    }
    assert.deepEqual(httpWorkflowIds, sdkWorkflowIds, 'HTTP vs Node SDK workflows mismatch')
    assert.deepEqual(pyOut.workflows, sdkWorkflowIds, 'Python SDK vs Node SDK workflows mismatch')
    assert.equal(pyOut.status.killSwitch, httpStatus.data.killSwitch, 'Python SDK vs HTTP status mismatch')
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(stateDir, { recursive: true, force: true })
  }
})

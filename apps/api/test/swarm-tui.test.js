import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSwarmServer } from '../../../packages/swarm-sdk/src/server.mjs'
import { fetchSnapshot, renderDashboard, normalizeBaseUrl } from '../../../scripts/swarm-tui.mjs'

test('swarm-tui: fetches live snapshot from swarm-api and renders dashboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-tui-test-'))
  const { server } = createSwarmServer({ env: { ...process.env, SWARM_STATE_DIR: dir } })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const baseUrl = normalizeBaseUrl(`http://127.0.0.1:${port}`)

  try {
    const snap = await fetchSnapshot(baseUrl)
    assert.equal(snap.status.killSwitch, 'clear')
    assert.ok(snap.workflows.length >= 1)

    const out = renderDashboard(snap, { lastEvent: 'connected {"killSwitch":"clear"}' })
    assert.match(out, /=== SWARM TUI ===/)
    assert.match(out, /Kill-Switch : \[clear\]/)
    assert.match(out, /governed-cycle/)
    assert.match(out, /Last Event  : connected/)
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})

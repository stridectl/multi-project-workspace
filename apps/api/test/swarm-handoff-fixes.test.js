import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(new URL('../../..', import.meta.url).pathname)
const SWARM_RUN = join(ROOT, 'scripts', 'swarm-run.mjs')
const SWARM_OVERNIGHT = join(ROOT, 'scripts', 'swarm-overnight.mjs')

test('swarm-run --plan-only evaluates only the plan gate without requiring build inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-plan-only-'))
  try {
    const registry = join(dir, 'swarm-sessions.json')
    writeFileSync(registry, JSON.stringify({ sessions: [], quotaObservations: [], providerObservations: [] }), 'utf8')
    const res = spawnSync(
      process.execPath,
      [
        SWARM_RUN,
        '--registry', registry,
        '--repository', 'stridectl',
        '--work-item', 'STRIDECTL-M03-PLAN',
        '--state-dir', dir,
        '--plan-only',
        '--plan-cli', 'opencode',
        '--plan-model', 'opencode/deepseek-v4.1-flash-free',
        '--plan-prompt', 'Audit adapters',
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8' }
    )
    assert.ok([0, 2].includes(res.status), res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.gates.length, 1)
    assert.equal(out.gates[0].gate, 'plan')
    assert.ok(!out.gates.some((g) => g.gate === 'build'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-overnight accepts --repository and forwards it cleanly in dry-run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-overnight-repo-'))
  try {
    const queueDir = join(dir, 'queue')
    const stateDir = join(dir, 'state')
    const res = spawnSync(
      process.execPath,
      [
        SWARM_OVERNIGHT,
        '--queue-dir', queueDir,
        '--state-dir', stateDir,
        '--repository', '/home/sunilkr/Code/stridectl',
        '--max-ticks', '1',
        '--no-lesson-sync',
        '--no-auto-compact',
        '--no-self-improve',
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8' }
    )
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout)
    assert.equal(out.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

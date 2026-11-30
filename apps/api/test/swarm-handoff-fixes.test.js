import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveExecutionCwd, resolveSiblingCli } from '../../../scripts/swarm-queue-run.mjs'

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
    assert.deepEqual(out.review, { verdict: 'NOT_RUN', reason: 'plan_only_mode' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-run without --plan-only still fails closed when --review-output is omitted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-review-failclosed-'))
  try {
    const registry = join(dir, 'swarm-sessions.json')
    writeFileSync(registry, JSON.stringify({ sessions: [], quotaObservations: [], providerObservations: [] }), 'utf8')
    const res = spawnSync(
      process.execPath,
      [
        SWARM_RUN,
        '--registry', registry,
        '--repository', 'stridectl',
        '--work-item', 'STRIDECTL-M03-BUILD',
        '--state-dir', dir,
        '--plan-cli', 'opencode',
        '--plan-model', 'opencode/deepseek-v4.1-flash-free',
        '--plan-prompt', 'Audit adapters',
        '--dry-run',
        '--json'
      ],
      { encoding: 'utf8' }
    )
    assert.equal(res.status, 2)
    const out = JSON.parse(res.stdout)
    assert.deepEqual(out.review, { verdict: 'REJECT', reason: 'no_review_output_supplied' })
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

test('resolveExecutionCwd forwards absolute paths and paths with spaces, while preserving plain slugs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-cwd-test-'))
  try {
    const spaced = join(dir, 'repo with spaces')
    mkdirSync(spaced, { recursive: true })

    assert.equal(resolveExecutionCwd(dir), dir)
    assert.equal(resolveExecutionCwd(spaced), spaced)
    assert.equal(resolveExecutionCwd('multi-project-workspace'), null)
    assert.equal(resolveExecutionCwd(join(dir, 'does-not-exist')), null)
    assert.equal(resolveExecutionCwd(undefined), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveSiblingCli prioritizes explicit, task, and registry routing before pool fallbacks', () => {
  assert.equal(resolveSiblingCli({
    explicitCli: 'explicit-cli',
    task: { cli: 'task-cli', sibling: 'github-copilot' },
    registrySession: { cli: 'registry-cli' }
  }), 'explicit-cli')
  assert.equal(resolveSiblingCli({
    task: { cli: 'task-cli', sibling: 'github-copilot' },
    registrySession: { cli: 'registry-cli' }
  }), 'task-cli')
  assert.equal(resolveSiblingCli({
    task: { sibling: 'codex' },
    registrySession: { cli: 'registry-cli' }
  }), 'codex')
  assert.equal(resolveSiblingCli({
    task: { sibling: 'github-copilot' },
    registrySession: { cli: 'registry-cli' }
  }), 'registry-cli')
  assert.equal(resolveSiblingCli({
    task: { sibling: 'github-copilot' },
    registrySession: { agent: 'registry-agent' }
  }), 'registry-agent')
  assert.equal(resolveSiblingCli({
    registrySession: { provider: 'mistral-vibe' }
  }), 'vibe')
})

test('resolveSiblingCli maps sibling pools and falls back to opencode', () => {
  assert.equal(resolveSiblingCli({ task: { sibling: 'openai-codex' } }), 'codex')
  assert.equal(resolveSiblingCli({ task: { quotaPool: 'github-copilot' } }), 'copilot')
  assert.equal(resolveSiblingCli({ task: { pool: 'mistral-vibe' } }), 'vibe')
  assert.equal(resolveSiblingCli({}), 'opencode')
})

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { resolveTaskQuotaPool, formatPlanPrompt, spawnWithGroupTimeout, persistPlanArtifact } from '../src/toolchain/dispatch/overnight-supervisor.js'

const SAMPLE_REGISTRY = {
  sessions: [
    { name: 'nvidia-1', quotaPool: 'opencode-console-nvidia', status: 'idle' },
    { name: 'tidepool-1', quotaPool: 'opencode-console-opencode', status: 'idle' },
    { name: 'copilot-1', quotaPool: 'github-copilot', status: 'idle' },
    { name: 'agy-1', quotaPool: 'agy-gemini', status: 'idle' },
    { name: 'disabled-1', quotaPool: 'opencode-console-groq', status: 'disabled' }
  ],
  quotaObservations: [
    { quotaPool: 'opencode-console-google', fiveHourRemainingPct: 0, health: 'exhausted' }
  ],
  routingPolicy: {
    quotaCadenceTiers: {
      localResourceGated: ['local-llama-cpp'],
      dailyOrRollingRateLimited: [
        'opencode-console-opencode',
        'opencode-console-nvidia',
        'opencode-console-groq',
        'opencode-console-google'
      ],
      monthlyPool: ['github-copilot'],
      weeklyPools: ['agy-gemini', 'agy-claude-gpt'],
      remoteGpuPools: ['kaggle-gpu', 'colab-gpu']
    }
  }
}

describe('SWARM-PINNED-POOL-ROUTING-001: resolveTaskQuotaPool', () => {
  it('selects valid pinned quotaPool (T1 task pinned to T1 pool)', () => {
    const res = resolveTaskQuotaPool(
      {
        taskId: 'T-1',
        costTier: 'daily',
        pinned: { quotaPool: 'opencode-console-nvidia' }
      },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(res.ok, true)
    assert.equal(res.requestedPool, 'opencode-console-nvidia')
    assert.equal(res.selectedPool, 'opencode-console-nvidia')
    assert.equal(res.decision, 'pinned_pool_selected')
    assert.equal(res.reason, null)
  })

  it('round-robins across healthy non-excluded free pools and respects billingGuard when unpinned', () => {
    const regWithLocalAndBilling = {
      ...SAMPLE_REGISTRY,
      sessions: [
        { name: 'local-1', quotaPool: 'local-llama-cpp', status: 'idle' },
        { name: 'paid-1', quotaPool: 'opencode-console-vercel', status: 'idle', billingGuard: true },
        ...SAMPLE_REGISTRY.sessions
      ]
    }
    const r0 = resolveTaskQuotaPool({ taskId: 'T-2a', costTier: 'daily' }, { registry: regWithLocalAndBilling, rotationIndex: 0 })
    const r1 = resolveTaskQuotaPool({ taskId: 'T-2b', costTier: 'daily' }, { registry: regWithLocalAndBilling, rotationIndex: 1 })
    assert.equal(r0.ok, true)
    assert.equal(r0.decision, 'auto_round_robin')
    assert.equal(r0.selectedPool, 'opencode-console-nvidia')
    assert.equal(r1.selectedPool, 'opencode-console-opencode')
    assert.equal(r0.eligiblePoolsCount, 4)

    // With allowBillablePools: true, billingGuard pool becomes eligible
    const rBill = resolveTaskQuotaPool(
      { taskId: 'T-2c', costTier: 'daily' },
      { registry: regWithLocalAndBilling, allowBillablePools: true, rotationIndex: 0 }
    )
    assert.equal(rBill.selectedPool, 'opencode-console-vercel')

    // Without registry, uses the neutral compatibility default
    const rFallback = resolveTaskQuotaPool({ taskId: 'T-2d', costTier: 'daily' }, { registry: null })
    assert.equal(rFallback.ok, true)
    assert.equal(rFallback.decision, 'auto_routed')
    assert.equal(rFallback.selectedPool, 'opencode-console-opencode')
  })

  it('selects the next available distinct pool after the previous pool turn', () => {
    const first = resolveTaskQuotaPool({ taskId: 'rr-1' }, { registry: SAMPLE_REGISTRY })
    const second = resolveTaskQuotaPool({ taskId: 'rr-2' }, { registry: SAMPLE_REGISTRY, lastPool: first.selectedPool })
    assert.equal(first.selectedPool, 'opencode-console-nvidia')
    assert.equal(second.selectedPool, 'opencode-console-opencode')
    const afterUnavailable = resolveTaskQuotaPool({ taskId: 'rr-3' }, {
      registry: { ...SAMPLE_REGISTRY, sessions: SAMPLE_REGISTRY.sessions.filter((s) => s.quotaPool !== 'opencode-console-opencode') },
      lastPool: 'opencode-console-nvidia'
    })
    assert.equal(afterUnavailable.selectedPool, 'github-copilot')
  })

  it('fails closed on unknown pinned pool without fallback', () => {
    const res = resolveTaskQuotaPool(
      {
        taskId: 'T-3',
        costTier: 'daily',
        pinned: { quotaPool: 'nonexistent-pool' }
      },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(res.ok, false)
    assert.equal(res.requestedPool, 'nonexistent-pool')
    assert.equal(res.selectedPool, null)
    assert.equal(res.decision, 'blocked_unknown_pinned_pool')
    assert.match(res.reason, /unknown_pinned_pool:nonexistent-pool/)
  })

  it('defers/blocks unavailable pinned pool (disabled session) with no fallback', () => {
    const res = resolveTaskQuotaPool(
      {
        taskId: 'T-4',
        costTier: 'daily',
        pinned: { quotaPool: 'opencode-console-groq' }
      },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(res.ok, false)
    assert.equal(res.requestedPool, 'opencode-console-groq')
    assert.equal(res.selectedPool, null)
    assert.equal(res.decision, 'deferred_unavailable_pinned_pool')
    assert.match(res.reason, /unavailable_pinned_pool:opencode-console-groq/)
  })

  it('defers/blocks unavailable pinned pool (exhausted observation) with no fallback', () => {
    const res = resolveTaskQuotaPool(
      {
        taskId: 'T-5',
        costTier: 'daily',
        pinned: { quotaPool: 'opencode-console-google' }
      },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(res.ok, false)
    assert.equal(res.requestedPool, 'opencode-console-google')
    assert.equal(res.selectedPool, null)
    assert.equal(res.decision, 'deferred_unavailable_pinned_pool')
  })

  it('allows available monthly/weekly-labelled pools regardless of task cost tier', () => {
    const resMonthly = resolveTaskQuotaPool(
      { taskId: 'T-6a', costTier: 'daily', pinned: { quotaPool: 'github-copilot' } },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(resMonthly.ok, true)
    assert.equal(resMonthly.selectedPool, 'github-copilot')
    assert.equal(resMonthly.decision, 'pinned_pool_selected')

    const resWeekly = resolveTaskQuotaPool(
      { taskId: 'T-6b', costTier: 'daily', pinned: { quotaPool: 'agy-gemini' } },
      { registry: SAMPLE_REGISTRY }
    )
    assert.equal(resWeekly.ok, true)
    assert.equal(resWeekly.selectedPool, 'agy-gemini')
    assert.equal(resWeekly.decision, 'pinned_pool_selected')
  })
})

describe('Planning-job prompt contract & process-group timeout cleanup', () => {
  it('formatPlanPrompt enforces read-only planning contract and prohibits mutations', () => {
    const prompt = formatPlanPrompt('STRIDECTL-SESSION-PRUNE-001', 'Implement stridectl session prune')
    assert.match(prompt, /READ-ONLY PLANNING MODE for STRIDECTL-SESSION-PRUNE-001/)
    assert.match(prompt, /Do NOT edit or create files/)
    assert.match(prompt, /do NOT run shell commands/i)
    assert.match(prompt, /do NOT publish/i)
    assert.match(prompt, /Affected files & interfaces/)
    assert.match(prompt, /Safety invariants & failure modes/)
    assert.match(prompt, /Test strategy & acceptance criteria/)
    assert.match(prompt, /Task scope: Implement stridectl session prune/)
  })

  it('spawnWithGroupTimeout terminates child + grandchild process group on timeout', async () => {
    const res = await spawnWithGroupTimeout(
      process.execPath,
      ['-e', 'const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"]); process.stdout.write(String(c.pid)); setTimeout(()=>{}, 60000);'],
      { timeoutMs: 250, killGraceMs: 200 }
    )
    assert.equal(res.timedOut, true)
    assert.equal(res.status, 130)
    assert.equal(res.errorClass, 'timeout')
    const grandchildPid = Number(res.stdout.trim())
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)
    await new Promise((r) => setTimeout(r, 150))
    let alive = true
    try { process.kill(grandchildPid, 0) } catch { alive = false }
    assert.equal(alive, false, 'grandchild process must not survive process-group timeout')
  })
})

describe('Plan-artifact persistence', () => {
  it('persists full untruncated >8KB plan output atomically with 0600 permissions and verified SHA-256', () => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-plan-art-'))
    try {
      const longPlan = `# Implementation Plan\n${'Section detail line.\n'.repeat(500)}`
      const rawStdout = JSON.stringify({
        schemaVersion: 'swarm-run/v1',
        gates: [{ gate: 'plan', execution: { stdout: longPlan } }]
      })
      const res = persistPlanArtifact({ queueDir: dir, taskId: 'STRIDECTL-SESSION-PRUNE-001', rawStdout })
      assert.equal(res.ok, true)
      assert.equal(res.path, join(dir, 'plans', 'STRIDECTL-SESSION-PRUNE-001-plan.md'))
      const disk = readFileSync(res.path, 'utf8')
      assert.ok(disk.length > 8000)
      assert.equal(res.byteCount, Buffer.byteLength(disk, 'utf8'))
      assert.equal(res.sha256, createHash('sha256').update(disk).digest('hex'))
      assert.equal(statSync(res.path).mode & 0o777, 0o600)

      // Empty retry must fail closed AND preserve the existing valid artifact
      const emptyRes = persistPlanArtifact({
        queueDir: dir,
        taskId: 'STRIDECTL-SESSION-PRUNE-001',
        rawStdout: JSON.stringify({ gates: [{ execution: { stdout: '   ' } }] })
      })
      assert.equal(emptyRes.ok, false)
      assert.equal(emptyRes.reason, 'empty_plan_output')
      assert.equal(readFileSync(res.path, 'utf8'), disk)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed on invalid taskId or unwritable queueDir', () => {
    const badId = persistPlanArtifact({ queueDir: '/tmp', taskId: '../escape', rawStdout: 'plan' })
    assert.equal(badId.ok, false)
    assert.match(badId.reason, /invalid_task_id/)

    const dir = mkdtempSync(join(tmpdir(), 'swarm-plan-file-'))
    try {
      const fileAsDir = join(dir, 'not-a-dir')
      writeFileSync(fileAsDir, 'x')
      const badDir = persistPlanArtifact({ queueDir: fileAsDir, taskId: 'T-1', rawStdout: 'plan' })
      assert.equal(badDir.ok, false)
      assert.match(badDir.reason, /plan_artifact_write_failed/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

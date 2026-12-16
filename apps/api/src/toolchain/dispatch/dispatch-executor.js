import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { redactArgv, buildCliCommand, buildChildEnv, resolveOpencodeAgent } from './cli-commands.js'
import { terminateTree } from './process-tree.js'
import { classifyOutcome } from './outcome-classifier.js'
import { normalizeCompositeKey } from './composite-key.js'
import { parseIsoStrict } from './portability.js'

const MAX_CAPTURED_OUTPUT_CHARS = 4000
const MAX_PLAN_OUTPUT_CHARS = 128000

/** Redact credentials and sensitive token/key patterns before surfacing child output. */
export function redactSensitiveOutput(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[A-Za-z0-9]{16,})\b/g, '[REDACTED]')
    .replace(/([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*=\s*)([^\s'"]+)/gi, '$1[REDACTED]')
}

/**
 * Classify a child CLI failure into a structured observability category.
 * Returns null for successful executions.
 */
export function classifyDispatchError({ exitCode, timedOut = false, stderr = '', stdout = '' } = {}) {
  if (!timedOut && exitCode === 0) return null
  if (timedOut || exitCode === 124) return 'timeout'
  const combined = `${stderr}\n${stdout}`.toLowerCase()
  if (/quota exceeded|exceeded your current quota|insufficient_quota|billing details/.test(combined)) {
    return 'quota_exhausted'
  }
  if (/\b429\b|rate.?limit|tokens per minute|\btpm\b|too many requests|retry in \d/.test(combined)) {
    return 'rate_limit'
  }
  if (/\b401\b|\b403\b|unauthorized|invalid api key|not authenticated|login required|authentication failed/.test(combined)) {
    return 'auth_error'
  }
  if (/timed out|timeout/.test(combined)) {
    return 'timeout'
  }
  return 'execution_failed'
}

function boundOutput(text, maxChars = MAX_CAPTURED_OUTPUT_CHARS) {
  const redacted = redactSensitiveOutput(String(text || ''))
  return redacted.length > maxChars ? redacted.slice(-maxChars) : redacted
}

/**
 * Create an isolated read-only OPENCODE_CONFIG_DIR denying edit/write/bash tools.
 * Caller must remove the returned directory in a `finally` block.
 */
export function createReadOnlyOpencodeConfigDir() {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-opencode-plan-ro-'))
  writeFileSync(
    join(dir, 'opencode.json'),
    `${JSON.stringify({ permission: { edit: 'deny', write: 'deny', bash: 'deny' } }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 }
  )
  return dir
}

/**
 * Bounded Executor for toolchain dispatch.
 * Enforces resource gates, lease exclusivity, and single-flight run records.
 */
export async function runDispatch({
  plan,
  mode = 'dry-run',
  store,
  gate,
  telemetry,
  buildCommand,
  spawnFn = spawn,
  now = () => Date.now(),
  timeoutMs = 30 * 60 * 1000,
  killGraceMs = 5000,
  renewEveryMs = 5 * 60 * 1000,
}) {
  const record = (outcome, extra = {}) => ({ idempotencyKey: plan?.idempotencyKey ?? null, decidedAt: plan?.decidedAt ?? new Date(now()).toISOString(), action: ['reuse_session', 'create_session', 'blocked', 'deferred', 'await_in_flight'].includes(plan?.action) ? plan.action : 'blocked', outcome, cliArtifactBoundary: { mergeNativeArtifacts: false }, reason: null, nextEligibleAt: null, exitCode: null, signal: null, durationMs: null, ...extra })
  // 1. Precondition Checks
  if (!plan || plan.schemaVersion !== 'v1.1') {
    return record('blocked', { reason: `executor_contract_violation:schema_version_${plan?.schemaVersion}` })
  }
  if (plan.cliArtifactBoundary?.mergeNativeArtifacts !== false) {
    return record('blocked', { reason: 'executor_contract_violation:mergeNativeArtifacts_must_be_false' })
  }
  if (['blocked', 'deferred', 'await_in_flight'].includes(plan.outcome)) {
    return plan
  }
  if (!['reuse_session', 'create_session'].includes(plan.action)) {
    return record('blocked', { reason: `executor_contract_violation:invalid_action_${plan.action}` })
  }
  if (!['dry-run', 'execute'].includes(mode)) return record('blocked', { reason: `executor_contract_violation:invalid_mode_${mode}` })
  if (mode === 'execute' && !plan.idempotencyKey) {
    return record('blocked', { reason: 'idempotencyKey is required for execute mode' })
  }

  // 2. Stale check (snapshot)
  const snap = store.snapshot()
  const currentLease = snap.leases.find(l => normalizeCompositeKey(l.compositeKey) === normalizeCompositeKey(plan.compositeKey))
  if (currentLease && currentLease.holder !== plan.idempotencyKey) {
    return record('deferred', { reason: `lease_conflict:${plan.compositeKey}` })
  }

  // 3. Resource Gate
  const gateResult = gate.evaluateResourceGate({
    activeProcesses: snap.inFlight.filter(f => f.status === 'running').length,
    activeSlotExpiries: snap.inFlight.filter(f => f.status === 'running').map(f => parseIsoStrict(f.leaseExpiresAt)),
    telemetry,
    nowMs: now()
  })
  if (gateResult.verdict === 'deferred') {
    return record('deferred', { reason: gateResult.primaryReason, nextEligibleAt: gateResult.nextEligibleAt })
  }

  // 4. Dry Run
  if (mode === 'dry-run') {
    const cmd = buildCliCommand({
      cli: plan.cli,
      model: plan.model,
      provider: plan.provider,
      sessionId: plan.sessionId,
      resume: plan.action === 'reuse_session',
      prompt: plan.prompt,
      cwd: plan.cwd,
      role: plan.role ?? null,
      agent: plan.agent ?? null
    })
    if (!cmd.ok) return record('blocked', { reason: cmd.reason })

    return {
      mode: 'dry-run',
      wouldSpawn: {
        bin: cmd.bin,
        argv: redactArgv(cmd.argv, plan.prompt),
        cwd: plan.cwd
      },
      gate: gateResult,
      leasePlan: { compositeKey: plan.compositeKey, idempotencyKey: plan.idempotencyKey }
    }
  }

  // 5. Execute
  let runHandle, slotHandle, leaseHandle
  let timer = null
  let roConfigDir = null
  let onTerminate = null
  const cleanupWarnings = []
  const startTime = now()

  try {
    // Acquire Resources
    const runRes = store.acquireRun({
      idempotencyKey: plan.idempotencyKey,
      compositeKey: plan.compositeKey,
      ttlMs: plan.runTtlMs ?? 15 * 60 * 1000
    })
    if (!runRes.ok) return record(runRes.outcome, { reason: runRes.reason, nextEligibleAt: runRes.nextEligibleAt })
    runHandle = runRes.handle

    const slotRes = store.acquireSlot({ max: gateResult.limits.maxConcurrentProcesses })
    if (!slotRes.ok) {
      store.release(runHandle)
      return record('deferred', { reason: slotRes.reason, nextEligibleAt: slotRes.nextEligibleAt })
    }
    slotHandle = slotRes.handle

    if (plan.compositeKey) {
      const leaseRes = store.acquireLease({ compositeKey: plan.compositeKey, holder: plan.idempotencyKey, ttlMs: plan.leaseTtlMs })
      if (!leaseRes.ok) {
        store.release(runHandle)
        store.release(slotHandle)
        return record('deferred', { reason: leaseRes.reason, nextEligibleAt: leaseRes.expiresAt })
      }
      leaseHandle = leaseRes.handle
    }

    // Prepare Command
    const cmd = buildCliCommand({
      cli: plan.cli,
      model: plan.model,
      provider: plan.provider,
      sessionId: plan.sessionId,
      resume: plan.action === 'reuse_session',
      prompt: plan.prompt,
      cwd: plan.cwd,
      role: plan.role ?? null,
      agent: plan.agent ?? null
    })
    if (!cmd.ok) throw new Error(`cli_command_build_failed: ${cmd.reason}`)

    const envOverrides = {}
    if (plan.cli === 'opencode') {
      const resolvedAgent = resolveOpencodeAgent({ agent: plan.agent ?? null, role: plan.role ?? null })
      if (resolvedAgent.ok && resolvedAgent.agent === 'plan') {
        roConfigDir = createReadOnlyOpencodeConfigDir()
        envOverrides.OPENCODE_CONFIG_DIR = roConfigDir
      }
    }
    const env = buildChildEnv({ cli: plan.cli, overrides: envOverrides })
    const child = spawnFn(cmd.bin, cmd.argv, {
      cwd: plan.cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32'
    })

    // SWARM-DISPATCH-RULES-HARDENING-001 rule 4: on SIGTERM/SIGINT finalize the run
    // record as `failed` synchronously and reap the CLI tree before exiting, so a
    // killed wrapper cannot leave a `running` record squatting the idempotency key.
    // (SIGKILL cannot be caught; lease-store dead-pid reaping covers that path.)
    // prependListener ensures this runs before the wrapper's own signal handlers.
    onTerminate = () => {
      try { store.finalizeRun(runHandle, 'failed') } catch { /* best effort */ }
      try { terminateTree({ child, platform: process.platform, signal: 'SIGKILL' }) } catch { /* gone */ }
      process.exit(143)
    }
    process.prependListener('SIGTERM', onTerminate)
    process.prependListener('SIGINT', onTerminate)

    // Renewal Timer
    const renew = async () => {
      const rRes = store.renew(runHandle)
      if (!rRes.ok) {
        terminateTree({ child, platform: process.platform })
        throw new Error('lease_lost')
      }
      if (leaseHandle) {
        const lRes = store.renew(leaseHandle)
        if (!lRes.ok) {
          terminateTree({ child, platform: process.platform })
          throw new Error('lease_lost')
        }
      }
    }
    timer = setInterval(renew, renewEveryMs)

    // Wait for Completion
    let timeoutId = null
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    })

    const processPromise = new Promise((resolve) => {
      let stdoutRaw = ''
      let stderrRaw = ''
      child.stdout?.on('data', (chunk) => { stdoutRaw += chunk })
      child.stderr?.on('data', (chunk) => { stderrRaw += chunk })
      const isPlanMode = Boolean(roConfigDir) || plan.role === 'planner' || plan.agent === 'plan'
      const stdoutMaxChars = isPlanMode ? MAX_PLAN_OUTPUT_CHARS : MAX_CAPTURED_OUTPUT_CHARS
      child.on('close', (code, signal) => {
        resolve({
          exitCode: code,
          signal,
          stdout: boundOutput(stdoutRaw, stdoutMaxChars),
          stderr: boundOutput(stderrRaw),
          stderrTail: boundOutput(stderrRaw, 2000)
        })
      })
    })

    let result
    try {
      result = await Promise.race([processPromise, timeoutPromise])
    } catch (err) {
      if (err.message === 'timeout') {
        terminateTree({ child, platform: process.platform, signal: 'SIGTERM' })
        await new Promise(r => setTimeout(r, killGraceMs))
        terminateTree({ child, platform: process.platform, signal: 'SIGKILL' })
        result = { timedOut: true, exitCode: 124, stdout: '', stderr: '', stderrTail: '' }
      } else {
        throw err
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId)
    }

    // Classification
    const classified = classifyOutcome({
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      stderrTail: result.stderrTail
    })

    const observationKind = classified.upstream?.kind ?? (classified.outcome === 'succeeded' ? 'ok' : null)
    if (observationKind) {
      // SWARM-DISPATCH-RULES-HARDENING-001 rule 2: each observation cites the exact
      // probe that proved it (scope + target + quota pool). Provider success is
      // recorded as a provider probe only — never inferred into model health.
      // Only an explicitly pinned quotaPool is pool attribution. Provider and CLI
      // labels identify execution routes, not quota pools; never promote them.
      const probePool = typeof plan.quotaPool === 'string' && plan.quotaPool.trim()
        ? plan.quotaPool.trim()
        : null
      for (const [scope, target] of [['model', plan.model], ['provider', plan.provider]]) {
        if (target === undefined || target === null || String(target).trim() === '') continue
        // A model observation without an exact quota pool cannot establish Rule-2
        // model health. Keep provider-only evidence as explicitly non-pool evidence.
        if (scope === 'model' && !probePool) continue
        store.recordObservation({
          scope,
          target,
          kind: observationKind,
          ...(classified.upstream?.retryAfterMs !== undefined ? { retryAfterMs: classified.upstream.retryAfterMs } : {}),
          probe: { scope, target, ...(probePool ? { pool: probePool } : {}) }
        })
      }
    }

    const finalOutcome = classified.outcome === 'timed_out' ? 'timed_out' : (classified.outcome === 'failed' ? 'failed' : 'succeeded')
    store.finalizeRun(runHandle, finalOutcome)

    const errorClass = classifyDispatchError({
      exitCode: result.exitCode,
      timedOut: Boolean(result.timedOut),
      stderr: result.stderr,
      stdout: result.stdout
    })

    return record(finalOutcome, {
      exitCode: result.exitCode,
      signal: result.signal,
      durationMs: now() - startTime,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(errorClass ? { errorClass, reason: errorClass } : {})
    })

  } catch (err) {
    if (runHandle) store.finalizeRun(runHandle, 'failed')
    return record('failed', { reason: err.message })
  } finally {
    if (onTerminate) {
      process.removeListener('SIGTERM', onTerminate)
      process.removeListener('SIGINT', onTerminate)
    }
    if (timer) clearInterval(timer)
    if (leaseHandle) {
      try { store.release(leaseHandle) } catch (e) { cleanupWarnings.push(e) }
    }
    if (slotHandle) {
      try { store.release(slotHandle) } catch (e) { cleanupWarnings.push(e) }
    }
    if (roConfigDir) {
      try { rmSync(roConfigDir, { recursive: true, force: true }) } catch (e) { cleanupWarnings.push(e) }
    }
    if (cleanupWarnings.length > 0) {
      console.warn('[dispatch-executor] cleanup warnings:', cleanupWarnings.map((w) => w?.message || String(w)))
    }
  }
}

import { createHash } from 'node:crypto'
import { readTask } from '../dispatch/job-queue.js'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'

/**
 * Operator-verdict binding for host-mutating toolchain applies
 * (case WISH-0DFDAC58, decision: governance-auth; task WISH-045EB348).
 *
 * The mechanical entrypoint gate (auth-authority) decides *who* may mutate.
 * This module decides *what was reviewed*: an interactive apply additionally
 * requires an operator ACCEPT verdict recorded through the lifecycle
 * mechanism (`swarm-queue-lifecycle verdict`) on a queue task whose
 * evidenceRefs bind the exact plan being applied
 * (`toolchain-plan-sha256:<digest>`). Unattended scheduled runs (no TTY)
 * rely on the mechanical gate alone; force the verdict with
 * TOOLCHAIN_REQUIRE_VERDICT=1, or pass --verdict-task <id> explicitly.
 */

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function toolchainPlanDigest(plan) {
  return createHash('sha256').update(stableStringify(plan)).digest('hex')
}

export function toolchainPlanRef(planDigest) {
  return `toolchain-plan-sha256:${planDigest}`
}

export function requiresOperatorVerdict({ verdictTask = null, env = process.env, isTTY = false } = {}) {
  if (verdictTask) return true
  if (env.TOOLCHAIN_REQUIRE_VERDICT === '1') return true
  if (env.TOOLCHAIN_REQUIRE_VERDICT === '0') return false
  return Boolean(isTTY)
}

export function evaluateOperatorVerdict({ taskId = null, planDigest, queueDir = null, env = process.env } = {}) {
  const expectedRef = toolchainPlanRef(planDigest)
  const base = { taskId: taskId || null, planDigest, expectedRef }
  if (!taskId) {
    return { ...base, satisfied: false, reason: 'operator_verdict_task_required' }
  }
  let task = null
  try {
    task = readTask(queueDir || statePaths(env).queueActiveDir, taskId)
  } catch {
    task = null
  }
  if (!task) {
    return { ...base, satisfied: false, reason: 'operator_verdict_task_not_found' }
  }
  const planJob = (Array.isArray(task.jobs) ? task.jobs : []).find((j) => j?.type === 'plan')
  if (!planJob || planJob.verdict !== 'ACCEPT') {
    return {
      ...base,
      satisfied: false,
      reason: 'operator_verdict_accept_required',
      taskState: task.state ?? null,
      planVerdict: planJob?.verdict ?? null
    }
  }
  const refs = Array.isArray(task.evidenceRefs) ? task.evidenceRefs : []
  if (!refs.includes(expectedRef)) {
    return {
      ...base,
      satisfied: false,
      reason: 'operator_verdict_plan_mismatch',
      taskState: task.state ?? null,
      evidenceRefs: refs
    }
  }
  return {
    ...base,
    satisfied: true,
    reason: 'operator_verdict_accept_bound',
    verdict: 'ACCEPT',
    reviewedAt: planJob.reviewedAt ?? null,
    taskState: task.state ?? null
  }
}

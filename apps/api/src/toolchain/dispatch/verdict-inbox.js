/**
 * SWARM-DISPATCH-RULES-HARDENING-001 rule 5 — operator-verdict inbox.
 *
 * The parent operator drops one JSON verdict per file into `<stateDir>/verdict-inbox/`.
 * The queue runner drains the inbox at the start of every tick, between bounded jobs,
 * so an ACCEPT/REJECT/PARK verdict is applied automatically instead of failing with
 * `lifecycle_job_running` while a tick is executing and forcing a manual retry.
 *
 * Fail-closed rules:
 * - A verdict is applied against the task's *current* revision via CAS. If another
 *   tick wins the race, the file is left in place for the next drain.
 * - A task with a genuinely running job keeps its verdict file queued; it is never
 *   force-applied under a live tick.
 * - Ordering rule: a verdict that arrives before its referenced task is
 *   synchronized (or before that record has a queue-native revision) must remain
 *   durably pending and be retried on a later drain. Arrival order must never
 *   decide correctness, so such a verdict is neither discarded nor treated as
 *   applied; it is only removed once the task association and application are
 *   verified.
 * - Unreadable/invalid payloads are moved to `<inbox>/rejected/` (never silently
 *   deleted) so the operator can inspect them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { applyPlanReviewVerdict, readTask } from './job-queue.js'

export function verdictInboxDir(stateDir) {
  return join(stateDir, 'verdict-inbox')
}

function safeUnlink(file) {
  try { unlinkSync(file) } catch { /* already gone */ }
}

/**
 * Move a rejected verdict file to `<inbox>/rejected/` without ever destroying
 * operator evidence. Fallback chain, each step preserving the bytes:
 *   1. rename into rejected/
 *   2. rename in place to `<name>.rejected-<ts>` (no mkdir needed)
 *   3. leave the file untouched — it will be re-rejected on the next drain,
 *      which is idempotent and lossless.
 * The original safeUnlink fallback here could silently destroy the only copy
 * of a rejected verdict (review finding, SWARM-DISPATCH-RULES-HARDENING-001).
 */
function rejectEntry(dir, file, reason) {
  const rejectedDir = join(dir, 'rejected')
  try {
    mkdirSync(rejectedDir, { recursive: true, mode: 0o700 })
    renameSync(file, join(rejectedDir, `${Date.now()}-${basename(file)}`))
    return reason
  } catch { /* fall through to in-place preservation */ }
  try {
    renameSync(file, join(dir, `${basename(file)}.rejected-${Date.now()}`))
    return `${reason} (preserved in place)`
  } catch { /* fall through to untouched preservation */ }
  return `${reason} (preserved in place, rename failed)`
}

/** Read inbox entries without mutating disk. */
export function readVerdictInbox(dir) {
  if (!existsSync(dir)) return []
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const file = join(dir, name)
      try {
        const payload = JSON.parse(readFileSync(file, 'utf8'))
        return { file, name, payload: payload && typeof payload === 'object' ? payload : null, error: null }
      } catch (error) {
        return { file, name, payload: null, error: `verdict_inbox_unreadable:${error?.code || 'ERROR'}` }
      }
    })
}

/**
 * Drain the inbox. `apply: false` is a read-only preview.
 * Returns per-entry results plus aggregate counts; never throws for per-entry failures.
 */
export function drainVerdictInbox({ stateDir, queueDir, dir = null, apply = false } = {}) {
  const inboxDir = dir || verdictInboxDir(stateDir)
  const results = []
  for (const entry of readVerdictInbox(inboxDir)) {
    if (apply !== true) {
      // Read-only preview: never move or delete anything.
      results.push({
        file: entry.name,
        status: entry.error ? 'invalid' : 'pending',
        taskId: entry.payload?.taskId ?? null,
        verdict: entry.payload?.verdict ?? null,
        ...(entry.error ? { reason: entry.error } : {})
      })
      continue
    }
    if (entry.error) {
      const reason = rejectEntry(inboxDir, entry.file, entry.error)
      results.push({ file: entry.name, status: 'rejected', reason })
      continue
    }
    const payload = entry.payload || {}
    const taskId = typeof payload.taskId === 'string' ? payload.taskId.trim() : ''
    if (!taskId) {
      const reason = rejectEntry(inboxDir, entry.file, 'verdict_inbox_task_id_required')
      results.push({ file: entry.name, status: 'rejected', reason })
      continue
    }

    const current = readTask(queueDir, taskId)
    const expectedRevision = current?.queue?.revision
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      // Defer, never reject (see the ordering rule in this module header): a
      // missing task, or a legacy record still awaiting repair, is a timing
      // condition, not an invalid verdict.
      const reason = current ? `lifecycle_revision_missing:${taskId}` : `queue_task_not_found:${taskId}`
      results.push({ file: entry.name, status: 'deferred', taskId, reason })
      continue
    }

    try {
      const res = applyPlanReviewVerdict(queueDir, taskId, {
        verdict: payload.verdict,
        reason: typeof payload.reason === 'string' ? payload.reason : null,
        ...(payload.reviewedAt !== undefined ? { reviewedAt: payload.reviewedAt } : {}),
        // The inbox itself is the CAS token; use the live revision, never a stale pin.
        expectedRevision,
        apply: true
      })
      safeUnlink(entry.file)
      results.push({
        file: entry.name,
        status: res.idempotent ? 'idempotent' : 'applied',
        taskId,
        verdict: res.verdict ?? null,
        state: res.task?.state ?? null
      })
    } catch (error) {
      const reason = String(error?.message || error)
      if (reason.startsWith('lifecycle_job_running')) {
        // A live tick owns the record; keep the verdict for the next drain.
        results.push({ file: entry.name, status: 'deferred', taskId, reason })
        continue
      }
      if (reason.startsWith('queue_revision_conflict')) {
        results.push({ file: entry.name, status: 'deferred', taskId, reason })
        continue
      }
      const rejectReason = rejectEntry(inboxDir, entry.file, reason)
      results.push({ file: entry.name, status: 'rejected', taskId, reason: rejectReason })
    }
  }
  const count = (status) => results.filter((r) => r.status === status).length
  return {
    dir: inboxDir,
    results,
    applied: count('applied') + count('idempotent'),
    deferred: count('deferred'),
    rejected: count('rejected'),
    pending: count('pending')
  }
}

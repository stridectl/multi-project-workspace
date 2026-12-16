/**
 * SWARM-DISCOVERY-EVIDENCE-SUPERSESSION-001
 *
 * Pure planner + guarded apply for dispatch-time evidence supersession.
 *
 * Rules (deterministic, fail-closed):
 * - Only resting (reconcilable) discovery-derived records are candidates.
 * - In-flight records are never parked/reseeded (in_flight_skip).
 * - Same discoveryKey + same fingerprint => unchanged.
 * - Same discoveryKey + different fingerprint => park old (evidence_superseded)
 *   and seed a NEW task linked to the old. The parked record stays in place.
 * - If the replacement fingerprint already exists, do not create a duplicate.
 *
 * No destructive mutation (no rename/delete). Park uses CAS via parkTask().
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { isReconcilable } from './cas-state.js'
import { appendLifecycleTransition } from './lifecycle-audit.js'
import { createTask, parkTask, readQueue, readTask, writeTask } from './job-queue.js'

function audit(auditDir, event) {
  if (!auditDir) return
  try { appendLifecycleTransition(auditDir, event) } catch { /* best-effort */ }
}

export function fingerprintHash(fp) {
  if (!fp) return ''
  if (typeof fp === 'string') return fp
  if (typeof fp === 'object') return String(fp.hash || fp.digest || '')
  return ''
}

export function evidenceDiscoveryKey(task) {
  if (!task || typeof task !== 'object') return null
  const ev = task.evidence && typeof task.evidence === 'object' ? task.evidence : null
  const prov = task.provenance && typeof task.provenance === 'object' ? task.provenance : null
  const key = ev?.discoveryKey || prov?.discoveryKey || null
  if (typeof key === 'string' && key.trim()) return key.trim()
  // Legacy disc-* tasks: use stable taskId prefix as the key when it looks like a canonical discovery.
  const id = String(task.taskId || task.id || '')
  if (id.startsWith('disc-')) return id
  return null
}

export function isDiscoveryDerivedTask(task) {
  if (!task || typeof task !== 'object') return false
  if (evidenceDiscoveryKey(task)) return true
  const source = String(task.source || '')
  return ['split_brain', 'dirty_tree', 'unpushed', 'stale_artifact', 'unresolved_review', 'todo_fixme', 'test_failure', 'external_project', 'seed'].includes(source)
}

function isInFlight(task) {
  const state = String(task?.state || '')
  if (['planning', 'building', 'publishing', 'replanning'].includes(state)) return true
  const jobs = Array.isArray(task?.jobs) ? task.jobs : []
  return jobs.some((j) => j && j.status === 'running')
}

function normalizeCandidate(c) {
  const fp = c?.evidenceFingerprint
  const hash = fingerprintHash(fp)
  const discoveryKey = (fp && typeof fp === 'object' && fp.discoveryKey)
    || c?.discoveryKey
    || (typeof c?.taskId === 'string' && c.taskId.startsWith('disc-') ? c.taskId : null)
  return { ...c, _fpHash: hash, _discoveryKey: discoveryKey }
}

export function replacementTaskId(discoveryKey, fingerprintHashValue) {
  // Replacement is a QUEUE task: strip the discovery namespace prefix so the
  // seeded id never collides with disc-* discovery identity.
  const safeKey = String(discoveryKey || 'disc').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^disc-/, '').slice(0, 80)
  const short = String(fingerprintHashValue || '').slice(0, 8) || createHash('sha256').update(String(discoveryKey)).digest('hex').slice(0, 8)
  return `${safeKey}-${short}`
}

/**
 * Pure plan. Groups by discoveryKey (lane-aware when provided by candidate/task evidence).
 */
export function planEvidenceSupersession({ liveCandidates = [], existingTasks = [], stateOf = (r) => r.state } = {}) {
  const candidates = (liveCandidates || []).map(normalizeCandidate).filter((c) => c._discoveryKey && c._fpHash)
  const byKey = new Map()
  for (const c of candidates) {
    // lane-aware key: discoveryKey + lane identity when present
    const lane = c?.evidenceFingerprint?.laneId || c?.provenance?.laneId || c?.laneId || ''
    const repo = c?.evidenceFingerprint?.repository || c?.provenance?.repository || c?.repository || ''
    const worktree = c?.evidenceFingerprint?.worktree || c?.provenance?.worktree || c?.worktree || ''
    const k = `${c._discoveryKey}::${repo}::${worktree}::${lane}`
    if (!byKey.has(k)) byKey.set(k, c)
  }

  const park = []
  const seed = []
  const skip = []
  const unchanged = []
  const seenReplacement = new Set()

  // Index existing by fingerprint hash for replacement-exists check.
  const existingFpHashes = new Set()
  for (const t of existingTasks || []) {
    const h = fingerprintHash(t?.evidenceFingerprint || t?.fingerprint)
    if (h) existingFpHashes.add(h)
  }

  for (const task of existingTasks || []) {
    if (!isDiscoveryDerivedTask(task)) continue
    const taskId = String(task.taskId || task.id || '')
    const taskKey = evidenceDiscoveryKey(task)
    if (!taskKey) continue
    const lane = task?.evidence?.laneId || task?.provenance?.laneId || ''
    const repo = task?.evidence?.repository || task?.provenance?.repository || ''
    const worktree = task?.evidence?.worktree || task?.provenance?.worktree || ''
    const k = `${taskKey}::${repo}::${worktree}::${lane}`
    const candidate = byKey.get(k)
    if (!candidate) continue

    const oldHash = fingerprintHash(task?.evidenceFingerprint || task?.fingerprint)
    const newHash = candidate._fpHash
    if (!oldHash || !newHash || oldHash === newHash) {
      unchanged.push({ taskId, discoveryKey: taskKey, fingerprint: oldHash || newHash || null })
      continue
    }

    const state = String(stateOf(task) ?? task.state ?? '')
    if (!isReconcilable(state) || isInFlight(task)) {
      skip.push({ taskId, discoveryKey: taskKey, state, reason: 'in_flight_skip', oldFingerprint: oldHash, newFingerprint: newHash })
      continue
    }

    const newId = replacementTaskId(taskKey, newHash)
    if (newId === taskId) {
      unchanged.push({ taskId, discoveryKey: taskKey, fingerprint: newHash })
      continue
    }
    if (existingFpHashes.has(newHash) || seenReplacement.has(newHash)) {
      skip.push({ taskId, discoveryKey: taskKey, state, reason: 'replacement_exists', oldFingerprint: oldHash, newFingerprint: newHash, replacementTaskId: newId })
      continue
    }

    park.push({
      taskId,
      discoveryKey: taskKey,
      state,
      reason: 'evidence_superseded',
      oldFingerprint: oldHash,
      newFingerprint: newHash,
      supersededBy: newId
    })
    seed.push({
      taskId: newId,
      supersedes: taskId,
      discoveryKey: taskKey,
      candidate,
      fingerprint: candidate.evidenceFingerprint,
      fingerprintHash: newHash
    })
    seenReplacement.add(newHash)
  }

  return { park, seed, skip, unchanged }
}

export function applyEvidenceSupersession(dir, plan, { apply = false, auditDir = null, now = new Date().toISOString() } = {}) {
  const result = { apply: Boolean(apply), parked: [], seeded: [], skipped: [...(plan?.skip || [])], errors: [] }
  if (!apply) {
    return { ...result, dryRun: true, plan }
  }

  const parkedIds = new Set()
  for (const item of plan?.park || []) {
    try {
      const current = readTask(dir, item.taskId)
      if (!current) { result.skipped.push({ ...item, reason: 'missing' }); continue }
      // id-keyed legacy record cannot be parked by CAS parkTask (no queue.revision). Fail closed with diagnostic.
      if (Object.prototype.hasOwnProperty.call(current, 'id') && !current.queue?.revision) {
        result.errors.push({ taskId: item.taskId, reason: 'legacy_id_keyed_record_unrepairable_here' })
        continue
      }
      const rev = current.queue?.revision
      const parked = parkTask(dir, item.taskId, {
        reason: 'evidence_superseded',
        parkedAt: now,
        expectedRevision: rev,
        apply: true
      })
      // attach supersession metadata in-place by a follow-up CAS write.
      if (parked?.task) {
        const after = readTask(dir, item.taskId)
        if (after && after.state === 'parked') {
          const linked = {
            ...after,
            supersededBy: item.supersededBy,
            supersededAt: now,
            supersession: {
              reason: 'evidence_superseded',
              discoveryKey: item.discoveryKey,
              oldFingerprint: item.oldFingerprint,
              newFingerprint: item.newFingerprint,
              supersededBy: item.supersededBy,
              at: now
            }
          }
          writeTask(dir, linked, { expectedRevision: after.queue?.revision })
        }
      }
      audit(auditDir, {
        event: 'evidence_superseded',
        taskId: item.taskId,
        discoveryKey: item.discoveryKey,
        oldFingerprint: item.oldFingerprint,
        newFingerprint: item.newFingerprint,
        supersededBy: item.supersededBy
      })
      result.parked.push(item.taskId)
      parkedIds.add(item.taskId)
    } catch (err) {
      result.errors.push({ taskId: item.taskId, reason: err?.message || String(err) })
    }
  }

  for (const item of plan?.seed || []) {
    if (!parkedIds.has(item.supersedes)) {
      result.skipped.push({ taskId: item.taskId, reason: 'superseded_task_not_parked', supersedes: item.supersedes })
      continue
    }
    try {
      if (existsSync(join(dir, `${item.taskId}.json`))) {
        result.skipped.push({ taskId: item.taskId, reason: 'replacement_exists' })
        continue
      }
      const c = item.candidate || {}
      createTask(dir, {
        taskId: item.taskId,
        priority: c.priority || 'P2',
        blocker: Boolean(c.blocker),
        unblocksCount: Number(c.unblocksCount || 0),
        costTier: c.costTier || 'daily',
        source: c.source || 'discover',
        summary: c.summary || `Superseded discovery ${item.discoveryKey}`,
        options: c.options,
        jobs: Array.isArray(c.jobs) && c.jobs.length ? c.jobs : [{ type: 'plan' }, { type: 'build' }, { type: 'review' }],
        objective: c.objective,
        goal: c.goal,
        reason: c.reason,
        evidence: {
          ...(c.evidence && typeof c.evidence === 'object' ? c.evidence : {}),
          discoveryKey: item.discoveryKey,
          fingerprint: item.fingerprint,
          fingerprintHash: item.fingerprintHash,
          supersedes: item.supersedes,
          supersededAt: now
        },
        evidenceRefs: c.evidenceRefs,
        acceptanceCriteria: c.acceptanceCriteria,
        constraints: c.constraints,
        assumptions: c.assumptions,
        scope: c.scope,
        provenance: {
          ...(c.provenance && typeof c.provenance === 'object' ? c.provenance : {}),
          supersedes: item.supersedes,
          discoveryKey: item.discoveryKey,
          laneId: c?.provenance?.laneId || c?.laneId || null,
          repository: c?.provenance?.repository || c?.repository || null,
          worktree: c?.provenance?.worktree || c?.worktree || c?.worktreePath || null
        }
      })
      audit(auditDir, {
        event: 'replacement_seeded',
        taskId: item.taskId,
        supersedes: item.supersedes,
        discoveryKey: item.discoveryKey,
        fingerprint: item.fingerprintHash
      })
      result.seeded.push(item.taskId)
    } catch (err) {
      result.errors.push({ taskId: item.taskId, reason: err?.message || String(err) })
    }
  }

  return result
}

export function preflightEvidenceAtDispatch(queueDir, { liveCandidates = [], apply = false, auditDir = null, now } = {}) {
  if (!queueDir || !existsSync(queueDir)) {
    return { ok: true, apply, parked: [], seeded: [], skipped: [], errors: [], reason: 'queue_missing' }
  }
  const existingTasks = readQueue(queueDir)
  const plan = planEvidenceSupersession({ liveCandidates, existingTasks })
  const applied = applyEvidenceSupersession(queueDir, plan, { apply, auditDir, now })
  return { ok: applied.errors.length === 0, ...applied, plan }
}

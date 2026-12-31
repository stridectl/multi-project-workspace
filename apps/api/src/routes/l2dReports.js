// L2D v2.1 report route. Dry-run is validation-only; writes require lease/fencing/binding.
// Proposed; not applied.
import { Router } from 'express'
import { validateL2DReport } from '../db/l2dReports.js'

export function createL2DReportsRouter({ database, leases }) {
  const router = Router()
  const store = database.createL2DReportsStore?.()
  if (!store) throw new Error('l2d_reports_store_missing')

  const leaseAllowlistSha256 = (lease) => lease.allowlist_sha256 ?? lease.allowlistSha256
  const leaseFencing = (lease) => lease.fencing_generation ?? lease.fencingGeneration

  router.post('/api/tasks/:id/l2d-report', async (request, response) => {
    const id = Number(request.params.id)
    if (!Number.isInteger(id) || id <= 0) return response.status(400).json({ error: 'invalid_task_id' })
    const body = request.body ?? {}
    if (!body.report || body.report.schema !== 'unified-workspace-run-report/v2-real') {
      return response.status(422).json({ error: 'report_schema_invalid' })
    }
    try {
      const validated = validateL2DReport(body.report)
      if (body.dry_run !== validated.dry_run || body.writes_disabled !== validated.writes_disabled) {
        return response.status(409).json({ error: 'flag_mismatch' })
      }
      if (validated.dry_run !== validated.writes_disabled) {
        return response.status(409).json({ error: 'invalid_mode_combination' })
      }
      if (validated.dry_run && validated.writes_disabled) {
        return response.status(200).json({
          dry_run: true,
          writes_disabled: true,
          write_performed: false,
          lease_mutation: false,
          validated: true,
          run_id: validated.run_id,
        })
      }
      const lease = leases.getLease(body.lease_id)
      if (!lease || lease.status !== 'active') {
        return response.status(409).json({ error: 'writer_lease_not_active' })
      }
      const fencing = leaseFencing(lease)
      if (fencing === undefined) return response.status(409).json({ error: 'lease_fencing_missing' })
      if (lease.expires_at && new Date(lease.expires_at).getTime() < Date.now()) {
        return response.status(409).json({ error: 'lease_expired' })
      }
      if (lease.heartbeat_at && new Date(lease.heartbeat_at).getTime() < Date.now() - 120000) {
        return response.status(409).json({ error: 'lease_stale' })
      }
      const worktree = validated.worktree
      if (leaseAllowlistSha256(lease) !== worktree.allowlist_sha256) {
        return response.status(409).json({ error: 'worktree_allowlist_violation' })
      }
      if (lease.worktree_path && lease.worktree_path !== worktree.worktree_path) {
        return response.status(409).json({ error: 'lease_binding_mismatch' })
      }
      if (lease.worktree_branch && lease.worktree_branch !== worktree.worktree_branch) {
        return response.status(409).json({ error: 'lease_binding_mismatch' })
      }
      if (lease.base_HEAD && lease.base_HEAD !== worktree.base_HEAD) {
        return response.status(409).json({ error: 'lease_binding_mismatch' })
      }
      if (lease.task_id !== id) {
        return response.status(409).json({ error: 'lease_binding_mismatch' })
      }
      if (lease.run_id !== validated.run_id) {
        return response.status(409).json({ error: 'lease_binding_mismatch' })
      }
      const saved = store.insertL2DReport(validated, id, lease, worktree)
      return response.status(201).json(saved)
    } catch (error) {
      const code = error.message === 'idempotency_conflict' ? 'idempotency_conflict' : error.message
      return response.status(409).json({ error: code })
    }
  })

  router.get('/api/tasks/:id/l2d-report/:runId', (request, response) => {
    const report = store.getL2DReport(Number(request.params.id), request.params.runId)
    return report ? response.json(report) : response.status(404).json({ error: 'report_not_found' })
  })

  return router
}

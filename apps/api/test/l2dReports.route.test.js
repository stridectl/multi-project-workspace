// Proposed L2D v2.1 route tests: dry-run zero writes/mutations, flag mismatch,
// lease binding/fencing, and conflict-safe idempotency. No live provider/production write.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createL2DReportsRouter } from '../src/routes/l2dReports.js'

const report = () => ({
  schema: 'unified-workspace-run-report/v2-real',
  run_id: 'run-1',
  dry_run: false,
  writes_disabled: false,
  real_provider: true,
  provider: { provider: 'openrouter', model: 'openrouter/free', http_status: 200 },
  telemetry: { calls: 1 },
  audit: { events: [
    { event: 'provider_call', action: 'plan', attempt: 1, http_status: 200 },
    { event: 'provider_attempt', action: 'plan', attempt: 1, http_status: 200 },
  ] },
  worktree: {
    isolation: 'isolated-synthetic',
    allowlist: ['docs'],
    allowlist_sha256: 'sha256:test',
    changed_paths: ['docs/marker.txt'],
    base_HEAD: 'base1',
    local_merge: true,
    push: false,
    remote_merge: false,
    worktree_path: '/repo/wt',
    worktree_branch: 'l2d/run-1',
  },
  scope: { production_writes: false },
})

function fakeHarness({ existing = null, conflict = false, leaseOverrides = {} } = {}) {
  const writes = []
  const leaseReads = []
  const store = {
    insertL2DReport(report, taskId, lease, worktree) {
      writes.push({ taskId, runId: report.run_id, leaseId: lease.leaseId })
      if (conflict) throw new Error('idempotency_conflict')
      if (existing) return existing
      return { task_id: taskId, run_id: report.run_id, lease_id: lease.leaseId }
    },
    getL2DReport: () => null,
  }
  const leases = {
    getLease(id) {
      leaseReads.push(id)
      return {
        leaseId: id,
        status: 'active',
        fencing_generation: 7,
        allowlist_sha256: 'sha256:test',
        worktree_path: '/repo/wt',
        worktree_branch: 'l2d/run-1',
        base_HEAD: 'base1',
        task_id: 1,
        run_id: 'run-1',
        ...leaseOverrides,
      }
    },
  }
  const database = { createL2DReportsStore: () => store }
  return { router: createL2DReportsRouter({ database, leases }), writes, leaseReads }
}

function invoke(router, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = { method, url, params: { id: '1' }, body, headers: {} }
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this },
      json(value) { this.body = value; resolve(this) },
    }
    router.handle(req, res, reject)
  })
}

test('dry-run performs zero DB writes and zero lease reads', async () => {
  const { router, writes, leaseReads } = fakeHarness()
  const res = await invoke(router, 'POST', '/api/tasks/1/l2d-report', {
    dry_run: true,
    writes_disabled: true,
    report: { ...report(), dry_run: true, writes_disabled: true },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.write_performed, false)
  assert.equal(res.body.lease_mutation, false)
  assert.equal(writes.length, 0)
  assert.equal(leaseReads.length, 0)
})

test('outer/report flag mismatch is rejected', async () => {
  const { router, writes, leaseReads } = fakeHarness()
  const res = await invoke(router, 'POST', '/api/tasks/1/l2d-report', {
    dry_run: true,
    writes_disabled: true,
    report: { ...report(), dry_run: false, writes_disabled: false },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error, 'flag_mismatch')
  assert.equal(writes.length, 0)
  assert.equal(leaseReads.length, 0)
})

test('lease binding/fencing mismatch is rejected before write', async () => {
  const { router, writes, leaseReads } = fakeHarness({ leaseOverrides: { allowlist_sha256: 'sha256:other' } })
  const res = await invoke(router, 'POST', '/api/tasks/1/l2d-report', {
    dry_run: false,
    writes_disabled: false,
    lease_id: 'lease-1',
    report: report(),
  })
  assert.equal(res.statusCode, 409)
  assert.ok(['lease_binding_mismatch', 'worktree_allowlist_violation'].includes(res.body.error))
  assert.equal(writes.length, 0)
  assert.equal(leaseReads.length, 1)
})

test('same key with mismatched binding fails closed instead of returning stale row', async () => {
  const { router, writes } = fakeHarness({ conflict: true })
  const res = await invoke(router, 'POST', '/api/tasks/1/l2d-report', {
    dry_run: false,
    writes_disabled: false,
    lease_id: 'lease-1',
    report: report(),
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error, 'idempotency_conflict')
  assert.equal(writes.length, 1)
})

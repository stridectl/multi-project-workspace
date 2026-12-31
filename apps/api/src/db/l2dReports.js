// L2D v2.1: canonical boundary, strict read, conflict-safe insert, lease/fencing/report hashes.
// Proposed; not applied. No key values or live provider calls.
import { createHash } from 'node:crypto'

const CANONICAL_FIELDS = Object.freeze({
  allowlist_sha256: 'worktree.allowlist_sha256',
  changed_paths: 'worktree.changed_paths',
  production_writes: 'scope.production_writes',
  base_HEAD: 'worktree.base_HEAD',
})

const WORKTREE_FIELDS = new Set([
  'isolation',
  'allowlist',
  'allowlist_sha256',
  'changed_paths',
  'base_HEAD',
  'local_merge',
  'push',
  'remote_merge',
  'worktree_path',
  'worktree_branch',
])

const SCOPE_FIELDS = new Set(['production_writes'])
const PROVIDER_FIELDS = new Set(['provider', 'model', 'http_status'])

function getPath(obj, path) {
  return path.split('.').reduce((value, key) => value?.[key], obj)
}

function assertNoLegacyKeys(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  for (const key of Object.keys(value)) {
    if (/[A-Z]/.test(key) && key !== 'base_HEAD') throw new Error(`legacy_camel_case_rejected:${path}.${key}`)
    assertNoLegacyKeys(value[key], `${path}.${key}`)
  }
}

export function assertCanonicalL2DReport(report) {
  if (report?.schema !== 'unified-workspace-run-report/v2-real') throw new Error('report_schema_invalid')
  for (const [field, path] of Object.entries(CANONICAL_FIELDS)) {
    if (getPath(report, path) === undefined) throw new Error(`canonical_field_missing:${field}`)
  }
  const worktree = report.worktree ?? {}
  const scope = report.scope ?? {}
  if (worktree.allowlistSha256 !== undefined || worktree.changedPaths !== undefined) {
    throw new Error('camel_case_not_allowed')
  }
  if (scope.productionWrites !== undefined) throw new Error('camel_case_not_allowed')
  if (!Array.isArray(worktree.changed_paths)) throw new Error('changed_paths_invalid')
  if (typeof worktree.allowlist_sha256 !== 'string' || worktree.allowlist_sha256.length === 0) {
    throw new Error('allowlist_sha256_invalid')
  }
  if (typeof scope.production_writes !== 'boolean') throw new Error('production_writes_invalid')
  if (typeof worktree.base_HEAD !== 'string' || worktree.base_HEAD.length === 0) {
    throw new Error('base_HEAD_invalid')
  }
  if (worktree.worktree_path !== undefined && typeof worktree.worktree_path !== 'string') {
    throw new Error('worktree_path_invalid')
  }
  if (worktree.worktree_branch !== undefined && typeof worktree.worktree_branch !== 'string') {
    throw new Error('worktree_branch_invalid')
  }
  return report
}

export function validateL2DReport(report) {
  assertCanonicalL2DReport(report)
  const events = report.audit?.events
  if (!Array.isArray(events)) throw new Error('audit_events_invalid')
  const calls = events.filter((event) => event.event === 'provider_call')
  const attempts = events.filter((event) => event.event === 'provider_attempt')
  if (report.telemetry?.calls !== calls.length) throw new Error('telemetry_call_mismatch')
  if (calls.length !== attempts.length) throw new Error('provider_attempt_mismatch')
  for (const call of calls) {
    const matching = attempts.find(
      (attempt) => attempt.action === call.action && attempt.attempt === call.attempt
    )
    if (!matching) throw new Error('provider_attempt_mismatch')
  }
  const allowlist = new Set((report.worktree.allowlist ?? []).map((entry) => String(entry).replace(/^\.\/?/, '').replace(/\/+$/, '')))
  const isAllowedPath = (value) => {
    const path = String(value).replace(/^\.\/?/, '').replace(/\/+$/, '')
    return [...allowlist].some((entry) => path === entry || path.startsWith(`${entry}/`))
  }
  for (const path of report.worktree.changed_paths) {
    if (!isAllowedPath(path)) {
      throw new Error('worktree_allowlist_violation')
    }
  }
  if (report.worktree.push === true || report.worktree.remote_merge === true) {
    throw new Error('push_forbidden')
  }
  if (report.scope.production_writes === true) throw new Error('production_write_forbidden')
  return report
}

export function reportFingerprint(report) {
  return createHash('sha256').update(JSON.stringify(report)).digest('hex')
}

export function leaseBindingFingerprint(lease, report, worktree) {
  return createHash('sha256')
    .update(JSON.stringify({
      lease_id: lease.leaseId ?? lease.lease_id,
      fencing_generation: lease.fencing_generation ?? lease.fencingGeneration,
      allowlist_sha256: lease.allowlist_sha256 ?? lease.allowlistSha256,
      worktree_path: worktree.worktree_path ?? worktree.path,
      worktree_branch: worktree.worktree_branch ?? worktree.branch,
      base_HEAD: worktree.base_HEAD,
      report_hash: reportFingerprint(report),
    }))
    .digest('hex')
}

export function toL2DRow(report, taskId, lease, worktree) {
  const validated = validateL2DReport(report)
  const leaseId = lease.leaseId ?? lease.lease_id
  const fencingGeneration = lease.fencing_generation ?? lease.fencingGeneration
  if (!leaseId || fencingGeneration === undefined) throw new Error('lease_binding_incomplete')
  const worktreePath = worktree.worktree_path ?? worktree.path
  const worktreeBranch = worktree.worktree_branch ?? worktree.branch
  if (!worktreePath || !worktreeBranch) throw new Error('worktree_pin_incomplete')
  const reportHash = reportFingerprint(validated)
  const bindingHash = leaseBindingFingerprint(lease, validated, worktree)
  return {
    task_id: taskId,
    run_id: validated.run_id,
    report_schema: validated.schema,
    real_provider: validated.real_provider ? 1 : 0,
    provider: validated.provider?.provider ?? null,
    model: validated.provider?.model ?? null,
    http_status: validated.provider?.http_status ?? null,
    telemetry_json: JSON.stringify(validated.telemetry ?? {}),
    audit_json: JSON.stringify(validated.audit?.events ?? []),
    audit_digest: createHash('sha256').update(JSON.stringify(validated.audit?.events ?? [])).digest('hex'),
    worktree_json: JSON.stringify(validated.worktree ?? {}),
    allowlist_sha256: validated.worktree.allowlist_sha256,
    changed_paths_json: JSON.stringify(validated.worktree.changed_paths ?? []),
    base_HEAD: validated.worktree.base_HEAD,
    lease_id: leaseId,
    fencing_generation: fencingGeneration,
    report_hash: reportHash,
    lease_binding_hash: bindingHash,
    worktree_path: worktreePath,
    worktree_branch: worktreeBranch,
    local_merge: validated.worktree.local_merge === true ? 1 : 0,
    push: validated.worktree.push === true ? 1 : 0,
    remote_merge: validated.worktree.remote_merge === true ? 1 : 0,
    production_writes: validated.scope.production_writes === true ? 1 : 0,
    dry_run: validated.dry_run === true ? 1 : 0,
    writes_disabled: validated.writes_disabled === true ? 1 : 0,
    created_at: new Date().toISOString(),
  }
}

export function fromL2DRow(row) {
  const worktree = JSON.parse(row.worktree_json)
  assertNoLegacyKeys(worktree, 'worktree')
  for (const key of Object.keys(worktree)) {
    if (!WORKTREE_FIELDS.has(key)) throw new Error(`strict_worktree_field_rejected:${key}`)
  }
  const scope = { production_writes: Boolean(row.production_writes) }
  assertNoLegacyKeys(scope, 'scope')
  if (Object.keys(scope).some((key) => !SCOPE_FIELDS.has(key))) throw new Error('strict_scope_field_rejected')
  const provider = row.provider || row.model
    ? { provider: row.provider ?? null, model: row.model ?? null, http_status: row.http_status ?? null }
    : null
  if (provider) {
    for (const key of Object.keys(provider)) {
      if (!PROVIDER_FIELDS.has(key)) throw new Error(`strict_provider_field_rejected:${key}`)
    }
  }
  return {
    task_id: row.task_id,
    run_id: row.run_id,
    schema: row.report_schema,
    real_provider: Boolean(row.real_provider),
    provider,
    telemetry: JSON.parse(row.telemetry_json),
    audit: { events: JSON.parse(row.audit_json ?? '[]') },
    worktree: {
      isolation: worktree.isolation,
      allowlist: worktree.allowlist,
      allowlist_sha256: row.allowlist_sha256,
      changed_paths: JSON.parse(row.changed_paths_json),
      base_HEAD: row.base_HEAD,
      local_merge: Boolean(row.local_merge),
      push: Boolean(row.push),
      remote_merge: Boolean(row.remote_merge),
      worktree_path: row.worktree_path,
      worktree_branch: row.worktree_branch,
    },
    scope,
    dry_run: Boolean(row.dry_run),
    writes_disabled: Boolean(row.writes_disabled),
  }
}

export function createL2DReportsStore(db) {
  const insert = db.prepare(`
    INSERT INTO l2d_run_reports (
      task_id, run_id, report_schema, real_provider, provider, model, http_status,
      telemetry_json, audit_json, audit_digest, worktree_json, allowlist_sha256,
      changed_paths_json, base_HEAD, lease_id, fencing_generation, report_hash,
      lease_binding_hash, worktree_path, worktree_branch, local_merge, push,
      remote_merge, production_writes, dry_run, writes_disabled, created_at
    ) VALUES (
      @task_id, @run_id, @report_schema, @real_provider, @provider, @model, @http_status,
      @telemetry_json, @audit_json, @audit_digest, @worktree_json, @allowlist_sha256,
      @changed_paths_json, @base_HEAD, @lease_id, @fencing_generation, @report_hash,
      @lease_binding_hash, @worktree_path, @worktree_branch, @local_merge, @push,
      @remote_merge, @production_writes, @dry_run, @writes_disabled, @created_at
    )
    ON CONFLICT(task_id, run_id) DO NOTHING
  `)
  const select = db.prepare('SELECT * FROM l2d_run_reports WHERE task_id = ? AND run_id = ?')
  const sameBinding = (stored, row) => (
    stored.report_hash === row.report_hash
    && stored.lease_id === row.lease_id
    && stored.fencing_generation === row.fencing_generation
    && stored.lease_binding_hash === row.lease_binding_hash
    && stored.worktree_path === row.worktree_path
    && stored.worktree_branch === row.worktree_branch
    && stored.base_HEAD === row.base_HEAD
  )
  return {
    insertL2DReport(report, taskId, lease, worktree) {
      const row = toL2DRow(report, taskId, lease, worktree)
      const info = insert.run(row)
      if (info.changes === 1) return { ...select.get(taskId, row.run_id), lease_id: lease.leaseId ?? lease.lease_id }
      const stored = select.get(taskId, row.run_id)
      if (!stored || !sameBinding(stored, row)) throw new Error('idempotency_conflict')
      return { ...stored, lease_id: lease.leaseId ?? lease.lease_id }
    },
    getL2DReport(taskId, runId) {
      return select.get(taskId, runId) ?? null
    },
  }
}

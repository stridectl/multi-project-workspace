// Proposed L2D v2.1 strict-read test: legacy camelCase is rejected, not spread.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fromL2DRow } from '../src/db/l2dReports.js'

const row = (worktreeJson) => ({
  task_id: 1,
  run_id: 'run-1',
  report_schema: 'unified-workspace-run-report/v2-real',
  real_provider: 1,
  provider: 'openrouter',
  model: 'openrouter/free',
  http_status: 200,
  telemetry_json: '{"calls":1}',
  audit_json: '[]',
  worktree_json: worktreeJson,
  allowlist_sha256: 'sha256:test',
  changed_paths_json: '["docs/marker.txt"]',
  base_HEAD: 'base1',
  lease_id: 'lease-1',
  fencing_generation: 7,
  report_hash: 'hash',
  lease_binding_hash: 'binding',
  worktree_path: '/repo/wt',
  worktree_branch: 'l2d/run-1',
  local_merge: 1,
  push: 0,
  remote_merge: 0,
  production_writes: 0,
  dry_run: 0,
  writes_disabled: 0,
})

test('legacy camelCase inside worktree_json is rejected', () => {
  assert.throws(
    () => fromL2DRow(row(JSON.stringify({ allowlist: ['docs'], allowlistSha256: 'x' }))),
    /legacy_camel_case_rejected/
  )
})

test('strict canonical worktree fields are accepted', () => {
  const mapped = fromL2DRow(row(JSON.stringify({
    isolation: 'isolated-synthetic',
    allowlist: ['docs'],
    base_HEAD: 'base1',
    local_merge: true,
    push: false,
    remote_merge: false,
  })))
  assert.equal(mapped.worktree.allowlist_sha256, 'sha256:test')
  assert.deepEqual(mapped.worktree.changed_paths, ['docs/marker.txt'])
})

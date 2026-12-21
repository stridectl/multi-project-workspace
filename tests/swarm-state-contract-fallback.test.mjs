import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveUserSpaceStateContract } from '../scripts/swarm-state-contract-fallback.mjs'

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'swarm-state-contract-fallback-'))
  const stateRoot = join(base, 'state')
  const workspaceRoot = join(base, 'workspace')
  mkdirSync(join(stateRoot, 'active'), { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  return { base, stateRoot, workspaceRoot }
}

test('user-space fallback rejects a missing V2 marker', (t) => {
  const fx = fixture()
  t.after(() => rmSync(fx.base, { recursive: true, force: true }))
  assert.throws(
    () => resolveUserSpaceStateContract(fx),
    /state_contract_v2_marker_unavailable/
  )
})

test('user-space fallback rejects malformed or non-Gen-2 markers', (t) => {
  const fx = fixture()
  t.after(() => rmSync(fx.base, { recursive: true, force: true }))
  writeFileSync(join(fx.stateRoot, 'active', '.migration-cutover-v2.json'), JSON.stringify({
    schema_version: '1.0.0',
    generation: 1,
    operation_id: 'not-an-id',
  }))
  assert.throws(
    () => resolveUserSpaceStateContract(fx),
    /state_contract_v2_marker_invalid/
  )
})

test('user-space fallback rejects a partial explicit evidence-root override', (t) => {
  const fx = fixture()
  t.after(() => rmSync(fx.base, { recursive: true, force: true }))
  writeFileSync(join(fx.stateRoot, 'active', '.migration-cutover-v2.json'), JSON.stringify({
    schema_version: '2.0.0',
    generation: 2,
    operation_id: '18abb305-2f62-45ec-9d98-07d460327b91',
    parent_operation_id: 'bd39ee85-b47c-47d5-9a1d-08ff5dba628c',
    parent_manifest_digest: 'a'.repeat(64),
    manifest_digest: 'b'.repeat(64),
  }))
  assert.throws(
    () => resolveUserSpaceStateContract({
      ...fx,
      env: { SWARM_MIGRATION_MANIFEST_ROOT: join(fx.base, 'manifest') },
    }),
    /state_contract_evidence_roots_incomplete/
  )
})

test('user-space fallback fails closed when discovered migration evidence is absent', (t) => {
  const fx = fixture()
  t.after(() => rmSync(fx.base, { recursive: true, force: true }))
  writeFileSync(join(fx.stateRoot, 'active', '.migration-cutover-v2.json'), JSON.stringify({
    schema_version: '2.0.0',
    generation: 2,
    operation_id: '18abb305-2f62-45ec-9d98-07d460327b91',
    parent_operation_id: 'bd39ee85-b47c-47d5-9a1d-08ff5dba628c',
    parent_manifest_digest: 'a'.repeat(64),
    manifest_digest: 'b'.repeat(64),
  }))
  assert.throws(
    () => resolveUserSpaceStateContract(fx),
    /state_contract_migration_evidence_invalid/
  )
})

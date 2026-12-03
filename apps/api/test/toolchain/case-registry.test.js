import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWorkItem } from '../../src/toolchain/dispatch/case-task-lifecycle.js'
import {
  canonicalCasesDir,
  writeCase,
  readCase,
  readCases,
  recordOptionFinding,
  selectBestOptionAndPromote
} from '../../src/toolchain/dispatch/case-registry.js'

test('case registry stores multi-option cases, records sandbox findings, and promotes best passing option', () => {
  const dir = mkdtempSync(join(tmpdir(), 'case-reg-'))
  try {
    let kase = createWorkItem({
      id: 'case-opencode-nvidia',
      title: 'Recover OpenCode NVIDIA sibling',
      options: [
        { id: 'try-faster-nim', label: 'Switch to faster NIM model' },
        { id: 'keep-parked', label: 'Keep parked under #176' }
      ]
    })
    kase = writeCase(dir, kase)
    assert.strictEqual(readCases(dir).length, 1)

    assert.throws(() => selectBestOptionAndPromote(kase), /no_passing_option_finding/)

    kase = recordOptionFinding(kase, { optionId: 'try-faster-nim', ok: false, score: 0, latencyMs: 35000, sandboxType: 'sandbox', notes: 'rc=124 timeout' })
    kase = recordOptionFinding(kase, { optionId: 'keep-parked', ok: true, score: 80, latencyMs: 5, sandboxType: 'temp', notes: 'zero burn, tracked in #176' })
    kase = writeCase(dir, kase)

    const loaded = readCase(dir, 'case-opencode-nvidia')
    assert.throws(() => selectBestOptionAndPromote(loaded), /case_promotion_authority_required/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#231: file registry delegates promotion to the governed promoter only', () => {
  const kase = createWorkItem({
    id: 'case-authority-check',
    title: 'Promotion authority belongs to the governed store',
    options: [{ id: 'keep', label: 'Keep parked' }]
  })
  const withFindings = recordOptionFinding(kase, { optionId: 'keep', ok: true, score: 50, sandboxType: 'temp' })
  let call = null
  const promoted = selectBestOptionAndPromote(withFindings, {
    promote: (record, optionId, meta) => {
      call = { record, optionId, meta }
      return { kind: 'task', id: record.id, selectedOption: optionId }
    }
  })
  assert.equal(promoted.kind, 'task')
  assert.equal(call.optionId, 'keep')
  assert.match(call.meta.reason, /^best_sandbox_finding:score=50,sandbox=temp$/)
})

test('#231: canonical cases directory comes from the single state-root contract', () => {
  assert.equal(canonicalCasesDir({ SWARM_STATE_DIR: '/custom/state' }), join('/custom/state', 'queue', 'cases'))
})

test('#235: case-registry stores records in SQLite and fails closed on legacy .json case files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'case-reg-legacy-'))
  try {
    writeFileSync(join(dir, 'legacy-case.json'), JSON.stringify({ id: 'legacy-case', title: 'Old JSON' }), 'utf8')
    assert.throws(() => readCases(dir), /legacy_json_case_files_unsupported/)
    assert.throws(() => readCase(dir, 'legacy-case'), /legacy_json_case_files_unsupported/)
    assert.throws(() => writeCase(dir, { id: 'new-case', title: 'New' }), /legacy_json_case_files_unsupported/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SWARM-C-005: promotion authority contract, finalized-case guard, orphaned findings, and id guard', async () => {
  const { PROMOTION_AUTHORITY } = await import('../../src/toolchain/dispatch/case-registry.js')
  assert.deepEqual(PROMOTION_AUTHORITY, { authority: 'db/cases.js', grants_execution_authority: false })

  const dir = mkdtempSync(join(tmpdir(), 'case-reg-guard-'))
  try {
    assert.throws(() => writeCase(dir, { title: 'No ID' }), /case_record_id_required/)

    const finalized = {
      id: 'case-done',
      state: 'closed',
      options: [{ id: 'opt-a' }],
      findings: { 'opt-a': { optionId: 'opt-a', ok: true, score: 100, sandboxType: 'temp' } }
    }
    assert.throws(
      () => selectBestOptionAndPromote(finalized, { promote: () => ({ ok: true }) }),
      /case_already_finalized:case-done:closed/
    )

    const orphaned = {
      id: 'case-orphan',
      state: 'open',
      options: [{ id: 'opt-live' }],
      findings: {
        'opt-removed': { optionId: 'opt-removed', ok: true, score: 999, sandboxType: 'temp' },
        'opt-live': { optionId: 'opt-live', ok: true, score: 50, sandboxType: 'temp' }
      }
    }
    let capturedMeta = null
    const winner = selectBestOptionAndPromote(orphaned, {
      promote: (_rec, optId, meta) => {
        capturedMeta = meta
        return optId
      }
    })
    assert.equal(winner, 'opt-live')
    assert.equal(capturedMeta.authority, 'db/cases.js')
    assert.equal(capturedMeta.grantsExecutionAuthority, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('case-registry reads are strictly read-only and do not create missing tables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'case-reg-readonly-'))
  const dbPath = join(dir, 'cases.sqlite')
  try {
    const db = new DatabaseSync(dbPath)
    db.close()
    assert.deepEqual(readCases(dir), [])
    assert.equal(readCase(dir, 'missing'), null)
    const verify = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const table = verify.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='case_registry_records'").get()
      assert.equal(table, undefined)
    } finally {
      verify.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

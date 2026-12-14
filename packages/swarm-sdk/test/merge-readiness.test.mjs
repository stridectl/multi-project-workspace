import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyBranchReadiness,
  collectMergeReadiness,
  recordMergeReadinessCheck
} from '../src/merge-readiness.mjs'

test('classifyBranchReadiness enforces fail-closed precedence', () => {
  assert.equal(classifyBranchReadiness({ dirty: true, selfCheck: 'passed', reviewVerdict: 'approved', ahead: 1 }), 'dirty')
  assert.equal(classifyBranchReadiness({ dirty: false, selfCheck: 'failed', reviewVerdict: 'approved', ahead: 1 }), 'blocked')
  assert.equal(classifyBranchReadiness({ dirty: false, selfCheck: 'passed', reviewVerdict: 'blocked', ahead: 1 }), 'blocked')
  assert.equal(classifyBranchReadiness({ dirty: false, selfCheck: 'passed', reviewVerdict: 'approved', ahead: 1 }), 'merge_ready')
  assert.equal(classifyBranchReadiness({ dirty: false, selfCheck: 'unverified', reviewVerdict: 'unreviewed', ahead: 2 }), 'needs_review')
  assert.equal(classifyBranchReadiness({ dirty: false, selfCheck: 'unverified', reviewVerdict: 'unreviewed', ahead: 0 }), 'up_to_date')
})

test('recordMergeReadinessCheck persists and collectMergeReadiness returns structured counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mpw-mr-'))
  try {
    const rec = recordMergeReadinessCheck(dir, {
      repo: 'demo',
      branch: 'feat/x',
      head: 'abc123456789',
      selfCheck: 'passed',
      reviewVerdict: 'approved'
    })
    assert.equal(rec.selfCheck, 'passed')
    assert.equal(rec.reviewVerdict, 'approved')
    const snap = collectMergeReadiness({ workspaceRoot: dir, stateRoot: dir, bypassCache: true })
    assert.equal(snap.counts.total, 0)
    assert.deepEqual(snap.branches, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

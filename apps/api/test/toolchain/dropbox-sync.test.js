import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WRITE_LEASE_FILENAME,
  acquireDropboxWriteLease,
  readDropboxState,
  releaseDropboxWriteLease,
  writeDropboxSyncNote
} from '../../src/toolchain/dispatch/dropbox-sync.js'

function setupMockDropbox() {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-dropbox-sync-'))
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ revision: 71, state: 'idle', active_case: null }), 'utf8')
  writeFileSync(join(dir, 'inbox-for-agent.md'), '- **Based-On-Revision:** `71`\n- **Status:** `IDLE`\n- **Selected Slice:** `NONE`\n', 'utf8')
  return dir
}

test('readDropboxState reads revision, inbox metadata, and recent sync notes without mutating', () => {
  const dir = setupMockDropbox()
  try {
    const state = readDropboxState({ dropboxDir: dir })
    assert.equal(state.ok, true)
    assert.equal(state.revision, 71)
    assert.equal(state.inbox.status, 'IDLE')
    assert.equal(state.inbox.selectedSlice, 'NONE')
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exclusive write lease prevents 2 LLMs from writing at the same time and reclaims expired leases', () => {
  const dir = setupMockDropbox()
  try {
    const now = 1_700_000_000_000
    const lease1 = acquireDropboxWriteLease({ dropboxDir: dir, holder: 'llm-a', runId: 'run-a', ttlMs: 60_000, nowMs: now })
    assert.equal(lease1.ok, true)

    // Second LLM attempting to write concurrently is blocked with retryAfterMs
    const lease2 = acquireDropboxWriteLease({ dropboxDir: dir, holder: 'llm-b', runId: 'run-b', ttlMs: 60_000, nowMs: now + 10_000 })
    assert.equal(lease2.ok, false)
    assert.equal(lease2.reason, 'lease_held_by_other')
    assert.equal(lease2.holder, 'llm-a')
    assert.ok(lease2.retryAfterMs >= 49_000)

    // Wrong owner cannot release llm-a's lease
    const badRelease = releaseDropboxWriteLease({ dropboxDir: dir, runId: 'run-b' })
    assert.equal(badRelease.ok, false)

    // After TTL expires, llm-b can reclaim the stale lease
    const lease3 = acquireDropboxWriteLease({ dropboxDir: dir, holder: 'llm-b', runId: 'run-b', ttlMs: 60_000, nowMs: now + 70_000 })
    assert.equal(lease3.ok, true)
    assert.equal(lease3.lease.holder, 'llm-b')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeDropboxSyncNote skips NO_UPDATE (Rule 7) and writes revision-fenced note with lease release', () => {
  const dir = setupMockDropbox()
  try {
    const skipped = writeDropboxSyncNote({ dropboxDir: dir, agent: 'opencode', disposition: 'NO_UPDATE' })
    assert.equal(skipped.ok, true)
    assert.equal(skipped.skipped, true)

    const written = writeDropboxSyncNote({
      dropboxDir: dir,
      agent: 'opencode',
      role: 'reviewer',
      disposition: 'UPDATE',
      body: 'Verified all tests green.',
      nowMs: 1_700_000_000_000
    })
    assert.equal(written.ok, true)
    assert.equal(written.skipped, false)
    assert.equal(written.revision, 71)
    assert.match(readFileSync(written.path, 'utf8'), /Based-On-Revision:\*\* `71`/)
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

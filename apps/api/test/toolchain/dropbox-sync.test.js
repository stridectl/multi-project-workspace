import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WRITE_LEASE_FILENAME,
  acquireDropboxWriteLease,
  readDropboxState,
  releaseDropboxWriteLease,
  updateDropboxStatusTick,
  writeDropboxSyncNote
} from '../../src/toolchain/dispatch/dropbox-sync.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const DROPBOX_CLI = join(REPO, 'scripts', 'swarm-dropbox-sync.mjs')
const TICK_WRAPPER = process.env.SWARM_TICK_WRAPPER || resolve(REPO, '..', 'entry', 'swarm-tick-notify')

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

test('readDropboxState prioritizes valid status.handoff_revision (72 > inbox 71) and fails safely on invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dropbox-sync-handoff-rev-'))
  try {
    writeFileSync(join(dir, 'inbox-for-agent.md'), '- **Based-On-Revision:** `71`\n', 'utf8')
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ handoff_revision: 72, state: 'active' }), 'utf8')

    const state = readDropboxState({ dropboxDir: dir })
    assert.equal(state.ok, true)
    assert.equal(state.revision, 72)
    assert.equal(state.statusSummary.revision, null)
    assert.equal(state.statusSummary.handoffRevision, 72)
    assert.equal(state.statusSummary.resolvedRevision, 72)

    const written = writeDropboxSyncNote({
      dropboxDir: dir,
      agent: 'antigravity',
      body: 'Regression check for handoff_revision 72',
      apply: true,
      runId: 'test-handoff-72'
    })
    assert.equal(written.ok, true)
    assert.equal(written.revision, 72)
    assert.match(readFileSync(written.path, 'utf8'), /Based-On-Revision:\*\* `72`/)

    // Invalid handoff_revision values are rejected without coercion or exception; fallback to legacy revision -> inbox -> null
    for (const bad of [null, '72', -1, 1.5, {}, true]) {
      writeFileSync(join(dir, 'status.json'), JSON.stringify({ handoff_revision: bad, revision: 70 }), 'utf8')
      const fallbackLegacy = readDropboxState({ dropboxDir: dir })
      assert.equal(fallbackLegacy.revision, 70)
      assert.equal(fallbackLegacy.statusSummary.handoffRevision, null)
      assert.equal(fallbackLegacy.statusSummary.revision, 70)
      assert.equal(fallbackLegacy.statusSummary.resolvedRevision, 70)

      writeFileSync(join(dir, 'status.json'), JSON.stringify({ handoff_revision: bad }), 'utf8')
      const fallbackInbox = readDropboxState({ dropboxDir: dir })
      assert.equal(fallbackInbox.revision, 71)
      assert.equal(fallbackInbox.statusSummary.handoffRevision, null)
      assert.equal(fallbackInbox.statusSummary.resolvedRevision, 71)
    }

    // Missing inbox + invalid handoff_revision -> null
    writeFileSync(join(dir, 'inbox-for-agent.md'), 'No revision header\n', 'utf8')
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ handoff_revision: 'bad' }), 'utf8')
    const noRev = readDropboxState({ dropboxDir: dir })
    assert.equal(noRev.revision, null)
    assert.equal(noRev.statusSummary.handoffRevision, null)
    assert.equal(noRev.statusSummary.resolvedRevision, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('releaseDropboxWriteLease enforces strict runId ownership even on corrupt or missing runId lease files', () => {
  const dir = setupMockDropbox()
  try {
    const leasePath = join(dir, WRITE_LEASE_FILENAME)
    writeFileSync(leasePath, JSON.stringify({ holder: 'other' }), 'utf8')
    const resMissingId = releaseDropboxWriteLease({ dropboxDir: dir, runId: 'my-run' })
    assert.equal(resMissingId.ok, false)
    assert.equal(resMissingId.reason, 'lease_owned_by_other')
    assert.equal(existsSync(leasePath), true)

    writeFileSync(leasePath, '{not-json', 'utf8')
    const resCorrupt = releaseDropboxWriteLease({ dropboxDir: dir, runId: 'my-run' })
    assert.equal(resCorrupt.ok, false)
    assert.equal(existsSync(leasePath), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('updateDropboxStatusTick enforces lease contention, stale-lease recovery, monotonic revision, atomic 0600 write, and fail-closed validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-dropbox-status-tick-'))
  try {
    const statusPath = join(dir, 'status.json')
    const now = 1_700_000_000_000
    writeFileSync(join(dir, 'inbox-for-agent.md'), '- **Based-On-Revision:** `75`\n', 'utf8')
    writeFileSync(statusPath, JSON.stringify({ handoff_revision: 72, revision: 70, state: 'active' }), 'utf8')

    // 1. Live lease contention blocks write without clobbering status.json
    const held = acquireDropboxWriteLease({ dropboxDir: dir, holder: 'other-writer', runId: 'other-1', ttlMs: 60_000, nowMs: now })
    assert.equal(held.ok, true)
    const blocked = updateDropboxStatusTick({
      dropboxDir: dir,
      statusPath,
      summary: { line: 'tick 1', title: 'OK', body: 'done' },
      nowMs: now + 5000
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'lease_held_by_other')
    assert.equal(JSON.parse(readFileSync(statusPath, 'utf8')).handoff_revision, 72)

    // 2. Stale lease expiry allows recovery; next revision uses max(72, 70, 75) + 1 = 76; mode 0600; no leftover tmp; lease released
    const updated = updateDropboxStatusTick({
      dropboxDir: dir,
      statusPath,
      summary: { line: 'tick 2', title: 'Swarm OK', body: '1 tick' },
      nowMs: now + 70_000
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.previousRevision, 75)
    assert.equal(updated.revision, 76)
    const saved = JSON.parse(readFileSync(statusPath, 'utf8'))
    assert.equal(saved.handoff_revision, 76)
    assert.equal(saved.last_swarm_tick.summary, 'tick 2')
    assert.equal(statSync(statusPath).mode & 0o777, 0o600)
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)
    assert.equal(readdirSync(dir).some((f) => f.endsWith('.tmp')), false)

    // 3. Fail closed on malformed JSON or missing revision (never overwrites)
    writeFileSync(statusPath, '{corrupt', 'utf8')
    const badJson = updateDropboxStatusTick({ dropboxDir: dir, statusPath, summary: { line: 'x' }, nowMs: now + 80_000 })
    assert.equal(badJson.ok, false)
    assert.equal(badJson.reason, 'status_file_malformed')
    assert.equal(readFileSync(statusPath, 'utf8'), '{corrupt')
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)

    writeFileSync(join(dir, 'inbox-for-agent.md'), 'no revision\n', 'utf8')
    writeFileSync(statusPath, JSON.stringify({ state: 'idle' }), 'utf8')
    const missingRev = updateDropboxStatusTick({ dropboxDir: dir, statusPath, summary: { line: 'x' }, nowMs: now + 90_000 })
    assert.equal(missingRev.ok, false)
    assert.equal(missingRev.reason, 'status_revision_missing')
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)

    // 4. Reject statusPath outside the leased dropboxDir
    const otherDir = mkdtempSync(join(tmpdir(), 'swarm-dropbox-other-'))
    try {
      const outsideStatus = join(otherDir, 'status.json')
      writeFileSync(outsideStatus, JSON.stringify({ handoff_revision: 10 }), 'utf8')
      const outsideRes = updateDropboxStatusTick({
        dropboxDir: dir,
        statusPath: outsideStatus,
        summary: { line: 'outside' },
        nowMs: now + 95_000
      })
      assert.equal(outsideRes.ok, false)
      assert.equal(outsideRes.reason, 'status_file_outside_leased_dir')
      assert.equal(JSON.parse(readFileSync(outsideStatus, 'utf8')).handoff_revision, 10)
      assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)
    } finally {
      rmSync(otherDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-dropbox-sync.mjs --update-status-tick rejects ambiguous/malformed args, fails nonzero on contention, and updates atomically', () => {
  const dir = setupMockDropbox()
  try {
    const statusPath = join(dir, 'status.json')

    const ambig = spawnSync(process.execPath, [
      DROPBOX_CLI, '--write', '--update-status-tick', '--dir', dir, '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(ambig.status, 2)
    assert.equal(JSON.parse(ambig.stdout).reason, 'ambiguous_mode_flags')

    const malformed = spawnSync(process.execPath, [
      DROPBOX_CLI, '--update-status-tick', '--summary-json', '{bad', '--dir', dir, '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(malformed.status, 2)
    assert.equal(JSON.parse(malformed.stdout).reason, 'summary_json_malformed')

    const held = acquireDropboxWriteLease({ dropboxDir: dir, holder: 'external', runId: 'ext-1', ttlMs: 60_000 })
    assert.equal(held.ok, true)
    const contended = spawnSync(process.execPath, [
      DROPBOX_CLI, '--update-status-tick', '--summary-json', JSON.stringify({ line: 'blocked' }),
      '--dir', dir, '--status-file', statusPath, '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(contended.status, 2)
    assert.equal(JSON.parse(contended.stdout).reason, 'lease_held_by_other')
    releaseDropboxWriteLease({ dropboxDir: dir, runId: 'ext-1' })

    const okRes = spawnSync(process.execPath, [
      DROPBOX_CLI, '--update-status-tick', '--summary-json', JSON.stringify({ line: 'cli ok', title: 'OK', body: '1 tick' }),
      '--dir', dir, '--status-file', statusPath, '--json'
    ], { cwd: REPO, encoding: 'utf8' })
    assert.equal(okRes.status, 0, okRes.stderr)
    const out = JSON.parse(okRes.stdout)
    assert.equal(out.ok, true)
    assert.equal(out.revision, 72)
    assert.equal(JSON.parse(readFileSync(statusPath, 'utf8')).handoff_revision, 72)
    assert.equal(existsSync(join(dir, WRITE_LEASE_FILENAME)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('swarm-tick-notify wrapper uses governed Dropbox CLI in isolated temp dirs and surfaces contention without losing swarm RC', (t) => {
  if (!existsSync(TICK_WRAPPER)) {
    t.skip(`External wrapper not present at ${TICK_WRAPPER}`)
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'swarm-tick-wrapper-dropbox-'))
  try {
    const stateDir = join(dir, 'overnight')
    const dropboxDir = join(dir, 'dropbox')
    const statusPath = join(dropboxDir, 'status.json')
    const lockFile = join(dir, 'overnight.lock')
    const stubSwarm = join(dir, 'stub-swarm')

    // Isolated mock Dropbox
    writeFileSync(join(dir, 'placeholder'), '')
    rmSync(join(dir, 'placeholder'))
    const mockDir = setupMockDropbox()
    const isolatedStatus = join(mockDir, 'status.json')

    // Stub swarm executable that emits a non-idle JSON tick and exits 0
    writeFileSync(stubSwarm, `#!/usr/bin/env bash
printf '{"ticks":[{"taskId":"T-STUB","status":"done","selectedPool":"local"}],"ticksExecuted":1,"elapsedMs":1000,"stopReason":"done"}\n'
exit 0
`, 'utf8')
    chmodSync(stubSwarm, 0o755)

    const baseEnv = {
      ...process.env,
      SWARM_STATE_DIR: dir,
      SWARM_OVERNIGHT_STATE_DIR: stateDir,
      SWARM_OVERNIGHT_LOCK_FILE: lockFile,
      SWARM_OVERNIGHT_BIN: stubSwarm,
      SWARM_DROPBOX_DIR: mockDir,
      SWARM_DROPBOX_STATUS_FILE: isolatedStatus,
      SWARM_DROPBOX_SYNC_BIN: DROPBOX_CLI
    }

    // 1. Happy path: updates isolated status.json atomically via governed CLI
    const run1 = spawnSync('bash', [TICK_WRAPPER], { env: baseEnv, encoding: 'utf8' })
    assert.equal(run1.status, 0, run1.stderr)
    assert.equal(JSON.parse(readFileSync(isolatedStatus, 'utf8')).handoff_revision, 72)
    assert.equal(existsSync(join(mockDir, WRITE_LEASE_FILENAME)), false)

    // 2. Lease contention: logs dropbox_status_sync_failed, does NOT clobber status.json, preserves RC=0
    const held = acquireDropboxWriteLease({ dropboxDir: mockDir, holder: 'other-agent', runId: 'hold-1', ttlMs: 60_000 })
    assert.equal(held.ok, true)
    const run2 = spawnSync('bash', [TICK_WRAPPER], { env: baseEnv, encoding: 'utf8' })
    assert.equal(run2.status, 0, run2.stderr)
    assert.equal(JSON.parse(readFileSync(isolatedStatus, 'utf8')).handoff_revision, 72)
    const cronLog = readFileSync(join(stateDir, 'cron.log'), 'utf8')
    assert.match(cronLog, /dropbox_status_sync_failed/)
    releaseDropboxWriteLease({ dropboxDir: mockDir, runId: 'hold-1' })

    rmSync(mockDir, { recursive: true, force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

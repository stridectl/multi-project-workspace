import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gracefulStop, reconcileResume, getLifecyclePaths } from '../../../scripts/swarm-lifecycle.mjs'

test('WFL-C-326: gracefulStop arms STOP_SWARM, writes checkpoint, and reconcileResume cleans stale locks', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-lifecycle-'))
  try {
    const paths = getLifecyclePaths(tmpState)
    fs.mkdirSync(paths.overnightDir, { recursive: true })
    // Plant a stale lock with a guaranteed-dead PID
    fs.writeFileSync(paths.lockFiles[0], JSON.stringify({ pid: 999999 }), 'utf8')

    const stopRes = await gracefulStop({
      stateRoot: tmpState,
      drainSec: 0,
      reason: 'test_drain',
    })

    assert.equal(stopRes.ok, true)
    assert.equal(stopRes.drainedCleanly, true)
    assert.equal(fs.existsSync(paths.stopFile), true)
    assert.equal(fs.existsSync(paths.checkpointFile), true)
    assert.deepEqual(stopRes.staleLocksAtStop, ['relay-lock.json'])

    const resumeRes = reconcileResume({ stateRoot: tmpState })
    assert.equal(resumeRes.ok, true)
    assert.equal(resumeRes.hadStopFile, true)
    assert.equal(resumeRes.resumedMode, 'checkpoint')
    assert.equal(fs.existsSync(paths.stopFile), false)
    assert.deepEqual(resumeRes.cleanedLocks, ['relay-lock.json'])
    assert.equal(fs.existsSync(paths.lockFiles[0]), false)

    // Fresh-start reconciliation works even without STOP_SWARM
    const freshRes = reconcileResume({ stateRoot: tmpState, fresh: true })
    assert.equal(freshRes.ok, true)
    assert.equal(freshRes.resumedMode, 'fresh')
    assert.equal(freshRes.reconciled, true)
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true })
  }
})

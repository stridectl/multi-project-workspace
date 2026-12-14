import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import {
  ORCHESTRATOR_LOCK_SCHEMA,
  DEFAULT_ORCHESTRATOR_LOCK_TTL_MS,
  DEFAULT_ORCHESTRATOR_RESOURCE,
  orchestratorLockPath,
  readOrchestratorLock,
  acquireOrchestratorLock,
  releaseOrchestratorLock,
  renewOrchestratorLock,
  reclaimExpiredOrchestratorLock
} from '../scripts/swarm-orchestrator-lock.mjs'
import * as Resolver from '../scripts/swarm-state-dual-resolver.mjs'
import { executeC1Rebase } from '../scripts/swarm-state-c1-rebase.mjs'

const T0 = Date.parse('2026-12-09T00:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const ENV_KEYS = [
  'SWARM_STATE_LAYOUT', 'SWARM_STATE_DIR', 'SWARM_STATE_ROOT',
  'SWARM_MIGRATION_MANIFEST_ROOT', 'SWARM_MIGRATION_WITNESS_ROOT', 'SWARM_MIGRATION_GENERATION'
]

function useEnv(t, vars = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) process.env[k] = v
  }
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
}

function legacyEnv(t) {
  useEnv(t, { SWARM_STATE_LAYOUT: 'legacy' })
}

function tmpDir(t, prefix = 'orchestrator-lock-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const killAlive = () => {}
function killWithCode(code) {
  return () => {
    const err = new Error(code)
    err.code = code
    throw err
  }
}
const killDead = killWithCode('ESRCH')
const killEperm = killWithCode('EPERM')

function baseLock(overrides = {}) {
  return {
    schema: ORCHESTRATOR_LOCK_SCHEMA,
    holder: 'swarm-overnight',
    resource: 'orchestrator',
    runId: 'old-run',
    pid: 4242,
    startedAt: iso(T0 - 7200000),
    expiresAt: iso(T0 - 3600000),
    expiresAtMs: T0 - 3600000,
    generation: 3,
    ...overrides
  }
}

function writeSeed(stateDir, lockOrRaw, resource = 'orchestrator') {
  const path = orchestratorLockPath(stateDir, { resource })
  mkdirSync(dirname(path), { recursive: true })
  const body = typeof lockOrRaw === 'string' ? lockOrRaw : JSON.stringify(lockOrRaw, null, 2) + '\n'
  writeFileSync(path, body)
  return path
}

function acquireArgs(stateDir, overrides = {}) {
  return {
    stateDir,
    runId: 'run-1',
    pid: 111,
    nowMs: T0,
    ttlMs: 60000,
    holder: 'swarm-relay',
    killFn: killAlive,
    ...overrides
  }
}

describe('constants and orchestratorLockPath (legacy layout)', () => {
  test('exports the lock schema, 30-minute TTL, and default resource', () => {
    assert.equal(ORCHESTRATOR_LOCK_SCHEMA, 'orchestrator-lock/v1')
    assert.equal(DEFAULT_ORCHESTRATOR_LOCK_TTL_MS, 30 * 60 * 1000)
    assert.equal(DEFAULT_ORCHESTRATOR_RESOURCE, 'orchestrator')
  })

  test('defaults to <stateDir>/orchestrator.lock.json and honours custom resources', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    assert.equal(orchestratorLockPath(dir), join(dir, 'orchestrator.lock.json'))
    assert.equal(orchestratorLockPath(dir, {}), join(dir, 'orchestrator.lock.json'))
    assert.equal(orchestratorLockPath(dir, { resource: 'orchestrator' }), join(dir, 'orchestrator.lock.json'))
    assert.equal(orchestratorLockPath(dir, { resource: 'queue' }), join(dir, 'queue.lock.json'))
    assert.equal(orchestratorLockPath(dir, { resource: 'quota-ledger' }), join(dir, 'quota-ledger.lock.json'))
    assert.equal(orchestratorLockPath(dir, { resource: 'a.B_c-1' }), join(dir, 'a.B_c-1.lock.json'))
    assert.equal(orchestratorLockPath(dir, { resource: 'queue.json' }), join(dir, 'queue.json.lock.json'))
  })

  test('trims surrounding whitespace in the resource name', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    assert.equal(orchestratorLockPath(dir, { resource: '  queue  ' }), join(dir, 'queue.lock.json'))
  })

  test('legacy paths follow the stateDir argument, not SWARM_STATE_DIR', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    process.env.SWARM_STATE_DIR = join(dir, 'env-root-elsewhere')
    assert.equal(orchestratorLockPath(dir), join(dir, 'orchestrator.lock.json'))
  })

  test('rejects missing resources with resource_required', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    for (const resource of ['', '   ', null]) {
      assert.throws(() => orchestratorLockPath(dir, { resource }), /resource_required/, String(resource))
    }
  })

  test('rejects invalid resource names with resource_name_invalid', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    for (const resource of ['a/b', 'a\\b', 'a b', 'a:b', '../escape', 'a?b', 'a*b']) {
      assert.throws(
        () => orchestratorLockPath(dir, { resource }),
        new RegExp('resource_name_invalid:' + resource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        resource
      )
    }
  })

  test('an invalid SWARM_STATE_LAYOUT propagates out of path resolution', (t) => {
    useEnv(t, { SWARM_STATE_LAYOUT: 'bogus' })
    const dir = tmpDir(t)
    assert.throws(() => orchestratorLockPath(dir), /state_layout_invalid:bogus/)
  })
})

describe('readOrchestratorLock', () => {
  test('returns null when the lock file is missing', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    assert.equal(readOrchestratorLock(join(dir, 'orchestrator.lock.json')), null)
    assert.equal(readOrchestratorLock(orchestratorLockPath(dir)), null)
  })

  test('parses a valid lock document verbatim', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const lock = baseLock({ extraField: 'kept' })
    const path = writeSeed(dir, lock)
    assert.deepEqual(readOrchestratorLock(path), lock)
  })

  test('returns null for corrupt JSON and for the wrong schema', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, 'this is not json\n')
    assert.equal(readOrchestratorLock(path), null)
    writeFileSync(path, JSON.stringify({ schema: 'some-other-lock/v9', runId: 'x' }) + '\n')
    assert.equal(readOrchestratorLock(path), null)
    writeFileSync(path, JSON.stringify({ runId: 'x' }) + '\n')
    assert.equal(readOrchestratorLock(path), null)
  })

  test('returns null for non-object JSON documents', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = join(dir, 'orchestrator.lock.json')
    for (const body of ['null\n', '42\n', '"lock"\n', '[1,2,3]\n', 'true\n']) {
      writeFileSync(path, body)
      assert.equal(readOrchestratorLock(path), null, body.trim())
    }
  })

  test('returns a minimal document that carries only the schema', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, { schema: ORCHESTRATOR_LOCK_SCHEMA })
    assert.deepEqual(readOrchestratorLock(path), { schema: ORCHESTRATOR_LOCK_SCHEMA })
  })

  test('uses an injected readFileSync and passes (path, utf8)', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, 'garbage-on-disk\n')
    const seen = []
    const fake = (p, enc) => {
      seen.push([p, enc])
      return JSON.stringify(baseLock({ runId: 'from-fake-read' }))
    }
    const lock = readOrchestratorLock(path, { readFileSync: fake })
    assert.deepEqual(seen, [[path, 'utf8']])
    assert.equal(lock.runId, 'from-fake-read')
    assert.equal(readOrchestratorLock(path, { readFileSync: () => 'nope' }), null)
  })

  test('propagates errors thrown by an injected readFileSync', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, baseLock())
    assert.throws(
      () => readOrchestratorLock(path, { readFileSync: () => { throw new Error('read-boom') } }),
      /read-boom/
    )
  })
})

describe('acquireOrchestratorLock / happy path', () => {
  test('acquires a fresh lock with generation 1 and round-trips through read', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const res = acquireOrchestratorLock(acquireArgs(dir))
    assert.equal(res.ok, true)
    assert.equal(res.reclaimedFrom, undefined)
    const expectedPath = orchestratorLockPath(dir)
    assert.equal(res.path, expectedPath)
    assert.deepEqual(res.lock, {
      schema: ORCHESTRATOR_LOCK_SCHEMA,
      holder: 'swarm-relay',
      resource: 'orchestrator',
      runId: 'run-1',
      pid: 111,
      startedAt: iso(T0),
      expiresAt: iso(T0 + 60000),
      expiresAtMs: T0 + 60000,
      generation: 1
    })
    assert.deepEqual(readOrchestratorLock(expectedPath), res.lock)
    const raw = readFileSync(expectedPath, 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.deepEqual(JSON.parse(raw), res.lock)
    assert.equal(statSync(expectedPath).mode & 0o777, 0o600)
  })

  test('applies defaults for holder, resource, and TTL', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const res = acquireOrchestratorLock({ stateDir: dir, runId: 'defaults-run', pid: 222, nowMs: T0 })
    assert.equal(res.ok, true)
    assert.equal(res.lock.holder, 'swarm-relay')
    assert.equal(res.lock.resource, 'orchestrator')
    assert.equal(res.lock.expiresAtMs, T0 + DEFAULT_ORCHESTRATOR_LOCK_TTL_MS)
    assert.equal(res.lock.expiresAt, iso(T0 + DEFAULT_ORCHESTRATOR_LOCK_TTL_MS))
  })

  test('coerces runId to string and pid to number, and honours a custom holder', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const res = acquireOrchestratorLock(acquireArgs(dir, {
      runId: 42,
      pid: '777',
      holder: 'swarm-overnight'
    }))
    assert.equal(res.ok, true)
    assert.strictEqual(res.lock.runId, '42')
    assert.strictEqual(res.lock.pid, 777)
    assert.equal(res.lock.holder, 'swarm-overnight')
  })

  test('creates nested state directories for a fresh lock', (t) => {
    legacyEnv(t)
    const root = tmpDir(t)
    const dir = join(root, 'a', 'b', 'c')
    const res = acquireOrchestratorLock(acquireArgs(dir))
    assert.equal(res.ok, true)
    assert.equal(existsSync(res.path), true)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(res.path).mode & 0o777, 0o600)
  })

  test('acquires independent resources in the same state directory', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const first = acquireOrchestratorLock(acquireArgs(dir))
    const second = acquireOrchestratorLock(acquireArgs(dir, { resource: 'queue', runId: 'run-q' }))
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.notEqual(first.path, second.path)
    assert.equal(second.lock.resource, 'queue')
    assert.equal(existsSync(first.path), true)
    assert.equal(existsSync(second.path), true)
  })

  test('rejects an invalid resource before creating anything', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    assert.throws(
      () => acquireOrchestratorLock(acquireArgs(dir, { resource: 'a/b' })),
      /resource_name_invalid:a\/b/
    )
    assert.equal(existsSync(orchestratorLockPath(dir)), false)
    assert.equal(existsSync(join(dir, 'a')), false)
  })
})

describe('acquireOrchestratorLock / contention', () => {
  test('refuses a second acquire while the holder lease is live, with diagnostics', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const first = acquireOrchestratorLock(acquireArgs(dir))
    assert.equal(first.ok, true)
    const before = readFileSync(first.path, 'utf8')
    const res = acquireOrchestratorLock(acquireArgs(dir, {
      runId: 'run-2',
      pid: 222,
      nowMs: T0 + 5000
    }))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
    assert.equal(res.lockPath, first.path)
    assert.equal(res.holder, 'swarm-relay')
    assert.equal(res.runId, 'run-1')
    assert.equal(res.pid, 111)
    assert.equal(res.generation, 1)
    assert.equal(res.startedAt, iso(T0))
    assert.equal(res.expiresAt, iso(T0 + 60000))
    assert.equal(res.ageSec, 5)
    assert.equal(readFileSync(first.path, 'utf8'), before)
  })

  test('reports ageSec null when startedAt is unparseable and clamps negative ages to 0', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({
      startedAt: 'not-a-date',
      expiresAt: iso(T0 + 600000),
      expiresAtMs: T0 + 600000
    }))
    const res = acquireOrchestratorLock(acquireArgs(dir))
    assert.equal(res.ok, false)
    assert.equal(res.ageSec, null)

    const dir2 = tmpDir(t)
    writeSeed(dir2, baseLock({
      startedAt: iso(T0 + 60000),
      expiresAt: iso(T0 + 120000),
      expiresAtMs: T0 + 120000
    }))
    const res2 = acquireOrchestratorLock(acquireArgs(dir2))
    assert.equal(res2.ok, false)
    assert.equal(res2.ageSec, 0)
  })

  test('writes a best-effort refusal audit line when auditDir has a state root', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const auditDir = tmpDir(t, 'orchestrator-lock-audit-')
    acquireOrchestratorLock(acquireArgs(dir))
    const res = acquireOrchestratorLock(acquireArgs(dir, {
      runId: 'run-2',
      pid: 222,
      nowMs: T0 + 1000,
      auditDir
    }))
    assert.equal(res.ok, false)
    const auditPath = join(auditDir, 'lifecycle-transitions.jsonl')
    assert.equal(existsSync(auditPath), true)
    const lines = readFileSync(auditPath, 'utf8').trim().split('\n')
    const event = JSON.parse(lines[lines.length - 1])
    assert.equal(event.event, 'orchestrator_lock_held')
    assert.equal(event.reason, 'orchestrator_lock_held')
    assert.equal(event.resource, 'orchestrator')
    assert.equal(event.runId, 'run-2')
    assert.equal(event.holder, 'swarm-relay')
    assert.equal(event.pid, 111)
    assert.equal(event.lockPath, orchestratorLockPath(dir))
    assert.equal(typeof event.at, 'string')
  })

  test('an audit failure never changes the refusal verdict', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(dir))
    const auditFile = join(dir, 'audit-is-a-file')
    writeFileSync(auditFile, 'x')
    const res = acquireOrchestratorLock(acquireArgs(dir, {
      runId: 'run-2',
      pid: 222,
      auditDir: auditFile
    }))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
    assert.equal(res.runId, 'run-1')
  })

  test('retries once when the lock vanishes between EEXIST and read', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    let calls = 0
    const flakyWrite = (...args) => {
      calls += 1
      if (calls === 1) {
        const err = new Error('exists')
        err.code = 'EEXIST'
        throw err
      }
      return writeFileSync(...args)
    }
    const res = acquireOrchestratorLock(acquireArgs(dir, { writeFileSync: flakyWrite }))
    assert.equal(calls, 2)
    assert.equal(res.ok, true)
    assert.equal(res.lock.generation, 1)
    assert.equal(res.lock.runId, 'run-1')
  })

  test('treats canonical_target_exists like EEXIST on the first attempt', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    let calls = 0
    const flakyWrite = (...args) => {
      calls += 1
      if (calls === 1) {
        const err = new Error('target exists')
        err.code = 'canonical_target_exists'
        throw err
      }
      return writeFileSync(...args)
    }
    const res = acquireOrchestratorLock(acquireArgs(dir, { writeFileSync: flakyWrite }))
    assert.equal(calls, 2)
    assert.equal(res.ok, true)
  })

  test('fails closed against an unreadable lock file (unknown holder)', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, 'corrupt-not-json\n')
    const res = acquireOrchestratorLock(acquireArgs(dir))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
    assert.equal(res.lockPath, path)
    assert.equal(res.holder, 'unknown')
    assert.equal(res.runId, null)
    assert.equal(res.pid, null)
    assert.equal(res.generation, undefined)
    assert.equal(res.startedAt, iso(T0))
    assert.equal(res.expiresAt, null)
    assert.equal(res.ageSec, 0)
    assert.equal(readFileSync(path, 'utf8'), 'corrupt-not-json\n')
  })

  test('propagates non-EEXIST write failures', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const denied = () => {
      const err = new Error('denied')
      err.code = 'EACCES'
      throw err
    }
    assert.throws(
      () => acquireOrchestratorLock(acquireArgs(dir, { writeFileSync: denied })),
      (err) => err.code === 'EACCES'
    )
    assert.equal(existsSync(orchestratorLockPath(dir)), false)
  })
})

describe('acquireOrchestratorLock / reclaim rules (expired AND dead pid)', () => {
  test('reclaims an expired lock with a dead pid and bumps the generation', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const seeded = baseLock()
    writeSeed(dir, seeded)
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(res.ok, true)
    assert.deepEqual(res.reclaimedFrom, seeded)
    assert.equal(res.lock.generation, 4)
    assert.equal(res.lock.runId, 'run-1')
    assert.equal(res.lock.pid, 111)
    assert.equal(res.lock.startedAt, iso(T0))
    assert.equal(res.lock.expiresAtMs, T0 + 60000)
    assert.deepEqual(readOrchestratorLock(res.path), res.lock)
  })

  test('reclaim generation defaults to 1 when the old lock has no generation', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const seeded = baseLock()
    delete seeded.generation
    writeSeed(dir, seeded)
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(res.ok, true)
    assert.equal(res.lock.generation, 1)
  })

  test('reclaim parses a string generation numerically', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({ generation: '2' }))
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(res.ok, true)
    assert.equal(res.lock.generation, 3)
  })

  test('refuses to reclaim an expired lock whose holder pid is still alive', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, baseLock())
    const before = readFileSync(path, 'utf8')
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killAlive }))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
    assert.equal(res.runId, 'old-run')
    assert.equal(res.pid, 4242)
    assert.equal(res.reclaimedFrom, undefined)
    assert.equal(readFileSync(path, 'utf8'), before)
  })

  test('refuses to reclaim an unexpired lock even when its pid is dead', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({
      expiresAt: iso(T0 + 600000),
      expiresAtMs: T0 + 600000
    }))
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
    assert.equal(readOrchestratorLock(orchestratorLockPath(dir)).runId, 'old-run')
  })

  test('expiry is strict: nowMs == expiry refuses, expiry + 1ms reclaims', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const expiry = T0 - 1000
    const seeded = baseLock({ expiresAt: iso(expiry), expiresAtMs: expiry })
    writeSeed(dir, seeded)
    const atBoundary = acquireOrchestratorLock(acquireArgs(dir, {
      killFn: killDead,
      nowMs: expiry
    }))
    assert.equal(atBoundary.ok, false)
    const afterBoundary = acquireOrchestratorLock(acquireArgs(dir, {
      killFn: killDead,
      nowMs: expiry + 1
    }))
    assert.equal(afterBoundary.ok, true)
    assert.equal(afterBoundary.lock.generation, 4)
    assert.equal(afterBoundary.lock.startedAt, iso(expiry + 1))
  })

  test('falls back to expiresAt when expiresAtMs is absent', (t) => {
    legacyEnv(t)
    const pastDir = tmpDir(t)
    const past = baseLock({ expiresAt: iso(T0 - 5000) })
    delete past.expiresAtMs
    writeSeed(pastDir, past)
    const reclaimed = acquireOrchestratorLock(acquireArgs(pastDir, { killFn: killDead }))
    assert.equal(reclaimed.ok, true)
    assert.equal(reclaimed.lock.generation, 4)

    const futureDir = tmpDir(t)
    const future = baseLock({ expiresAt: iso(T0 + 5000) })
    delete future.expiresAtMs
    writeSeed(futureDir, future)
    const refused = acquireOrchestratorLock(acquireArgs(futureDir, { killFn: killDead }))
    assert.equal(refused.ok, false)
  })

  test('expiresAtMs takes precedence over expiresAt in both directions', (t) => {
    legacyEnv(t)
    const futureMsDir = tmpDir(t)
    writeSeed(futureMsDir, baseLock({
      expiresAt: iso(T0 - 5000),
      expiresAtMs: T0 + 5000
    }))
    const refused = acquireOrchestratorLock(acquireArgs(futureMsDir, { killFn: killDead }))
    assert.equal(refused.ok, false)

    const pastMsDir = tmpDir(t)
    writeSeed(pastMsDir, baseLock({
      expiresAt: iso(T0 + 5000),
      expiresAtMs: T0 - 5000
    }))
    const reclaimed = acquireOrchestratorLock(acquireArgs(pastMsDir, { killFn: killDead }))
    assert.equal(reclaimed.ok, true)
  })

  test('a lock with no parseable expiry is never reclaimed', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const seeded = baseLock({ expiresAt: 'not-a-date' })
    delete seeded.expiresAtMs
    writeSeed(dir, seeded)
    const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'orchestrator_lock_held')
  })

  test('EPERM from kill(pid, 0) counts as alive; other errors count as dead', (t) => {
    legacyEnv(t)
    const epermDir = tmpDir(t)
    writeSeed(epermDir, baseLock())
    const epermRes = acquireOrchestratorLock(acquireArgs(epermDir, { killFn: killEperm }))
    assert.equal(epermRes.ok, false)

    const einvalDir = tmpDir(t)
    writeSeed(einvalDir, baseLock())
    const einvalRes = acquireOrchestratorLock(acquireArgs(einvalDir, { killFn: killWithCode('EINVAL') }))
    assert.equal(einvalRes.ok, true)
    assert.equal(einvalRes.lock.generation, 4)
  })

  test('invalid pids count as dead without calling killFn', (t) => {
    legacyEnv(t)
    for (const pid of [0, -1, 1.5, 'not-a-pid', null]) {
      const dir = tmpDir(t)
      writeSeed(dir, baseLock({ pid }))
      let killCalls = 0
      const countingKill = () => { killCalls += 1 }
      const res = acquireOrchestratorLock(acquireArgs(dir, { killFn: countingKill }))
      assert.equal(res.ok, true, 'pid=' + String(pid))
      assert.equal(killCalls, 0, 'pid=' + String(pid))
    }
  })

  test('a string pid in the stored lock is probed as a number', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({ pid: '4242' }))
    const seen = []
    const res = acquireOrchestratorLock(acquireArgs(dir, {
      killFn: (pid, signal) => {
        seen.push([pid, signal])
        killDead(pid, signal)
      }
    }))
    assert.equal(res.ok, true)
    assert.deepEqual(seen, [[4242, 0]])
  })
})

describe('releaseOrchestratorLock', () => {
  test('releases the lock for the matching owner and removes the file', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const acquired = acquireOrchestratorLock(acquireArgs(dir))
    const res = releaseOrchestratorLock({
      stateDir: dir,
      runId: 'run-1',
      generation: acquired.lock.generation,
      pid: 111
    })
    assert.deepEqual(res, { ok: true, released: true, lockPath: acquired.path })
    assert.equal(existsSync(acquired.path), false)
    assert.equal(readOrchestratorLock(acquired.path), null)
  })

  test('is idempotent: a second release is a no_lock success', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(dir))
    const args = { stateDir: dir, runId: 'run-1', pid: 111 }
    assert.equal(releaseOrchestratorLock(args).released, true)
    assert.deepEqual(releaseOrchestratorLock(args), {
      ok: true,
      released: false,
      reason: 'no_lock',
      lockPath: orchestratorLockPath(dir)
    })
  })

  test('reports no_lock on a state directory that never held a lock', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const res = releaseOrchestratorLock({ stateDir: dir, runId: 'nobody', pid: 1 })
    assert.deepEqual(res, {
      ok: true,
      released: false,
      reason: 'no_lock',
      lockPath: orchestratorLockPath(dir)
    })
  })

  test('treats a corrupt lock file as no_lock and leaves it untouched', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, 'corrupt\n')
    const res = releaseOrchestratorLock({ stateDir: dir, runId: 'run-1', pid: 111 })
    assert.equal(res.ok, true)
    assert.equal(res.released, false)
    assert.equal(res.reason, 'no_lock')
    assert.equal(existsSync(path), true)
  })

  test('refuses release on runId, pid, or generation mismatch and keeps the lock', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const acquired = acquireOrchestratorLock(acquireArgs(dir))
    const mismatches = [
      { runId: 'other-run', pid: 111, generation: 1 },
      { runId: 'run-1', pid: 999, generation: 1 },
      { runId: 'run-1', pid: 111, generation: 99 }
    ]
    for (const attempt of mismatches) {
      const res = releaseOrchestratorLock({ stateDir: dir, ...attempt })
      assert.equal(res.ok, false, JSON.stringify(attempt))
      assert.equal(res.released, false)
      assert.equal(res.reason, 'lock_owner_mismatch')
      assert.equal(res.holder, 'run-1')
      assert.equal(res.lockPath, acquired.path)
      assert.equal(existsSync(acquired.path), true)
    }
    const released = releaseOrchestratorLock({ stateDir: dir, runId: 'run-1', pid: 111, generation: 1 })
    assert.equal(released.released, true)
  })

  test('ignores generation when it is omitted (defaults to null)', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(dir))
    const res = releaseOrchestratorLock({ stateDir: dir, runId: 'run-1', pid: 111 })
    assert.equal(res.released, true)
  })

  test('compares runId and pid after string/number coercion', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({ runId: '42', pid: 111 }))
    const res = releaseOrchestratorLock({ stateDir: dir, runId: 42, pid: '111' })
    assert.equal(res.released, true)
    assert.equal(existsSync(orchestratorLockPath(dir)), false)
  })

  test('tolerates ENOENT from unlink but propagates other unlink failures', (t) => {
    legacyEnv(t)
    const enoentDir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(enoentDir))
    const gone = releaseOrchestratorLock({
      stateDir: enoentDir,
      runId: 'run-1',
      pid: 111,
      unlinkSync: () => {
        const err = new Error('gone')
        err.code = 'ENOENT'
        throw err
      }
    })
    assert.equal(gone.ok, true)
    assert.equal(gone.released, true)

    const eaccesDir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(eaccesDir))
    assert.throws(
      () => releaseOrchestratorLock({
        stateDir: eaccesDir,
        runId: 'run-1',
        pid: 111,
        unlinkSync: () => {
          const err = new Error('denied')
          err.code = 'EACCES'
          throw err
        }
      }),
      (err) => err.code === 'EACCES'
    )
  })

  test('a superseded owner cannot release a reclaimed lease', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock())
    const fresh = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(fresh.lock.generation, 4)
    const res = releaseOrchestratorLock({
      stateDir: dir,
      runId: 'old-run',
      generation: 3,
      pid: 4242
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'lock_owner_mismatch')
    assert.equal(res.holder, 'run-1')
    assert.equal(readOrchestratorLock(fresh.path).runId, 'run-1')
  })

  test('release is resource-scoped', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const queued = acquireOrchestratorLock(acquireArgs(dir, { resource: 'queue', runId: 'run-q' }))
    const wrongResource = releaseOrchestratorLock({ stateDir: dir, runId: 'run-q', pid: 111 })
    assert.equal(wrongResource.reason, 'no_lock')
    assert.equal(existsSync(queued.path), true)
    const released = releaseOrchestratorLock({
      stateDir: dir,
      runId: 'run-q',
      pid: 111,
      resource: 'queue'
    })
    assert.equal(released.released, true)
    assert.equal(existsSync(queued.path), false)
  })
})

describe('renewOrchestratorLock', () => {
  test('extends expiry from nowMs, stamps renewedAt, and preserves identity fields', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const acquired = acquireOrchestratorLock(acquireArgs(dir))
    const res = renewOrchestratorLock({
      stateDir: dir,
      runId: 'run-1',
      generation: 1,
      pid: 111,
      nowMs: T0 + 30000,
      ttlMs: 60000
    })
    assert.equal(res.ok, true)
    assert.equal(res.lockPath, acquired.path)
    assert.equal(res.lock.expiresAtMs, T0 + 90000)
    assert.equal(res.lock.expiresAt, iso(T0 + 90000))
    assert.equal(res.lock.renewedAt, iso(T0 + 30000))
    assert.equal(res.lock.startedAt, iso(T0))
    assert.equal(res.lock.generation, 1)
    assert.equal(res.lock.runId, 'run-1')
    assert.equal(res.lock.pid, 111)
    assert.equal(res.lock.holder, 'swarm-relay')
    assert.deepEqual(JSON.parse(readFileSync(acquired.path, 'utf8')), res.lock)
  })

  test('accepts an explicit null generation for any stored generation', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({
      runId: 'run-7',
      pid: 777,
      generation: 7,
      expiresAt: iso(T0 + 60000),
      expiresAtMs: T0 + 60000
    }))
    const res = renewOrchestratorLock({
      stateDir: dir,
      runId: 'run-7',
      generation: null,
      pid: 777,
      nowMs: T0,
      ttlMs: 1000
    })
    assert.equal(res.ok, true)
    assert.equal(res.lock.generation, 7)
    assert.equal(res.lock.expiresAtMs, T0 + 1000)
  })

  test('an omitted generation does not match (callers pass generation or null)', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    acquireOrchestratorLock(acquireArgs(dir))
    const res = renewOrchestratorLock({
      stateDir: dir,
      runId: 'run-1',
      pid: 111,
      nowMs: T0 + 1000
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'lock_owner_mismatch')
    assert.equal(res.holder, 'run-1')
  })

  test('refuses renewal on runId, pid, or generation mismatch and leaves the file unchanged', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const acquired = acquireOrchestratorLock(acquireArgs(dir))
    const before = readFileSync(acquired.path, 'utf8')
    const mismatches = [
      { runId: 'other', generation: 1, pid: 111 },
      { runId: 'run-1', generation: 1, pid: 999 },
      { runId: 'run-1', generation: 2, pid: 111 }
    ]
    for (const attempt of mismatches) {
      const res = renewOrchestratorLock({ stateDir: dir, ...attempt, nowMs: T0 + 1000 })
      assert.equal(res.ok, false, JSON.stringify(attempt))
      assert.equal(res.reason, 'lock_owner_mismatch')
      assert.equal(res.holder, 'run-1')
      assert.equal(res.lockPath, acquired.path)
    }
    assert.equal(readFileSync(acquired.path, 'utf8'), before)
  })

  test('reports no_lock (ok:false) when missing or corrupt', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const missing = renewOrchestratorLock({ stateDir: dir, runId: 'run-1', generation: 1, pid: 111 })
    assert.deepEqual(missing, {
      ok: false,
      reason: 'no_lock',
      lockPath: orchestratorLockPath(dir)
    })
    const path = writeSeed(dir, 'corrupt\n')
    const corrupt = renewOrchestratorLock({ stateDir: dir, runId: 'run-1', generation: 1, pid: 111 })
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.reason, 'no_lock')
    assert.equal(readFileSync(path, 'utf8'), 'corrupt\n')
  })

  test('renews an expired-but-not-yet-reclaimed lease for its owner', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock({ runId: 'run-x', pid: 555, generation: 2 }))
    const res = renewOrchestratorLock({
      stateDir: dir,
      runId: 'run-x',
      generation: 2,
      pid: 555,
      nowMs: T0,
      ttlMs: 60000
    })
    assert.equal(res.ok, true)
    assert.equal(res.lock.expiresAtMs, T0 + 60000)
    const reclaim = reclaimExpiredOrchestratorLock({
      stateDir: dir,
      nowMs: T0 + 30000,
      killFn: killDead
    })
    assert.equal(reclaim.ok, false)
    assert.equal(reclaim.reason, 'lease_not_expired')
  })

  test('a superseded writer cannot renew a reclaimed lease', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    writeSeed(dir, baseLock())
    const fresh = acquireOrchestratorLock(acquireArgs(dir, { killFn: killDead }))
    assert.equal(fresh.lock.generation, 4)
    const res = renewOrchestratorLock({
      stateDir: dir,
      runId: 'old-run',
      generation: 3,
      pid: 4242,
      nowMs: T0 + 1000
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'lock_owner_mismatch')
    assert.equal(readOrchestratorLock(fresh.path).expiresAtMs, T0 + 60000)
  })
})

describe('reclaimExpiredOrchestratorLock', () => {
  test('reports no_lock (ok:true) when no lock exists', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    assert.deepEqual(reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn: killDead }), {
      ok: true,
      reclaimed: false,
      reason: 'no_lock',
      lockPath: orchestratorLockPath(dir)
    })
  })

  test('treats a corrupt lock file as no_lock and leaves it in place', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, '{"schema":"other"}\n')
    const res = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn: killDead })
    assert.equal(res.ok, true)
    assert.equal(res.reclaimed, false)
    assert.equal(res.reason, 'no_lock')
    assert.equal(existsSync(path), true)
  })

  test('refuses an unexpired lease even when the holder pid is dead', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, baseLock({
      expiresAt: iso(T0 + 60000),
      expiresAtMs: T0 + 60000
    }))
    let killCalls = 0
    const res = reclaimExpiredOrchestratorLock({
      stateDir: dir,
      nowMs: T0,
      killFn: () => { killCalls += 1; killDead() }
    })
    assert.equal(res.ok, false)
    assert.equal(res.reclaimed, false)
    assert.equal(res.reason, 'lease_not_expired')
    assert.equal(res.lockPath, path)
    assert.equal(res.holder, 'old-run')
    assert.equal(res.expiresAt, iso(T0 + 60000))
    assert.equal(killCalls, 0)
    assert.equal(existsSync(path), true)
  })

  test('expiry boundary is strict for reclaim too', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const expiry = T0 - 1000
    writeSeed(dir, baseLock({ expiresAt: iso(expiry), expiresAtMs: expiry }))
    const atBoundary = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: expiry, killFn: killDead })
    assert.equal(atBoundary.reason, 'lease_not_expired')
    const after = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: expiry + 1, killFn: killDead })
    assert.equal(after.reclaimed, true)
  })

  test('refuses an expired lease whose holder pid is alive (incl. EPERM)', (t) => {
    legacyEnv(t)
    for (const killFn of [killAlive, killEperm]) {
      const dir = tmpDir(t)
      const path = writeSeed(dir, baseLock())
      const res = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn })
      assert.equal(res.ok, false)
      assert.equal(res.reclaimed, false)
      assert.equal(res.reason, 'holder_pid_alive')
      assert.equal(res.holder, 'old-run')
      assert.equal(res.pid, 4242)
      assert.equal(existsSync(path), true)
    }
  })

  test('reclaims an expired dead lease, deletes the file, and writes the audit event', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const seeded = baseLock()
    const path = writeSeed(dir, seeded)
    const res = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn: killDead })
    assert.equal(res.ok, true)
    assert.equal(res.reclaimed, true)
    assert.equal(res.lockPath, path)
    assert.deepEqual(res.reclaimedFrom, seeded)
    assert.equal(existsSync(path), false)

    const auditPath = join(dir, 'lifecycle-transitions.jsonl')
    assert.equal(existsSync(auditPath), true)
    const lines = readFileSync(auditPath, 'utf8').trim().split('\n')
    const event = JSON.parse(lines[lines.length - 1])
    assert.equal(event.event, 'lease_reclaimed_split_brain_guard')
    assert.equal(event.holder, 'swarm-overnight')
    assert.equal(event.runId, 'old-run')
    assert.equal(event.generation, 3)
    assert.equal(event.pid, 4242)
    assert.equal(typeof event.at, 'string')
  })

  test('an audit-only failure never blocks the reclaim', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const path = writeSeed(dir, baseLock())
    // A directory where the audit file belongs makes appendFileSync fail.
    mkdirSync(join(dir, 'lifecycle-transitions.jsonl'), { recursive: true })
    const res = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn: killDead })
    assert.equal(res.ok, true)
    assert.equal(res.reclaimed, true)
    assert.equal(existsSync(path), false)
  })

  test('falls back to expiresAt and honours expiresAtMs precedence', (t) => {
    legacyEnv(t)
    const fallbackDir = tmpDir(t)
    const fallback = baseLock({ expiresAt: iso(T0 - 5000) })
    delete fallback.expiresAtMs
    writeSeed(fallbackDir, fallback)
    const reclaimed = reclaimExpiredOrchestratorLock({ stateDir: fallbackDir, nowMs: T0, killFn: killDead })
    assert.equal(reclaimed.reclaimed, true)

    const precedenceDir = tmpDir(t)
    writeSeed(precedenceDir, baseLock({
      expiresAt: iso(T0 - 5000),
      expiresAtMs: T0 + 5000
    }))
    const refused = reclaimExpiredOrchestratorLock({ stateDir: precedenceDir, nowMs: T0, killFn: killDead })
    assert.equal(refused.reason, 'lease_not_expired')
  })

  test('invalid stored pids are reclaimable without probing a live process', (t) => {
    legacyEnv(t)
    for (const pid of [0, -5, 2.5, 'abc']) {
      const dir = tmpDir(t)
      writeSeed(dir, baseLock({ pid }))
      let killCalls = 0
      const res = reclaimExpiredOrchestratorLock({
        stateDir: dir,
        nowMs: T0,
        killFn: () => { killCalls += 1 }
      })
      assert.equal(res.reclaimed, true, 'pid=' + String(pid))
      assert.equal(killCalls, 0, 'pid=' + String(pid))
    }
  })

  test('tolerates ENOENT from unlink but propagates other unlink failures', (t) => {
    legacyEnv(t)
    const enoentDir = tmpDir(t)
    writeSeed(enoentDir, baseLock())
    const gone = reclaimExpiredOrchestratorLock({
      stateDir: enoentDir,
      nowMs: T0,
      killFn: killDead,
      unlinkSync: () => {
        const err = new Error('gone')
        err.code = 'ENOENT'
        throw err
      }
    })
    assert.equal(gone.reclaimed, true)

    const eaccesDir = tmpDir(t)
    writeSeed(eaccesDir, baseLock())
    assert.throws(
      () => reclaimExpiredOrchestratorLock({
        stateDir: eaccesDir,
        nowMs: T0,
        killFn: killDead,
        unlinkSync: () => {
          const err = new Error('denied')
          err.code = 'EACCES'
          throw err
        }
      }),
      (err) => err.code === 'EACCES'
    )
  })

  test('reclaim is resource-scoped', (t) => {
    legacyEnv(t)
    const dir = tmpDir(t)
    const queued = baseLock({ resource: 'queue', runId: 'queue-run' })
    const queuePath = writeSeed(dir, queued, 'queue')
    const wrong = reclaimExpiredOrchestratorLock({ stateDir: dir, nowMs: T0, killFn: killDead })
    assert.equal(wrong.reason, 'no_lock')
    assert.equal(existsSync(queuePath), true)
    const res = reclaimExpiredOrchestratorLock({
      stateDir: dir,
      nowMs: T0,
      killFn: killDead,
      resource: 'queue'
    })
    assert.equal(res.reclaimed, true)
    assert.equal(res.reclaimedFrom.runId, 'queue-run')
    assert.equal(existsSync(queuePath), false)
  })
})

const CANON_OP_ID = '11111111-2222-4333-8444-555555555555'
const CANON_V2_OP_ID = '22222222-3333-4444-8555-666666666666'
const CANON_FILES = new Map([
  ['queue/active/existing-task.json', '{"taskId":"existing-task","state":"queued"}\n'],
  ['sessions/swarm-sessions.json', '{"sessions":[{"quotaPool":"test","status":"idle"}]}\n'],
  ['plans/existing-plan.md', '# Existing plan\n'],
  ['overnight/pool-calls-5h.jsonl', '{"quotaPool":"old","atMs":1}\n'],
  ['lifecycle-transitions.jsonl', '{"event":"baseline"}\n'],
  ['overnight/overnight-report.json', '{"ticksExecuted":1}\n'],
  ['overnight/last-tick-status.txt', '[00:00 IST] idle\n'],
  ['overnight/cron.log', '[00:00] tick ok\n'],
  ['notifications/wakeup-meta.json', '{"reports":1}\n'],
  ['lessons/decision-lessons.jsonl', '{"lesson":"baseline"}\n'],
  ['relay/ring-state.json', '{"schema":"ring-state/v1","runId":"fixture","generation":0,"siblings":[]}\n'],
  ['overnight/gemini-model-rotation.json', '{"schema":"gemini-model-rotation/v1","counter":0,"updatedAt":"2026-12-04T00:00:00.000Z","updatedAtMs":1796342400000}\n']
])

function canonWriteAt(root, rel, data) {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
  return file
}

async function canonicalFixture(t) {
  const base = tmpDir(t, 'orchestrator-lock-canonical-')
  const stateRoot = join(base, 'state')
  const manifestRoot = join(base, 'backup')
  mkdirSync(manifestRoot, { recursive: true })
  const hash = (data) => createHash('sha256').update(data).digest('hex')
  const entries = []
  for (const [rel, data] of CANON_FILES) {
    canonWriteAt(stateRoot, rel, data)
    entries.push({ file_type: 'file', rel_path: rel, sha256: hash(data) })
  }
  const legacyDbPath = join(stateRoot, 'queue/cases/cases.sqlite')
  mkdirSync(dirname(legacyDbPath), { recursive: true })
  const legacyDb = new Database(legacyDbPath)
  legacyDb.exec('CREATE TABLE cases (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL)')
  legacyDb.prepare('INSERT INTO cases(id, payload_json, updated_at) VALUES (?, ?, ?)').run('case-fixture', '{"state":"open_case"}', '2026-12-09T00:00:00.000Z')
  legacyDb.close()
  const dbBytes = readFileSync(legacyDbPath)
  entries.push({ file_type: 'file', rel_path: 'queue/cases/cases.sqlite', sha256: hash(dbBytes) })
  canonWriteAt(stateRoot, 'sessions/.tmp', '')
  symlinkSync('swarm-sessions.json', join(stateRoot, 'sessions/agy-sessions.json'))
  rmSync(join(stateRoot, 'sessions/.tmp'))
  entries.push({ file_type: 'symlink', rel_path: 'sessions/agy-sessions.json', symlink_target: 'swarm-sessions.json' })
  const staged = [
    ['active/queue/active/existing-task.json', CANON_FILES.get('queue/active/existing-task.json')],
    ['active/sessions/swarm-sessions.json', CANON_FILES.get('sessions/swarm-sessions.json')],
    ['intake/plans/existing-plan.md', CANON_FILES.get('plans/existing-plan.md')],
    ['ledger/overnight/pool-calls-5h.jsonl', CANON_FILES.get('overnight/pool-calls-5h.jsonl')],
    ['ledger/lifecycle-transitions.jsonl', CANON_FILES.get('lifecycle-transitions.jsonl')],
    ['active/notifications/wakeup-meta.json', CANON_FILES.get('notifications/wakeup-meta.json')],
    ['active/lessons/decision-lessons.jsonl', CANON_FILES.get('lessons/decision-lessons.jsonl')],
    ['active/relay/ring-state.json', CANON_FILES.get('relay/ring-state.json')],
    ['active/overnight/gemini-model-rotation.json', CANON_FILES.get('overnight/gemini-model-rotation.json')],
    ['active/overnight/overnight-report.json', CANON_FILES.get('overnight/overnight-report.json')],
    ['active/overnight/last-tick-status.txt', CANON_FILES.get('overnight/last-tick-status.txt')],
    ['active/overnight/cron.log', CANON_FILES.get('overnight/cron.log')],
    ['active/queue/cases/cases.sqlite', dbBytes]
  ]
  for (const [rel, data] of staged) canonWriteAt(stateRoot, rel, data)
  const tuples = entries.filter((e) => e.file_type === 'file').map((e) => [e.rel_path, e.sha256])
  const manifest = {
    schema_version: '1.0.0',
    operation_id: CANON_OP_ID,
    snapshot_scope: 'partial_mutable_state_only',
    excluded_paths: ['archive', 'backups', 'reports', 'segment-shadow'],
    created_at: '2026-12-04T00:00:00.000Z',
    file_count: tuples.length,
    manifest_digest: Resolver.computeMigrationManifestV1Digest(tuples),
    entries
  }
  canonWriteAt(manifestRoot, 'pre-migration-manifest.json', JSON.stringify(manifest, null, 2) + '\n')
  const record = {
    schema_version: '1.0.0',
    operation_id: CANON_OP_ID,
    manifest_digest: manifest.manifest_digest,
    cutover_at: '2026-12-04T07:50:00.000Z'
  }
  canonWriteAt(manifestRoot, Resolver.DEFAULT_WITNESS_REL, JSON.stringify(record, null, 2) + '\n')
  Resolver.writeCutoverMarkerAtomic(stateRoot, record, { journalRoot: manifestRoot })
  await executeC1Rebase({
    stateRoot,
    manifestRoot,
    operationId: CANON_V2_OP_ID,
    sqliteDecision: 'retain_canonical',
    cutoverAt: '2026-12-09T00:01:00.000Z'
  })
  return { base, stateRoot, manifestRoot }
}

function canonicalEnv(t, fx) {
  useEnv(t, {
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_STATE_DIR: fx.stateRoot,
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot,
    SWARM_MIGRATION_WITNESS_ROOT: fx.manifestRoot
  })
}

describe('canonical layout (explicit SWARM_STATE_LAYOUT=canonical)', () => {
  test('resolves lock paths under ledger/ (and ledger/overnight for quota-ledger)', async (t) => {
    const fx = await canonicalFixture(t)
    canonicalEnv(t, fx)
    assert.equal(
      orchestratorLockPath(fx.stateRoot),
      join(fx.stateRoot, 'ledger/orchestrator.lock.json')
    )
    assert.equal(
      orchestratorLockPath(fx.stateRoot, { resource: 'orchestrator' }),
      join(fx.stateRoot, 'ledger/orchestrator.lock.json')
    )
    assert.equal(
      orchestratorLockPath(fx.stateRoot, { resource: 'quota-ledger' }),
      join(fx.stateRoot, 'ledger/overnight/quota-ledger.lock.json')
    )
    assert.equal(
      orchestratorLockPath(fx.stateRoot, { resource: 'relay-ring' }),
      join(fx.stateRoot, 'ledger/relay-ring.lock.json')
    )
    // A stateDir inside the ledger dir resolves back to the same lock path.
    assert.equal(
      orchestratorLockPath(join(fx.stateRoot, 'ledger'), { resource: 'orchestrator' }),
      join(fx.stateRoot, 'ledger/orchestrator.lock.json')
    )
  })

  test('acquire, contention refusal, renew, and release stay in the canonical tree', async (t) => {
    const fx = await canonicalFixture(t)
    canonicalEnv(t, fx)
    const canonicalPath = join(fx.stateRoot, 'ledger/orchestrator.lock.json')
    const acquired = acquireOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'canon-run',
      resource: 'orchestrator',
      holder: 'test',
      pid: process.pid,
      nowMs: T0,
      ttlMs: 60000
    })
    assert.equal(acquired.ok, true)
    assert.equal(acquired.path, canonicalPath)
    assert.equal(acquired.lock.generation, 1)
    assert.equal(existsSync(canonicalPath), true)
    assert.equal(existsSync(join(fx.stateRoot, 'orchestrator.lock.json')), false)
    assert.deepEqual(readOrchestratorLock(canonicalPath), acquired.lock)

    const refused = acquireOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'canon-run-2',
      resource: 'orchestrator',
      holder: 'test',
      pid: process.pid,
      nowMs: T0 + 1000,
      ttlMs: 60000
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'orchestrator_lock_held')
    assert.equal(refused.runId, 'canon-run')

    const renewed = renewOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'canon-run',
      resource: 'orchestrator',
      generation: acquired.lock.generation,
      pid: process.pid,
      nowMs: T0 + 30000,
      ttlMs: 60000
    })
    assert.equal(renewed.ok, true)
    assert.equal(renewed.lock.expiresAtMs, T0 + 90000)
    assert.equal(renewed.lock.renewedAt, iso(T0 + 30000))

    const released = releaseOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'canon-run',
      resource: 'orchestrator',
      generation: acquired.lock.generation,
      pid: process.pid
    })
    assert.equal(released.released, true)
    assert.equal(existsSync(canonicalPath), false)
  })

  test('canonical reclaim deletes an expired dead lease through the dual resolver', async (t) => {
    const fx = await canonicalFixture(t)
    canonicalEnv(t, fx)
    const acquired = acquireOrchestratorLock({
      stateDir: fx.stateRoot,
      runId: 'canon-stale',
      resource: 'orchestrator',
      holder: 'test',
      pid: 4242,
      nowMs: T0,
      ttlMs: 1000
    })
    assert.equal(acquired.ok, true)
    const res = reclaimExpiredOrchestratorLock({
      stateDir: fx.stateRoot,
      resource: 'orchestrator',
      nowMs: T0 + 2000,
      killFn: killDead
    })
    assert.equal(res.ok, true)
    assert.equal(res.reclaimed, true)
    assert.equal(res.reclaimedFrom.runId, 'canon-stale')
    assert.equal(existsSync(acquired.path), false)
  })

  test('canonical acquire fails closed without migration context env', (t) => {
    const dir = tmpDir(t)
    useEnv(t, { SWARM_STATE_LAYOUT: 'canonical', SWARM_STATE_DIR: dir })
    assert.throws(
      () => acquireOrchestratorLock({
        stateDir: dir,
        runId: 'no-context',
        pid: process.pid,
        nowMs: T0
      }),
      (err) => /generation2_state_pin_incomplete/.test(err.message) || err.code === 'canonical_migration_context_missing'
    )
  })
})

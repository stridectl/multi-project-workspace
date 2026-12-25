import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  scanWorkspaceProgressive,
  scanSplitBrainHazards,
  scanExternalProjects
} from '../../src/toolchain/dispatch/split-brain-scanner.js'
import { statePaths } from '../../../../scripts/swarm-state-paths.mjs'

test('#249: progressive workspace indexer caches mtime/size/sha256 and skips unchanged files on second pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prog-scan-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(repo, 'node_modules', 'pkg', 'ignored.js'), 'ignored\n', 'utf8')

    const first = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(first.ok, true)
    assert.equal(first.scanned, 1)
    assert.equal(first.hashed, 1)
    assert.equal(first.cacheHits, 0)

    const second = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(second.scanned, 1)
    assert.equal(second.hashed, 0)
    assert.equal(second.cacheHits, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('workspace index skips protected .backups and continues scanning other workspace files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prog-scan-protected-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    const backups = join(repo, '.backups', 'snapshot')
    const unreadable = join(repo, 'private-unreadable')
    mkdirSync(backups, { recursive: true })
    mkdirSync(unreadable, { recursive: true })
    writeFileSync(join(repo, 'visible.js'), 'export const visible = true\n', 'utf8')
    writeFileSync(join(backups, 'protected.json.bak'), '{ protected: true }\n', 'utf8')
    writeFileSync(join(unreadable, 'secret.json'), '{ private: true }\n', 'utf8')
    chmodSync(unreadable, 0o000)

    const result = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(result.ok, true)
    const expectedReadable = typeof process.getuid === 'function' && process.getuid() === 0 ? 2 : 1
    assert.equal(result.scanned, expectedReadable)
    const index = JSON.parse(readFileSync(result.indexPath, 'utf8'))
    assert.ok(index.files['visible.js'])
    assert.equal(index.files['.backups/snapshot/protected.json.bak'], undefined)
  } finally {
    // Restore permissions so the temporary tree can be removed on non-root runners.
    try { chmodSync(join(dir, 'repo', 'private-unreadable'), 0o700) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MPW-DISCOVER-MTIME-CACHE-001: all-cache-hit short-circuits to changed: false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mtime-cache-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(repo, 'b.js'), 'export const b = 2\n', 'utf8')

    const first = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(first.ok, true)
    assert.equal(first.hashed, 2)
    assert.equal(first.changed, true)

    const second = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(second.ok, true)
    assert.equal(second.hashed, 0)
    assert.equal(second.cacheHits, 2)
    assert.equal(second.scanned, 2)
    assert.equal(second.changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MPW-DISCOVER-MTIME-CACHE-001: deletion is detected as changed even when hashed === 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mtime-cache-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(repo, 'gone.js'), 'export const gone = true\n', 'utf8')

    const first = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(first.changed, true)

    rmSync(join(repo, 'gone.js'))

    const second = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(second.hashed, 0)
    assert.equal(second.cacheHits, 1)
    assert.equal(second.totalFiles, 1)
    assert.equal(second.changed, true)

    const third = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(third.hashed, 0)
    assert.equal(third.changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MPW-DISCOVER-MTIME-CACHE-001: invalid prior schema forces changed: true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mtime-cache-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8')

    const paths = statePaths({ SWARM_STATE_DIR: stateDir })
    mkdirSync(dirname(paths.workspaceIndexPath), { recursive: true })
    writeFileSync(paths.workspaceIndexPath, JSON.stringify({ schema: 'bogus/v0', files: {} }))

    const res = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(res.hashed, 1)
    assert.equal(res.changed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MPW-DISCOVER-MTIME-CACHE-001: missing prior file count forces changed: true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mtime-cache-'))
  try {
    const repo = join(dir, 'repo')
    const stateDir = join(dir, 'state')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'a.js'), 'export const a = 1\n', 'utf8')

    const first = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    const index = JSON.parse(readFileSync(first.indexPath, 'utf8'))
    delete index.totalFiles
    writeFileSync(first.indexPath, JSON.stringify(index))

    const second = scanWorkspaceProgressive({ rootDir: repo, env: { SWARM_STATE_DIR: stateDir } })
    assert.equal(second.hashed, 0)
    assert.equal(second.changed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('state-root reconciliation flags dispatcher lease/run state nested under queue/active without mutating it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-queue-state-'))
  try {
    const env = { SWARM_STATE_DIR: dir }
    const paths = statePaths(env)
    const nestedRuns = join(paths.queueActiveDir, 'runs')
    mkdirSync(nestedRuns, { recursive: true })
    const recordPath = join(nestedRuns, 'misplaced.run.json')
    const record = JSON.stringify({
      v: 1, kind: 'run', status: 'failed',
      acquiredAt: '2026-12-01T10:00:00.000Z',
      expiresAt: '2026-12-02T10:00:00.000Z'
    })
    writeFileSync(recordPath, record)

    const res = scanSplitBrainHazards({ env, nowMs: Date.parse('2026-12-01T11:00:00.000Z') })
    const hazard = res.hazards.find((item) => item.id === 'dispatch_state_inside_queue')
    assert.ok(hazard)
    assert.equal(hazard.severity, 'P1')
    assert.match(hazard.detail, /queue\/active\/runs/)
    assert.deepEqual(hazard.evidence, [{
      queueRoot: paths.queueActiveDir,
      kind: 'runs',
      count: 1,
      sample: ['misplaced.run.json']
    }])
    assert.equal(readFileSync(recordPath, 'utf8'), record)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('split-brain scanner flags quota-ledger lock files nested inside queue directories without modifying them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-queue-quota-lock-'))
  try {
    const env = { SWARM_STATE_DIR: dir }
    const paths = statePaths(env)
    mkdirSync(paths.queueDir, { recursive: true })
    const lockPath = join(paths.queueDir, 'quota-ledger.lock.json')
    const lockText = JSON.stringify({ schema: 'orchestrator-lock/v1', runId: 'legacy-queue-lock' })
    writeFileSync(lockPath, lockText)

    const res = scanSplitBrainHazards({ env })
    const hazard = res.hazards.find((item) => item.id === 'quota_ledger_lock_inside_queue')
    assert.ok(hazard)
    assert.equal(hazard.severity, 'P1')
    assert.deepEqual(hazard.evidence, [{ queueRoot: paths.queueDir, path: lockPath }])
    assert.equal(readFileSync(lockPath, 'utf8'), lockText)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#249: split-brain hazard scanner flags dual_parent_slots, legacy_json_case_files, and stale_orchestrator_lease', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-scan-'))
  try {
    const env = { SWARM_STATE_DIR: dir }
    const paths = statePaths(env)
    mkdirSync(paths.relayDir, { recursive: true })
    mkdirSync(paths.casesDir, { recursive: true })

    writeFileSync(paths.ringStatePath, JSON.stringify({
      schema: 'ring-state/v1',
      slots: {
        sibling1: { role: 'parent', promotedAs: 'parent1' },
        sibling2: { role: 'parent', promotedAs: 'parent2' }
      }
    }))
    writeFileSync(join(paths.casesDir, 'old.json'), '{}')
    writeFileSync(paths.orchestratorLockPath, JSON.stringify({ holder: 'old-run', expiresAtMs: 1000 }))

    const res = scanSplitBrainHazards({ env, nowMs: 5000 })
    assert.equal(res.ok, false)
    const ids = res.hazards.map((h) => h.id).sort()
    assert.deepEqual(ids, ['dual_parent_slots', 'legacy_json_case_files', 'stale_orchestrator_lease'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#249: read-only external projects scanner classifies 4 buckets without mutating source files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-scan-'))
  try {
    mkdirSync(join(dir, 'my-private-app'), { recursive: true })
    writeFileSync(join(dir, 'my-private-app', 'package.json'), '{}')
    mkdirSync(join(dir, 'swarm-helper-cli'), { recursive: true })
    mkdirSync(join(dir, 'curl-ai-bridge'), { recursive: true })
    writeFileSync(join(dir, 'ROADMAP-IDEA.md'), '# idea\n')

    const res = scanExternalProjects(dir)
    assert.equal(res.ok, true)
    assert.equal(res.readOnly, true)
    const byName = Object.fromEntries(res.items.map((i) => [i.name, i.bucket]))
    assert.equal(byName['my-private-app'], 'merge_private')
    assert.equal(byName['swarm-helper-cli'], 'extract_public')
    assert.equal(byName['curl-ai-bridge'], 'drop_dedupe')
    assert.equal(byName['ROADMAP-IDEA.md'], 'archive_ideas')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

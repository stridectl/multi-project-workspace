import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_STATE_ROOT,
  resolveStateRoot,
  statePath,
  statePaths,
  BOOTSTRAP_DIRS,
  bootstrapDirsForLayout,
  resolveStateLayout,
  legacyCounterpartForCanonical
} from '../../../../scripts/swarm-state-paths.mjs'

test('SWARM_STATE_DIR wins, then legacy SWARM_STATE_ROOT, then the default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-root-'))
  try {
    assert.equal(resolveStateRoot({}), DEFAULT_STATE_ROOT)
    assert.equal(resolveStateRoot({ SWARM_STATE_ROOT: join(dir, 'legacy') }), join(dir, 'legacy'))
    assert.equal(resolveStateRoot({ SWARM_STATE_DIR: join(dir, 'primary'), SWARM_STATE_ROOT: join(dir, 'legacy') }), join(dir, 'primary'))
    assert.throws(() => resolveStateRoot({ SWARM_STATE_DIR: '   ' }), /state_root_invalid/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('every state path stays inside the override: no write can leak into the real home', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-isolation-'))
  const realHome = mkdtempSync(join(tmpdir(), 'real-home-'))
  try {
    const env = { HOME: realHome, SWARM_STATE_DIR: join(dir, 'swarm-state') }
    const paths = statePaths(env)
    assert.equal(paths.root, join(dir, 'swarm-state'))
    for (const [key, value] of Object.entries(paths)) {
      if (key === 'root' || key === 'layout') continue
      assert.ok(value.startsWith(paths.root), `${key} escaped the state root: ${value}`)
      assert.ok(!value.startsWith(realHome), `${key} pointed at the real HOME: ${value}`)
    }
    // Exercise a real write through the resolver; only the override tree may change.
    mkdirSync(paths.jobsDir, { recursive: true })
    writeFileSync(statePath(env, 'registries', 'jobs', 'JOB-1.json'), '{}\n')
    assert.equal(existsSync(join(paths.jobsDir, 'JOB-1.json')), true)
    assert.equal(existsSync(join(realHome, '.local')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(realHome, { recursive: true, force: true })
  }
})

test('bootstrap dir list is relative and idempotent-safe (no absolute segments)', () => {
  assert.ok(BOOTSTRAP_DIRS.includes('relay'))
  assert.ok(BOOTSTRAP_DIRS.includes('registries/work-items'))
  assert.ok(BOOTSTRAP_DIRS.every((d) => !d.startsWith('/')))
})

test('statePaths() emits well-known paths under the override root by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-default-'))
  try {
    const paths = statePaths({})
    assert.equal(paths.root, DEFAULT_STATE_ROOT)
    assert.equal(paths.reportsDir, join(DEFAULT_STATE_ROOT, 'reports'))
    assert.equal(paths.overnightDir, join(DEFAULT_STATE_ROOT, 'overnight'))
    assert.equal(paths.relayDir, join(DEFAULT_STATE_ROOT, 'relay'))
    assert.equal(paths.repoCheckpointsDir, join(DEFAULT_STATE_ROOT, 'repo-checkpoints'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


test('F4 layout defaults to legacy, canonical is explicit, and unknown layouts fail closed', () => {
  const root = join(tmpdir(), 'f4-layout-fixture')
  assert.equal(resolveStateLayout({}), 'legacy')
  const legacy = statePaths({ SWARM_STATE_DIR: root })
  assert.equal(legacy.layout, 'legacy')
  assert.equal(legacy.queueActiveDir, join(root, 'queue', 'active'))
  assert.equal(legacy.casesDir, join(root, 'queue', 'cases'))
  assert.equal(legacy.sessionsDir, join(root, 'sessions'))
  assert.equal(legacy.poolCallsPath, join(root, 'overnight', 'pool-calls-5h.jsonl'))
  assert.equal(legacy.lifecycleTransitionsPath, join(root, 'lifecycle-transitions.jsonl'))
  assert.equal(legacy.backupsDir, join(root, 'repo-checkpoints', '.backups'))
  assert.equal(legacy.sqliteBackupsDir, join(root, 'backups', 'sqlite'))

  const canonicalEnv = { SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') }
  const canonical = statePaths(canonicalEnv)
  assert.equal(canonical.layout, 'canonical')
  assert.equal(canonical.queueActiveDir, join(root, 'active', 'queue', 'active'))
  assert.equal(canonical.handoffsDir, join(root, 'active', 'handoffs'))
  assert.equal(canonical.casesDir, join(root, 'active', 'queue', 'cases'))
  assert.equal(canonical.sessionsDir, join(root, 'active', 'sessions'))
  assert.equal(canonical.overnightDir, join(root, 'active', 'overnight'))
  assert.equal(canonical.quotaLedgerDir, join(root, 'ledger', 'overnight'))
  assert.equal(canonical.poolCallsPath, join(root, 'ledger', 'overnight', 'pool-calls-5h.jsonl'))
  assert.equal(canonical.lifecycleTransitionsPath, join(root, 'ledger', 'lifecycle-transitions.jsonl'))
  assert.equal(canonical.stopSwitchPath, join(root, 'ledger', 'STOP_SWARM'))
  assert.equal(canonical.sqliteBackupsDir, join(root, 'backups', 'sqlite'))
  assert.throws(() => resolveStateLayout({ SWARM_STATE_LAYOUT: 'unknown' }), /state_layout_invalid/)
  assert.throws(() => statePaths({ SWARM_STATE_LAYOUT: 'unknown' }), /state_layout_invalid/)
  assert.throws(() => statePaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical' }), /generation2_state_pin_incomplete/)
  assert.throws(() => statePaths({ SWARM_STATE_DIR: 'relative-state', SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/manifest', SWARM_MIGRATION_WITNESS_ROOT: '/tmp/witness' }), /generation2_state_pin_incomplete/)
  assert.throws(() => statePaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '2' }), /generation2_state_pin_incomplete/)
  assert.throws(() => statePaths({ SWARM_STATE_DIR: root, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest') }), /generation2_state_anchors_missing_or_invalid/)
  assert.throws(() => statePaths({ SWARM_STATE_DIR: root, SWARM_STATE_ROOT: join(root, 'other'), SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2', SWARM_MIGRATION_MANIFEST_ROOT: join(root, '..', 'manifest'), SWARM_MIGRATION_WITNESS_ROOT: join(root, '..', 'witness') }), /generation2_state_pin_ambiguous/)
})

test('F4 canonical namespace mapping is exact and rejects unapproved paths', () => {
  assert.equal(legacyCounterpartForCanonical('active/queue/active/TASK-1.json'), 'queue/active/TASK-1.json')
  assert.equal(legacyCounterpartForCanonical('active/sessions/swarm-sessions.json'), 'sessions/swarm-sessions.json')
  assert.equal(legacyCounterpartForCanonical('intake/plans/PLAN.md'), 'plans/PLAN.md')
  assert.equal(legacyCounterpartForCanonical('intake/seeds/seed-1.json'), 'queue/seed-1.json')
  assert.equal(legacyCounterpartForCanonical('ledger/overnight/pool-calls-5h.jsonl'), 'overnight/pool-calls-5h.jsonl')
  assert.equal(legacyCounterpartForCanonical('ledger/STOP_SWARM'), 'overnight/STOP_SWARM')
  assert.equal(legacyCounterpartForCanonical('ledger/lifecycle-transitions.jsonl'), 'lifecycle-transitions.jsonl')
  assert.throws(() => legacyCounterpartForCanonical('active/relay/ring-state.json'), /canonical_namespace_not_allowlisted/)
  assert.throws(() => legacyCounterpartForCanonical('active/queue/active/../escape.json'), /canonical_path_invalid/)
})

test('F4 bootstrap directory list follows the selected layout without changing the legacy list', () => {
  assert.equal(bootstrapDirsForLayout({ SWARM_STATE_LAYOUT: 'legacy' }), BOOTSTRAP_DIRS)
  assert.throws(
    () => bootstrapDirsForLayout({ SWARM_STATE_LAYOUT: 'canonical' }),
    /generation2_state_pin_incomplete/
  )
  const canonical = bootstrapDirsForLayout({
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_STATE_DIR: '/tmp/swarm-gen2-bootstrap',
    SWARM_MIGRATION_MANIFEST_ROOT: '/tmp/swarm-gen2-manifest',
    SWARM_MIGRATION_WITNESS_ROOT: '/tmp/swarm-gen2-witness'
  })
  assert.ok(canonical.includes('active/queue/active'))
  assert.ok(canonical.includes('ledger/overnight'))
  assert.ok(canonical.includes('intake/plans'))
  assert.ok(canonical.includes('backups/sqlite'))
  assert.ok(canonical.every((dir) => !dir.startsWith('/')))
})

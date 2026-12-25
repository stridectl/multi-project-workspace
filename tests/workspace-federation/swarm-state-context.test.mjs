import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeMigrationManifestV1Digest,
  computeMigrationManifestV2Digest,
  sha256Buffer
} from '../../scripts/swarm-state-dual-resolver.mjs'
import { resolveStateContext } from '../../scripts/swarm-state-context.mjs'
import { authorizationInputs, StateContextContractError, validateStateContextEnvelope } from '../helpers/state-context-contract-validator.mjs'

const SCRIPT = resolve(fileURLToPath(new URL('../../scripts/swarm-state-context.mjs', import.meta.url)))
const GOLDEN = JSON.parse(readFileSync(new URL('../fixtures/swarm-state-context/golden.json', import.meta.url), 'utf8'))
const V1_ID = '11111111-2222-4333-8444-555555555555'
const V2_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const COVERED_PATHS = [
  'queue/context.json',
  'sessions/context.json',
  'plans/context.json',
  'overnight/context.json',
  'relay/context.json',
  'lifecycle-transitions.jsonl'
]

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'swarm-state-context-'))
  const root = join(base, 'state')
  const witnessRoot = join(base, 'witness')
  const manifestRoot = join(base, 'manifest')
  mkdirSync(join(root, 'active', 'queue', 'active'), { recursive: true })
  mkdirSync(witnessRoot, { recursive: true })
  mkdirSync(manifestRoot, { recursive: true })
  return {
    base, root, witnessRoot, manifestRoot,
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

function envFor(fx, extra = {}) {
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: fx.base,
    SWARM_STATE_DIR: fx.root,
    SWARM_MIGRATION_WITNESS_ROOT: fx.witnessRoot,
    SWARM_MIGRATION_MANIFEST_ROOT: fx.manifestRoot,
    ...extra
  }
  if (!Object.hasOwn(extra, 'INVOCATION_ID')) delete env.INVOCATION_ID
  return env
}

function writeV1(fx) {
  const entries = COVERED_PATHS.map((rel_path) => ({
    rel_path, file_type: 'file', sha256: DIGEST_A
  }))
  const manifestDigest = computeMigrationManifestV1Digest(COVERED_PATHS.map((path) => [path, DIGEST_A]))
  const manifest = {
    schema_version: '1.0.0',
    operation_id: V1_ID,
    snapshot_scope: 'partial_mutable_state_only',
    excluded_paths: [],
    entries,
    file_count: entries.length,
    manifest_digest: manifestDigest
  }
  writeFileSync(join(fx.manifestRoot, 'pre-migration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  const record = {
    schema_version: '1.0.0',
    operation_id: V1_ID,
    manifest_digest: manifestDigest,
    cutover_at: '2026-12-04T07:50:00Z'
  }
  writeFileSync(join(fx.root, 'active', '.migration-cutover-v1.json'), JSON.stringify(record, null, 2) + '\n')
  writeFileSync(join(fx.witnessRoot, 'cutover-commit-witness.json'), JSON.stringify(record, null, 2) + '\n')
  return { manifestDigest, record }
}

function writeV2(fx, parentManifestDigest, { parentOperationId = V1_ID } = {}) {
  const receipt = {
    schema_version: '1.0.0',
    generation: 2,
    operation_id: V2_ID,
    parent_operation_id: V1_ID,
    parent_manifest_digest: parentManifestDigest,
    c1_journal_rel: 'c1-rebase-journal.jsonl',
    files: [{}, {}, {}, {}, {}],
    sqlite: { verified: true }
  }
  const receiptBytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n')
  const receiptDigest = sha256Buffer(receiptBytes)
  writeFileSync(join(fx.manifestRoot, 'c1-reconciliation-receipt.json'), receiptBytes)

  const entries = COVERED_PATHS.map((rel_path) => ({
    rel_path, file_type: 'file', sha256: DIGEST_B
  }))
  const tuples = COVERED_PATHS.map((path) => [path, DIGEST_B])
  const manifestDigest = computeMigrationManifestV2Digest({
    parent_operation_id: parentOperationId,
    parent_manifest_digest: parentManifestDigest,
    reconciliation_receipt_digest: receiptDigest,
    entries: tuples
  })
  const manifest = {
    schema_version: '2.0.0',
    generation: 2,
    operation_id: V2_ID,
    parent_operation_id: parentOperationId,
    parent_manifest_digest: parentManifestDigest,
    snapshot_scope: 'partial_mutable_state_only',
    excluded_paths: [],
    reconciliation_receipt_digest: receiptDigest,
    entries,
    file_count: entries.length,
    manifest_digest: manifestDigest
  }
  writeFileSync(join(fx.manifestRoot, 'pre-migration-manifest-v2.json'), JSON.stringify(manifest, null, 2) + '\n')

  const record = {
    schema_version: '2.0.0',
    generation: 2,
    operation_id: V2_ID,
    parent_operation_id: parentOperationId,
    parent_manifest_digest: parentManifestDigest,
    manifest_digest: manifestDigest,
    reconciliation_receipt_digest: receiptDigest,
    cutover_at: '2026-12-05T07:50:00Z'
  }
  writeFileSync(join(fx.root, 'active', '.migration-cutover-v2.json'), JSON.stringify(record, null, 2) + '\n')
  writeFileSync(join(fx.witnessRoot, 'cutover-commit-witness-v2.json'), JSON.stringify(record, null, 2) + '\n')
  return { manifestDigest, record }
}

function projection(context) {
  return {
    schemaVersion: context.schemaVersion,
    layout: context.layout,
    generation: context.generation,
    source: context.source,
    authority: context.authority.state,
    diagnostics: context.diagnostics.map((item) => item.code),
    canProceed: context.canProceed
  }
}

function assertGolden(name, context) {
  assert.deepEqual(projection(context), GOLDEN.cases[name], name)
}

function runCli(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env })
}

test('golden: implicit no-marker diagnostic is a labeled legacy view, not operational authority', () => {
  const fx = fixture()
  try {
    const context = resolveStateContext({ env: envFor(fx), operation: 'diagnostic' })
    assertGolden('implicit_no_marker_diagnostic', context)
    assert.equal(context.paths.queueActiveDir, join(fx.root, 'queue', 'active'))
  } finally { fx.cleanup() }
})

test('golden: explicit canonical selection without marker is a candidate, not verified authority', () => {
  const fx = fixture()
  try {
    const context = resolveStateContext({
      env: envFor(fx),
      cli: { stateLayout: 'canonical', migrationGeneration: '2' }
    })
    assertGolden('explicit_canonical_unverified', context)
    assert.equal(context.paths.queueActiveDir, join(fx.root, 'active', 'queue', 'active'))
  } finally { fx.cleanup() }
})

test('golden: valid V1 marker and witness identify legacy generation 1', () => {
  const fx = fixture()
  try {
    writeV1(fx)
    const context = resolveStateContext({ env: envFor(fx), verify: 'identify' })
    assertGolden('v1_marker_identified', context)
    assert.equal(context.authority.operationId, V1_ID)
  } finally { fx.cleanup() }
})

test('golden: V1 authority cannot authorize an explicit canonical generation-2 request', () => {
  const fx = fixture()
  try {
    writeV1(fx)
    const context = resolveStateContext({
      env: envFor(fx),
      cli: { stateLayout: 'canonical', migrationGeneration: '2' },
      operation: 'read-sensitive',
      verify: 'authorize'
    })
    assertGolden('v1_cannot_authorize_generation2', context)
  } finally { fx.cleanup() }
})

test('golden: both markers with an invalid V2 parent block without V1 fallback', () => {
  const fx = fixture()
  try {
    const parent = writeV1(fx)
    writeV2(fx, parent.manifestDigest, { parentOperationId: '99999999-2222-4333-8444-555555555555' })
    const context = resolveStateContext({ env: envFor(fx), verify: 'identify' })
    assertGolden('v2_invalid_parent_no_v1_fallback', context)
  } finally { fx.cleanup() }
})

test('golden: complete V1 -> V2 evidence chain verifies canonical generation 2', () => {
  const fx = fixture()
  try {
    const parent = writeV1(fx)
    writeV2(fx, parent.manifestDigest)
    for (let i = 0; i < 56; i += 1) {
      writeFileSync(join(fx.root, 'active', 'queue', 'active', `task-${String(i + 1).padStart(2, '0')}.json`), JSON.stringify({ id: i + 1 }) + '\n')
    }
    const context = resolveStateContext({
      env: envFor(fx),
      operation: 'read-sensitive',
      verify: 'authorize'
    })
    assertGolden('canonical_generation2_verified', context)
    assert.equal(context.authority.generation, 2)
    assert.equal(context.legacy.present, false)
    assert.equal(context.legacy.queueRecords, 0)
    assert.equal(context.paths.queueActiveDir, join(fx.root, 'active', 'queue', 'active'))
    assert.equal(readdirSync(context.paths.queueActiveDir).filter((name) => name.endsWith('.json')).length, 56)
  } finally { fx.cleanup() }
})

test('legacy fixture reports 30 shadow queue records and requires --allow-legacy for reads', () => {
  const fx = fixture()
  try {
    mkdirSync(join(fx.root, 'queue', 'active'), { recursive: true })
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(join(fx.root, 'queue', 'active', `legacy-${i + 1}.json`), '{}\n')
    }
    writeV1(fx)
    const blocked = resolveStateContext({
      env: envFor(fx),
      operation: 'read-state',
      verify: 'identify'
    })
    assert.equal(blocked.canProceed, false)
    const allowed = resolveStateContext({
      env: envFor(fx),
      operation: 'read-state',
      verify: 'identify',
      allowLegacy: true
    })
    assert.equal(allowed.canProceed, true)
    assert.equal(allowed.legacy.queueRecords, 30)
  } finally { fx.cleanup() }
})

test('legacy generation 1 is never sufficient for sensitive reads', () => {
  const fx = fixture()
  try {
    writeV1(fx)
    const context = resolveStateContext({
      env: envFor(fx),
      operation: 'read-sensitive',
      verify: 'authorize'
    })
    assert.equal(context.canProceed, false)
    assert.equal(context.requiredAction, 'canonical-generation-2')
  } finally { fx.cleanup() }
})

test('systemd provenance is explicit and operational use requires a layout', () => {
  const fx = fixture()
  try {
    const env = envFor(fx, { INVOCATION_ID: 'test-invocation-id' })
    const missing = resolveStateContext({ env })
    assert.equal(missing.provenance.systemd, true)
    assert.equal(missing.provenance.invocationId, 'test-invocation-id')
    assert.equal(missing.layout, null)
    assert.equal(missing.canProceed, true)
    assert.equal(missing.requiredAction, 'explicit-layout')
    assert.ok(missing.diagnostics.some((item) => item.code === 'state_layout_required_under_systemd'))
    const configured = resolveStateContext({
      env: { ...env, SWARM_STATE_LAYOUT: 'canonical', SWARM_MIGRATION_GENERATION: '2' }
    })
    assert.equal(configured.source, 'unit-env')
    assert.equal(configured.layout, 'canonical')

    const generationOnly = resolveStateContext({
      env: { ...env, SWARM_MIGRATION_GENERATION: '2' }
    })
    assert.equal(generationOnly.layout, null)
    assert.equal(generationOnly.generation, 2)
    assert.equal(generationOnly.paths.queueActiveDir, join(fx.root, 'active', 'queue', 'active'))
  } finally { fx.cleanup() }
})

test('canonical environment beats legacy alias; conflicting aliases fail closed', () => {
  const fx = fixture()
  try {
    const env = envFor(fx, {
      SWARM_STATE_ROOT: join(fx.base, 'other'),
      SWARM_STATE_LAYOUT: 'canonical',
      SWARM_MIGRATION_GENERATION: '2'
    })
    const context = resolveStateContext({ env, operation: 'read-state' })
    assert.ok(context.diagnostics.some((item) => item.code === 'state_alias_conflict'))
    assert.equal(context.canProceed, false)
    assert.equal(context.requiredAction, 'resolve-env-alias-conflict')
  } finally { fx.cleanup() }
})

test('legacy alias alone is recorded as source and provenance', () => {
  const fx = fixture()
  try {
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: fx.base,
      SWARM_STATE_ROOT: fx.root,
      SWARM_STATE_LAYOUT: 'canonical',
      SWARM_MIGRATION_GENERATION: '2'
    }
    const context = resolveStateContext({ env })
    assert.equal(context.root, fx.root)
    assert.equal(context.source, 'env-alias')
    assert.equal(context.aliasUsed, true)
    assert.ok(context.diagnostics.some((item) => item.code === 'state_alias_used'))
  } finally { fx.cleanup() }
})

test('CLI root/layout/generation override process environment in order', () => {
  const fx = fixture()
  try {
    const cliRoot = join(fx.base, 'cli-root')
    mkdirSync(cliRoot)
    const context = resolveStateContext({
      env: envFor(fx, { INVOCATION_ID: 'unit-123', SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '1' }),
      cli: { stateRoot: cliRoot, stateLayout: 'canonical', migrationGeneration: '2' }
    })
    assert.equal(context.root, cliRoot)
    assert.equal(context.layout, 'canonical')
    assert.equal(context.generation, 2)
    assert.equal(context.source, 'cli')
    assert.equal(context.provenance.systemd, true)
  } finally { fx.cleanup() }
})

test('CLI --json, --print and --null expose deterministic context fields', () => {
  const fx = fixture()
  try {
    const env = envFor(fx)
    const json = runCli(['--json', '--state-layout', 'canonical', '--migration-generation', '2'], env)
    assert.equal(json.status, 0, json.stderr)
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.layout, 'canonical')
    assert.equal(parsed.paths.queueActiveDir, join(fx.root, 'active', 'queue', 'active'))

    const printed = runCli(['--print', 'queueActive', '--state-layout', 'canonical', '--migration-generation', '2'], env)
    assert.equal(printed.status, 0, printed.stderr)
    assert.equal(printed.stdout, join(fx.root, 'active', 'queue', 'active') + '\n')

    const nul = runCli(['--null', '--state-layout', 'canonical', '--migration-generation', '2'], env)
    assert.equal(nul.status, 0, nul.stderr)
    assert.ok(nul.stdout.includes('paths.queueActiveDir=' + join(fx.root, 'active', 'queue', 'active') + '\0'))
    assert.ok(nul.stdout.endsWith('\0'))
  } finally { fx.cleanup() }
})

test('shell output is allowlisted and safe to evaluate in dash, bash, and zsh', () => {
  const fx = fixture()
  const sentinel = join(tmpdir(), `swarm-s1-injection-${process.pid}-${Date.now()}`)
  const evilRoot = join(fx.base, `evil'; touch ${sentinel}; #`)
  try {
    mkdirSync(evilRoot, { recursive: true })
    const env = envFor(fx, { SWARM_STATE_DIR: evilRoot })
    const shellOutput = runCli(['--shell', '--state-layout', 'legacy', '--migration-generation', '1'], env)
    assert.equal(shellOutput.status, 0, shellOutput.stderr)
    assert.equal(shellOutput.stdout.split('\n')[0], "SWARM_CTX_SCHEMA='1'")
    assert.equal(shellOutput.stdout.includes(evilRoot), false)
    assert.doesNotMatch(shellOutput.stdout, /[$`]/)
    assert.equal(shellOutput.stdout.includes('export '), false)
    const shells = ['/bin/dash', '/bin/bash', '/usr/bin/zsh'].filter((shell) => {
      const probe = spawnSync(shell, ['--version'], { encoding: 'utf8' })
      return !probe.error
    })
    assert.ok(shells.includes('/bin/dash'))
    assert.ok(shells.includes('/bin/bash'))
    for (const shell of shells) {
      const script = [
        'set -eu',
        'ctx=',
        'ctx=$(node "$STATE_CONTEXT_SCRIPT" --shell --state-layout legacy --migration-generation 1) || exit 41',
        '[ -n "$ctx" ] || exit 42',
        "first=$(printf '%s\\n' \"$ctx\" | head -n 1)",
        "[ \"$first\" = \"SWARM_CTX_SCHEMA='1'\" ] || exit 43",
        'eval "$ctx"',
        '[ "$SWARM_CTX_SCHEMA" = 1 ]',
        '[ "$SWARM_CTX_LAYOUT" = legacy ]',
        '[ "$SWARM_CTX_CAN_PROCEED" = 1 ]'
      ].join('\n')
      const result = spawnSync(shell, ['-c', script], {
        encoding: 'utf8',
        env: { ...env, STATE_CONTEXT_SCRIPT: SCRIPT }
      })
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`)
    }
    assert.equal(existsSync(sentinel), false, 'untrusted state root must never reach eval')
  } finally { fx.cleanup() }
})

test('failed shell resolution emits zero stdout bytes before non-zero exit', () => {
  const fx = fixture()
  try {
    const result = runCli([
      '--shell', '--operation', 'mutate',
      '--state-layout', 'canonical', '--migration-generation', '2'
    ], envFor(fx))
    assert.equal(result.status, 78)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.trim(), 'state_context_not_authorized')
  } finally { fx.cleanup() }
})

test('path traversal and symlink escape are rejected', () => {
  const fx = fixture()
  try {
    assert.throws(
      () => resolveStateContext({ env: envFor(fx), cli: { stateRoot: '../escape' } }),
      (error) => error.code === 'state_root_not_absolute'
    )
    const outside = join(fx.base, 'outside')
    mkdirSync(outside)
    rmSync(join(fx.root, 'active'), { recursive: true, force: true })
    symlinkSync(outside, join(fx.root, 'active'))
    assert.throws(
      () => resolveStateContext({ env: envFor(fx), cli: { stateLayout: 'canonical', migrationGeneration: '2' } }),
      (error) => error.code === 'state_path_rejected'
    )
  } finally { fx.cleanup() }
})

test('newline-containing paths are rejected by scalar output modes', () => {
  const fx = fixture()
  try {
    const newlineRoot = join(fx.base, 'root\nwith-newline')
    mkdirSync(newlineRoot)
    const env = envFor(fx, { SWARM_STATE_DIR: newlineRoot })
    const printed = runCli(['--print', 'root'], env)
    assert.equal(printed.status, 78)
    assert.equal(printed.stdout, '')
    const nul = runCli(['--null'], env)
    assert.equal(nul.status, 78)
    assert.equal(nul.stdout, '')
  } finally { fx.cleanup() }
})


test('no-marker one-tree reads require explicit layout; both trees are ambiguous without it', () => {
  const fx = fixture()
  try {
    const oneTree = resolveStateContext({
      env: envFor(fx),
      cli: { stateLayout: 'canonical', migrationGeneration: '2' },
      operation: 'read-state'
    })
    assert.equal(oneTree.canProceed, true)
    assert.equal(oneTree.authority.state, 'candidate')
    assert.equal(oneTree.legacy.present, false)

    mkdirSync(join(fx.root, 'queue', 'active'), { recursive: true })
    const ambiguous = resolveStateContext({ env: envFor(fx), operation: 'read-state' })
    assert.equal(ambiguous.canProceed, false)
    assert.equal(ambiguous.layout, null)
    const explicit = resolveStateContext({
      env: envFor(fx),
      cli: { stateLayout: 'canonical', migrationGeneration: '2' },
      operation: 'read-state'
    })
    assert.equal(explicit.canProceed, true)
    assert.equal(explicit.legacy.present, true)
  } finally { fx.cleanup() }
})

test('corrupt marker and missing witness fail closed', () => {
  const fx = fixture()
  try {
    writeFileSync(join(fx.root, 'active', '.migration-cutover-v1.json'), '{corrupt')
    const corrupt = resolveStateContext({
      env: envFor(fx), verify: 'identify', operation: 'read-state', allowLegacy: true
    })
    assert.equal(corrupt.canProceed, false)
    assert.equal(corrupt.requiredAction, 'verify-authority')
    assert.ok(corrupt.diagnostics.some((item) => item.code === 'state_marker_invalid'))

    rmSync(join(fx.root, 'active', '.migration-cutover-v1.json'))
    writeV1(fx)
    rmSync(join(fx.witnessRoot, 'cutover-commit-witness.json'))
    const missingWitness = resolveStateContext({
      env: envFor(fx), verify: 'identify', operation: 'read-state', allowLegacy: true
    })
    assert.equal(missingWitness.canProceed, false)
    assert.equal(missingWitness.authority.state, 'none')
    assert.ok(missingWitness.diagnostics.some((item) => item.code === 'state_marker_witness_mismatch'))
  } finally { fx.cleanup() }
})

test('missing and corrupt V1 manifest evidence fail full authorization', () => {
  const missingFx = fixture()
  try {
    writeV1(missingFx)
    rmSync(join(missingFx.manifestRoot, 'pre-migration-manifest.json'))
    const missing = resolveStateContext({ env: envFor(missingFx), verify: 'authorize', operation: 'read-sensitive' })
    assert.equal(missing.canProceed, false)
    assert.ok(missing.diagnostics.some((item) => item.code === 'state_manifest_missing'))
  } finally { missingFx.cleanup() }

  const corruptFx = fixture()
  try {
    writeV1(corruptFx)
    const manifestPath = join(corruptFx.manifestRoot, 'pre-migration-manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.manifest_digest = 'c'.repeat(64)
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    const corrupt = resolveStateContext({ env: envFor(corruptFx), verify: 'authorize', operation: 'read-sensitive' })
    assert.equal(corrupt.canProceed, false)
    assert.ok(corrupt.diagnostics.some((item) => item.code === 'state_manifest_digest_mismatch'))
  } finally { corruptFx.cleanup() }
})

test('tampered V2 reconciliation receipt blocks canonical authorization', () => {
  const fx = fixture()
  try {
    const parent = writeV1(fx)
    writeV2(fx, parent.manifestDigest)
    const receiptPath = join(fx.manifestRoot, 'c1-reconciliation-receipt.json')
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    receipt.files[0] = { tampered: true }
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
    const context = resolveStateContext({
      env: envFor(fx),
      operation: 'read-sensitive',
      verify: 'authorize'
    })
    assert.equal(context.canProceed, false)
    assert.ok(context.diagnostics.some((item) => item.code === 'state_receipt_digest_mismatch'))
  } finally { fx.cleanup() }
})

test('whitespace-only state root is rejected without falling back to default', () => {
  const fx = fixture()
  try {
    assert.throws(
      () => resolveStateContext({ env: envFor(fx, { SWARM_STATE_DIR: '   ' }) }),
      (error) => error.code === 'state_root_invalid'
    )
  } finally { fx.cleanup() }
})

test('layout/generation conflicts remain diagnosable without breaking path construction', () => {
  const fx = fixture()
  try {
    const context = resolveStateContext({
      env: envFor(fx, { SWARM_STATE_LAYOUT: 'legacy', SWARM_MIGRATION_GENERATION: '2' }),
      operation: 'diagnostic'
    })
    assert.equal(context.layout, 'legacy')
    assert.equal(context.generation, 2)
    assert.equal(context.canProceed, true)
    assert.equal(context.requiredAction, 'explicit-layout')
    assert.ok(context.diagnostics.some((item) => item.code === 'state_layout_generation_mismatch'))
    assert.equal(context.paths.queueActiveDir, join(fx.root, 'queue', 'active'))
  } finally { fx.cleanup() }
})

test('derived SWARM_CTX variables are output-only and never influence resolution', () => {
  const fx = fixture()
  try {
    const context = resolveStateContext({
      env: envFor(fx, {
        SWARM_CTX_LAYOUT: 'canonical',
        SWARM_CTX_GENERATION: '2',
        SWARM_CTX_CAN_PROCEED: '1'
      }),
      operation: 'diagnostic'
    })
    assert.equal(context.layout, 'legacy')
    assert.equal(context.generation, 1)
    assert.equal(context.source, 'ambiguous')
    assert.ok(context.diagnostics.some((item) => item.code === 'state_layout_ambiguous'))
  } finally { fx.cleanup() }
})

test('verify=none leaves marker authority as candidate and does not infer a broken V2 chain', () => {
  const fx = fixture()
  try {
    const parent = writeV1(fx)
    writeV2(fx, parent.manifestDigest, { parentOperationId: '99999999-2222-4333-8444-555555555555' })
    const context = resolveStateContext({
      env: envFor(fx),
      operation: 'read-state',
      verify: 'none',
      allowLegacy: true
    })
    assert.equal(context.authority.state, 'candidate')
    assert.equal(context.canProceed, false)
    assert.equal(context.requiredAction, 'verify-authority')
    assert.ok(context.diagnostics.some((item) => item.code === 'state_authority_verification_required'))
    assert.equal(context.diagnostics.some((item) => item.code === 'state_authority_ambiguous'), false)
  } finally { fx.cleanup() }
})

function verifiedPayload(fx) {
  const parent = writeV1(fx)
  writeV2(fx, parent.manifestDigest)
  return JSON.parse(JSON.stringify(resolveStateContext({
    env: envFor(fx),
    operation: 'read-sensitive',
    verify: 'authorize'
  })))
}

test('schemaVersion: JSON envelope exposes exactly 14 fields', () => {
  const fx = fixture()
  try {
    const context = resolveStateContext({ env: envFor(fx) })
    assert.equal(context.schemaVersion, 1)
    assert.equal(Object.keys(context).length, 14)
  } finally { fx.cleanup() }
})

test('schemaVersion: --print returns the field', () => {
  const fx = fixture()
  try {
    const res = runCli(['--print', 'schemaVersion'], envFor(fx))
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, '1\n')
  } finally { fx.cleanup() }
})

test('schemaVersion: --null includes the field', () => {
  const fx = fixture()
  try {
    const res = runCli(['--null'], envFor(fx))
    assert.equal(res.status, 0, res.stderr)
    assert.ok(res.stdout.split('\0').includes('schemaVersion=1'))
  } finally { fx.cleanup() }
})

test('schemaVersion: --shell keeps the allowlist unchanged', () => {
  const fx = fixture()
  try {
    const res = runCli(['--shell'], envFor(fx))
    assert.equal(res.status, 0, res.stderr)
    const lines = res.stdout.trim().split('\n')
    assert.equal(lines.length, 10)
    assert.equal(lines[0], "SWARM_CTX_SCHEMA='1'")
  } finally { fx.cleanup() }
})

test('schemaVersion: a thrown resolver error keeps stdout empty and exits 78', () => {
  const fx = fixture()
  try {
    const res = runCli(['--operation', 'bogus'], envFor(fx))
    assert.equal(res.status, 78)
    assert.equal(res.stdout, '')
    assert.match(res.stderr, /state_operation_invalid/)
  } finally { fx.cleanup() }
})

test('schemaVersion: a blocked read still prints the context in JSON mode', () => {
  const fx = fixture()
  try {
    const res = runCli(['--json', '--operation', 'read-state'], envFor(fx))
    assert.equal(res.status, 78)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.canProceed, false)
    assert.equal(payload.schemaVersion, 1)
  } finally { fx.cleanup() }
})

test('schemaVersion: a blocked read prints output for --print and --null', () => {
  const fx = fixture()
  try {
    const printed = runCli(['--print', 'root', '--operation', 'read-state'], envFor(fx))
    assert.equal(printed.status, 78)
    assert.ok(printed.stdout.trim())
    const nulled = runCli(['--null', '--operation', 'read-state'], envFor(fx))
    assert.equal(nulled.status, 78)
    assert.ok(nulled.stdout.length > 0)
  } finally { fx.cleanup() }
})

test('schemaVersion: a blocked read in shell mode prints nothing', () => {
  const fx = fixture()
  try {
    const res = runCli(['--shell', '--operation', 'read-state'], envFor(fx))
    assert.equal(res.status, 78)
    assert.equal(res.stdout, '')
    assert.match(res.stderr, /state_context_not_authorized/)
  } finally { fx.cleanup() }
})

test('contract validator: accepts a verified v2 envelope', () => {
  const fx = fixture()
  try {
    const result = validateStateContextEnvelope(verifiedPayload(fx))
    assert.equal(result.ok, true, result.errors.join(','))
  } finally { fx.cleanup() }
})

test('contract validator: accepts null and valid UUID operation IDs', () => {
  const fx = fixture()
  try {
    const payload = verifiedPayload(fx)
    assert.match(payload.authority.operationId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
    assert.equal(validateStateContextEnvelope(payload).ok, true)
    payload.authority.operationId = null
    assert.equal(validateStateContextEnvelope(payload).ok, true)
  } finally { fx.cleanup() }
})

test('contract validator: rejects invalid envelopes', () => {
  const fx = fixture()
  try {
    const mutations = {
      missingSchemaVersion: (p) => { delete p.schemaVersion },
      badAuthority: (p) => { p.authority.state = 'trusted' },
      badLayout: (p) => { p.layout = 'shadow' },
      badGeneration: (p) => { p.generation = 3 },
      relativePath: (p) => { p.paths.queueDir = 'relative' },
      traversalPath: (p) => { p.paths.queueDir = '/state/../etc' },
      newlinePath: (p) => { p.paths.queueDir = '/state/bad\npath' },
      badCanProceed: (p) => { p.canProceed = 'true' },
      badRequiredAction: (p) => { p.requiredAction = 'Verify Authority' },
      numericRequiredAction: (p) => { p.requiredAction = 5 },
      nonUuidOperationId: (p) => { p.authority.operationId = 'not-a-uuid' },
      badClassifications: (p) => { p.paths.pathClassifications = ['x'] },
      badUnresolved: (p) => { p.paths.unresolvedPathKeys = 'x' },
      unresolvedNotClassified: (p) => { p.paths.pathClassifications.queueDir = 'shared_root'; p.paths.unresolvedPathKeys = ['queueDir'] },
      unresolvedMissingFromList: (p) => { p.paths.pathClassifications.queueDir = 'unresolved'; p.paths.unresolvedPathKeys = [] },
      unresolvedUnknownKey: (p) => { p.paths.unresolvedPathKeys = ['nope'] },
      unresolvedDuplicate: (p) => { p.paths.pathClassifications.queueDir = 'unresolved'; p.paths.unresolvedPathKeys = ['queueDir', 'queueDir'] }
    }
    for (const [name, mutate] of Object.entries(mutations)) {
      const payload = verifiedPayload(fx)
      mutate(payload)
      const result = validateStateContextEnvelope(payload)
      assert.equal(result.ok, false, name)
    }
  } finally { fx.cleanup() }
})

test('authorizationInputs: projects exactly six N2 inputs', () => {
  const fx = fixture()
  try {
    const payload = verifiedPayload(fx)
    payload.authorityOverride = 'verified'
    payload.diagnostics.push({ code: 'extra', severity: 'info' })
    const inputs = authorizationInputs(payload)
    assert.deepEqual(Object.keys(inputs).sort(), ['authority', 'canProceed', 'generation', 'layout', 'operation', 'schemaVersion'])
    assert.equal(Object.hasOwn(inputs, 'authorityOverride'), false)
  } finally { fx.cleanup() }
})

test('authorizationInputs: rejects malformed payloads', () => {
  const fx = fixture()
  try {
    const cases = [
      (p) => { delete p.authority },
      (p) => { p.authority.state = 7 },
      (p) => { p.canProceed = 'true' }
    ]
    for (const mutate of cases) {
      const payload = verifiedPayload(fx)
      mutate(payload)
      assert.throws(() => authorizationInputs(payload), StateContextContractError)
    }
  } finally { fx.cleanup() }
})

test('contract validator: source stays independent', () => {
  const source = readFileSync(new URL('../helpers/state-context-contract-validator.mjs', import.meta.url), 'utf8')
  assert.equal(source.includes('swarm-state-context.mjs'), false)
  assert.equal(source.includes('swarm_state_context'), false)
})

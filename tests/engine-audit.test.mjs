import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ENGINE_CATALOG, ENGINE_MODES, validateEngineCatalog } from '../apps/api/src/engineCatalog.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const AUDIT_SCRIPT = path.join(ROOT, 'scripts', 'engine-audit.mjs')

const MODES = new Set(ENGINE_MODES)
const MUTATING_MODES = new Set(['governed_mutation', 'execution', 'mixed'])

function engine(overrides = {}) {
  return {
    id: 'test-engine',
    name: 'Test Engine',
    layer: 'test',
    mode: 'read_only',
    authority: 'none',
    readOnlyByDefault: true,
    requiresAuthorization: false,
    owns: ['package.json'],
    entrypoints: [],
    stateStores: ['none'],
    boundary: 'Test only.',
    dependsOn: [],
    ...overrides,
  }
}

function runAudit(args = []) {
  return spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env },
  })
}

function codes(report) {
  return report.issues.map((issue) => issue.code)
}

function tempDir(t, prefix = 'engine-audit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('scripts/engine-audit.mjs / engineCatalog', () => {
  test('reports the real catalog as valid with consistent counts', () => {
    const report = validateEngineCatalog({ rootDir: ROOT })

    assert.equal(report.ok, true, JSON.stringify(report.issues))
    assert.deepEqual(report.issues, [])
    assert.equal(report.engineCount, ENGINE_CATALOG.length)
    assert.equal(report.ownedModuleCount, new Set(ENGINE_CATALOG.flatMap((e) => e.owns)).size)
    assert.ok(ENGINE_CATALOG.length >= 15, 'catalog should still carry the full engine inventory')
    assert.equal(new Set(ENGINE_CATALOG.map((e) => e.id)).size, ENGINE_CATALOG.length, 'engine ids must be unique')
  })

  test('real catalog satisfies the authority and path contracts per engine', () => {
    const problems = []
    for (const item of ENGINE_CATALOG) {
      if (typeof item.id !== 'string' || !/^[a-z][a-z0-9-]+$/.test(item.id)) problems.push(`bad id: ${item.id}`)
      if (!MODES.has(item.mode)) problems.push(`bad mode: ${item.id}`)
      if (typeof item.authority !== 'string' || !item.authority) problems.push(`bad authority: ${item.id}`)
      if (typeof item.readOnlyByDefault !== 'boolean') problems.push(`bad readOnlyByDefault: ${item.id}`)
      if (typeof item.requiresAuthorization !== 'boolean') problems.push(`bad requiresAuthorization: ${item.id}`)
      if (!Array.isArray(item.owns) || item.owns.length === 0) problems.push(`no owns: ${item.id}`)
      if (item.readOnlyByDefault === true && item.mode !== 'read_only' && MUTATING_MODES.has(item.mode) && item.authority === 'none') {
        problems.push(`over-broad read-only assumption: ${item.id}`)
      }
      for (const relativePath of [...item.owns, ...(item.entrypoints ?? [])]) {
        if (relativePath.startsWith('/') || relativePath.split('/').includes('..')) problems.push(`unsafe path: ${item.id} -> ${relativePath}`)
      }
      if (item.mode === 'read_only' && item.readOnlyByDefault !== true) problems.push(`read-only not default: ${item.id}`)
    }
    assert.deepEqual(problems, [])
  })

  test('CLI default output prints a PASS summary and one line per engine', () => {
    const result = runAudit()
    assert.equal(result.status, 0, result.stderr)

    const report = validateEngineCatalog({ rootDir: ROOT })
    assert.match(result.stdout, new RegExp(`^Engine catalog PASS: ${report.engineCount} engines, ${report.ownedModuleCount} owned modules\\n`, 'm'))

    for (const item of ENGINE_CATALOG) {
      assert.match(result.stdout, new RegExp(`^- ${item.id}: ${item.layer}/${item.mode}; authority=${item.authority}; modules=${item.owns.length}$`, 'm'))
    }
    assert.equal((result.stdout.match(/^! /g) ?? []).length, 0, 'PASS output must not list issues')
    assert.equal(result.stderr, '')
  })

  test('CLI --json emits the same report plus the full catalog', () => {
    const result = runAudit(['--json'])
    assert.equal(result.status, 0, result.stderr)

    const payload = JSON.parse(result.stdout)
    const report = validateEngineCatalog({ rootDir: ROOT })
    assert.equal(payload.ok, true)
    assert.equal(payload.version, report.version)
    assert.equal(payload.engineCount, report.engineCount)
    assert.equal(payload.ownedModuleCount, report.ownedModuleCount)
    assert.deepEqual(payload.issues, [])
    assert.deepEqual(payload.engines, ENGINE_CATALOG)
  })

  test('validation is deterministic and does not mutate the catalog', () => {
    const snapshot = JSON.parse(JSON.stringify(ENGINE_CATALOG))
    const first = validateEngineCatalog({ rootDir: ROOT })
    const second = validateEngineCatalog({ rootDir: ROOT })

    assert.deepEqual(first, second)
    assert.deepEqual(JSON.parse(JSON.stringify(ENGINE_CATALOG)), snapshot)
  })

  test('checkFiles controls whether owned/entrypoint paths must exist', (t) => {
    const dir = tempDir(t)
    const catalog = [
      engine({ id: 'ghost-engine', owns: ['missing/owned.js'], entrypoints: ['missing/entry.mjs'] }),
    ]

    const missing = validateEngineCatalog({ rootDir: dir, catalog, checkFiles: true })
    assert.equal(missing.ok, false)
    assert.deepEqual(codes(missing), ['catalog_path_missing', 'catalog_path_missing'])
    assert.deepEqual(missing.issues.map((i) => i.path).sort(), ['missing/entry.mjs', 'missing/owned.js'])

    const tolerant = validateEngineCatalog({ rootDir: dir, catalog, checkFiles: false })
    assert.equal(tolerant.ok, true)
    assert.equal(tolerant.ownedModuleCount, 1)
  })

  test('rejects invalid engine ids, modes, authority contracts and empty ownership', () => {
    const catalog = [
      engine({ id: 'Bad_Id', owns: ['package.json'] }),
      engine({ id: 'bad-mode', mode: 'sometimes' }),
      engine({ id: 'no-contract', requiresAuthorization: null, readOnlyByDefault: 'yes' }),
      engine({ id: 'no-owns', owns: [] }),
    ]

    const report = validateEngineCatalog({ rootDir: ROOT, catalog, checkFiles: false })
    assert.equal(report.ok, false)

    const found = codes(report)
    assert.ok(found.includes('invalid_engine_id'))
    assert.ok(found.includes('invalid_engine_mode'))
    assert.ok(found.includes('missing_authority_contract'))
    assert.ok(found.includes('missing_owned_modules'))
    assert.equal(report.engineCount, catalog.length)
  })

  test('rejects duplicate engine ids', () => {
    const catalog = [
      engine({ id: 'dup-engine', owns: ['package.json'] }),
      engine({ id: 'dup-engine', owns: ['apps/api/src/engineCatalog.js'] }),
    ]

    const report = validateEngineCatalog({ rootDir: ROOT, catalog, checkFiles: false })
    assert.equal(report.ok, false)
    assert.deepEqual(codes(report), ['duplicate_engine_id'])
    assert.equal(report.issues[0].engineId, 'dup-engine')
  })

  test('rejects absolute and parent-traversal catalog paths', () => {
    const catalog = [
      engine({ id: 'path-engine', owns: ['/etc/passwd', '../escape.js'], entrypoints: ['ok/relative.js'] }),
    ]

    const report = validateEngineCatalog({ rootDir: ROOT, catalog, checkFiles: true })
    assert.equal(report.ok, false)

    const unsafe = report.issues.filter((issue) => issue.code === 'unsafe_catalog_path')
    assert.deepEqual(unsafe.map((i) => i.path), ['/etc/passwd', '../escape.js'])
    assert.equal(report.issues.some((issue) => issue.code === 'catalog_path_missing' && issue.path === 'ok/relative.js'), true)
  })

  test('rejects modules and entrypoints owned by more than one engine', () => {
    const catalog = [
      engine({ id: 'owner-a', owns: ['shared/owned.js', 'own/a.js'], entrypoints: ['shared/entry.mjs'] }),
      engine({ id: 'owner-b', owns: ['shared/owned.js', 'own/b.js'], entrypoints: ['shared/entry.mjs'] }),
    ]

    const report = validateEngineCatalog({ rootDir: ROOT, catalog, checkFiles: false })
    assert.equal(report.ok, false)

    const moduleOwners = report.issues.filter((i) => i.code === 'multiple_module_owners')
    const entrypointOwners = report.issues.filter((i) => i.code === 'multiple_entrypoint_owners')
    assert.equal(moduleOwners.length, 1)
    assert.deepEqual(moduleOwners[0].owners, ['owner-a', 'owner-b'])
    assert.equal(entrypointOwners.length, 1)
    assert.deepEqual(entrypointOwners[0].owners, ['owner-a', 'owner-b'])
    assert.equal(report.ownedModuleCount, 3)
  })

  test('rejects unknown, self and cyclic dependencies', () => {
    const catalog = [
      engine({ id: 'dep-root', owns: ['package.json'], dependsOn: ['no-such-engine'] }),
      engine({ id: 'dep-self', owns: ['package.json'], dependsOn: ['dep-self'] }),
      engine({ id: 'dep-c', owns: ['package.json'], dependsOn: ['dep-d'] }),
      engine({ id: 'dep-d', owns: ['package.json'], dependsOn: ['dep-c'] }),
    ]

    const report = validateEngineCatalog({ rootDir: ROOT, catalog, checkFiles: false })
    assert.equal(report.ok, false)

    const found = codes(report)
    assert.ok(found.includes('unknown_engine_dependency'))
    assert.ok(found.includes('self_dependency'))
    assert.ok(found.includes('dependency_cycle'))

    const cycle = report.issues.find((i) => i.code === 'dependency_cycle' && i.cycle?.includes('dep-c'))
    assert.ok(cycle, 'the 2-cycle should be reported with both members')
    assert.deepEqual(cycle.cycle.slice(0, 2), ['dep-c', 'dep-d'])
  })

  test('requires authorization for mutating engines and default-read-only for read-only engines', () => {
    const unlabeled = validateEngineCatalog({
      rootDir: ROOT,
      catalog: [engine({ id: 'silent-actor', mode: 'governed_mutation', authority: 'operator', requiresAuthorization: false })],
      checkFiles: false,
    })
    assert.equal(unlabeled.ok, false)
    assert.deepEqual(codes(unlabeled), ['mutating_or_execution_engine_without_authorization'])

    const notReadOnly = validateEngineCatalog({
      rootDir: ROOT,
      catalog: [engine({ id: 'lies-about-read-only', mode: 'read_only', readOnlyByDefault: false, requiresAuthorization: false })],
      checkFiles: false,
    })
    assert.equal(notReadOnly.ok, false)
    assert.deepEqual(codes(notReadOnly), ['read_only_engine_not_default_read_only'])

    const clean = validateEngineCatalog({ rootDir: ROOT, catalog: [engine({ id: 'quiet-engine', mode: 'execution', requiresAuthorization: true })], checkFiles: false })
    assert.equal(clean.ok, true, JSON.stringify(clean.issues))
    assert.equal(clean.engineCount, 1)
    assert.equal(clean.ownedModuleCount, 1)
  })
})
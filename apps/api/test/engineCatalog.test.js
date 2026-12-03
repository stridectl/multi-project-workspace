import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { ENGINE_CATALOG, ENGINE_CATALOG_VERSION, getEngine, getEngineCatalog, validateEngineCatalog } from '../src/engineCatalog.js'

const rootDir = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

test('engine catalog validates every canonical engine module and entrypoint', () => {
  const result = validateEngineCatalog({ rootDir })
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2))
  assert.equal(result.engineCount, ENGINE_CATALOG.length)
  assert.ok(result.ownedModuleCount >= 60)
})

test('engine catalog has stable unique ownership and dependency identities', () => {
  const ids = ENGINE_CATALOG.map((engine) => engine.id)
  assert.equal(new Set(ids).size, ids.length)
  const modules = ENGINE_CATALOG.flatMap((engine) => engine.owns)
  assert.equal(new Set(modules).size, modules.length)
  const entrypoints = ENGINE_CATALOG.flatMap((engine) => engine.entrypoints)
  assert.equal(new Set(entrypoints).size, entrypoints.length)
  assert.equal(ENGINE_CATALOG_VERSION, 'workspace-engine-catalog/v1')
})

test('execution engines are authorization-gated and discovery is read-only', () => {
  for (const engine of getEngineCatalog({ mode: 'execution' })) assert.equal(engine.requiresAuthorization, true, engine.id)
  for (const engine of getEngineCatalog({ layer: 'discovery' })) assert.equal(engine.readOnlyByDefault, true, engine.id)
})

test('catalog query APIs return immutable records without side effects', () => {
  const engine = getEngine('dispatch-execution')
  assert.ok(engine)
  assert.equal(Object.isFrozen(engine), true)
  assert.equal(Object.isFrozen(engine.owns), true)
  assert.equal(getEngine('not-a-real-engine'), null)
  assert.ok(getEngineCatalog({ layer: 'scheduling' }).length >= 2)
  assert.equal(getEngine('project-writer-leases').stateStores[0].includes('workspace.sqlite'), true)
  assert.equal(getEngine('legacy-permission-reference').authority, 'reference-only')
  assert.throws(() => { engine.owns.push('bad.js') }, TypeError)
})

test('catalog validator rejects duplicate owners, missing dependencies and unsafe paths', () => {
  const broken = [
    { id: 'one', name: 'One', layer: 'x', mode: 'read_only', authority: 'none', readOnlyByDefault: true, requiresAuthorization: false, owns: ['a.js'], entrypoints: [], dependsOn: [] },
    { id: 'two', name: 'Two', layer: 'x', mode: 'execution', authority: 'parent', readOnlyByDefault: true, requiresAuthorization: true, owns: ['a.js', '../escape.js'], entrypoints: [], dependsOn: ['missing'] }
  ]
  const result = validateEngineCatalog({ rootDir, catalog: broken, checkFiles: false })
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.code === 'multiple_module_owners'))
  assert.ok(result.issues.some((issue) => issue.code === 'unsafe_catalog_path'))
  assert.ok(result.issues.some((issue) => issue.code === 'unknown_engine_dependency'))
  const unguarded = [{ id: 'unsafe-engine', name: 'Unsafe', layer: 'x', mode: 'execution', authority: 'none', readOnlyByDefault: true, requiresAuthorization: false, owns: ['safe.js'], entrypoints: [], dependsOn: [] }]
  const unsafeResult = validateEngineCatalog({ rootDir, catalog: unguarded, checkFiles: false })
  assert.ok(unsafeResult.issues.some((issue) => issue.code === 'mutating_or_execution_engine_without_authorization'))
})

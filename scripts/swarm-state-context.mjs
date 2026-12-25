#!/usr/bin/env node
/**
 * Shared, read-only state-context resolver and output adapter.
 *
 * This is the S-1 authority for root/layout/generation resolution. It does not
 * write state and deliberately does not expose a swarm CLI wrapper (S-2).
 */
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_SWARM_STATE_ROOT, resolveSwarmStateEnv } from './env.mjs'
import { statePaths } from './swarm-state-paths.mjs'
import {
  CUTOVER_MARKER_REL,
  CUTOVER_MARKER_V2_REL,
  ResolverError,
  resolveAuthority,
  resolveAuthorityV2,
  resolveVerifiedCanonicalContext
} from './swarm-state-dual-resolver.mjs'

const SOURCE_VALUES = new Set([
  'cli', 'unit-env', 'unit-env-alias', 'env', 'env-alias',
  'default', 'detected-marker', 'ambiguous'
])
const LAYOUT_VALUES = new Set(['canonical', 'legacy'])
const GENERATION_VALUES = new Set(['1', '2'])
const OPERATIONS = new Set(['diagnostic', 'read-state', 'read-sensitive', 'mutate'])
const VERIFY_MODES = new Set(['none', 'identify', 'authorize'])
const SHELL_FIELDS = Object.freeze([
  ['SWARM_CTX_SCHEMA', () => '1'],
  ['SWARM_CTX_LAYOUT', (c) => c.layout || 'ambiguous'],
  ['SWARM_CTX_GENERATION', (c) => c.generation == null ? 'none' : String(c.generation)],
  ['SWARM_CTX_SOURCE', (c) => c.source],
  ['SWARM_CTX_ALIAS_USED', (c) => c.aliasUsed ? '1' : '0'],
  ['SWARM_CTX_SYSTEMD', (c) => c.provenance.systemd ? '1' : '0'],
  ['SWARM_CTX_AUTHORITY', (c) => c.authority.state],
  ['SWARM_CTX_CAN_PROCEED', (c) => c.canProceed ? '1' : '0'],
  ['SWARM_CTX_REQUIRED_ACTION', (c) => (c.requiredAction || '').replaceAll('_', '-')],
  ['SWARM_CTX_DIAGNOSTIC_CODES', (c) => c.diagnostics.map((d) => d.code).join(',')]
])
const SHELL_VALIDATORS = new Map([
  ['SWARM_CTX_SCHEMA', /^1$/],
  ['SWARM_CTX_LAYOUT', /^(canonical|legacy|ambiguous)$/],
  ['SWARM_CTX_GENERATION', /^(1|2|none)$/],
  ['SWARM_CTX_SOURCE', /^(cli|unit-env|unit-env-alias|env|env-alias|default|detected-marker|ambiguous)$/],
  ['SWARM_CTX_ALIAS_USED', /^(0|1)$/],
  ['SWARM_CTX_SYSTEMD', /^(0|1)$/],
  ['SWARM_CTX_AUTHORITY', /^(none|candidate|identified|verified)$/],
  ['SWARM_CTX_CAN_PROCEED', /^(0|1)$/],
  ['SWARM_CTX_REQUIRED_ACTION', /^(|[a-z0-9-]+)$/],
  ['SWARM_CTX_DIAGNOSTIC_CODES', /^(|[a-z0-9_,]+)$/]
])

function diagnostic(code, severity = 'warning', detail = null) {
  return Object.freeze({ code, severity, ...(detail ? { detail } : {}) })
}

function hasValue(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function safeRoot(raw) {
  if (typeof raw !== 'string' || !raw.trim() || /[\0\r\n]/.test(raw)) {
    throw new ResolverError('state_root_invalid')
  }
  const value = raw
  if (!isAbsolute(value)) throw new ResolverError('state_root_not_absolute')
  const normalized = resolve(value)
  if (normalized.split(/[\\/]+/).includes('..')) throw new ResolverError('state_path_rejected')
  let cursor = normalized
  const missing = []
  while (true) {
    try {
      return resolve(realpathSync(cursor), ...missing.reverse())
    } catch (error) {
      if (error.code !== 'ENOENT') throw new ResolverError('state_root_unavailable')
      const parent = dirname(cursor)
      if (parent === cursor) throw new ResolverError('state_root_unavailable')
      missing.push(basename(cursor))
      cursor = parent
    }
  }
}

function inspectRelativePath(root, relPath, { finalType = null } = {}) {
  const target = resolve(root, relPath)
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new ResolverError('state_path_rejected')
  }
  let cursor = root
  const parts = rel.split(sep)
  for (let index = 0; index < parts.length; index += 1) {
    cursor = resolve(cursor, parts[index])
    let st
    try { st = lstatSync(cursor) } catch (error) {
      if (error.code === 'ENOENT') return { exists: false, target }
      throw error
    }
    if (st.isSymbolicLink()) {
      let real
      try { real = realpathSync(cursor) } catch { throw new ResolverError('state_path_rejected') }
      const inside = relative(root, real)
      if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
        throw new ResolverError('state_path_rejected')
      }
      cursor = real
    }
    if (index < parts.length - 1 && !lstatSync(cursor).isDirectory()) {
      throw new ResolverError('state_path_component_invalid')
    }
    if (index === parts.length - 1 && finalType === 'file' && !lstatSync(cursor).isFile()) {
      throw new ResolverError('state_marker_not_regular')
    }
    if (index === parts.length - 1 && finalType === 'directory' && !lstatSync(cursor).isDirectory()) {
      throw new ResolverError('state_path_component_invalid')
    }
  }
  return { exists: true, target }
}

function markerExists(root, relPath) {
  return inspectRelativePath(root, relPath, { finalType: 'file' }).exists
}

function treePresent(root, relPath) {
  return inspectRelativePath(root, relPath, { finalType: 'directory' }).exists
}

function countLegacyQueueRecords(root) {
  const dir = resolve(root, 'queue', 'active')
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).length
  } catch {
    return 0
  }
}

function readMarkerJson(root, relPath) {
  try {
    return JSON.parse(readFileSync(resolve(root, relPath), 'utf8'))
  } catch (error) {
    throw new ResolverError('state_marker_invalid', error.code === 'ENOENT' ? 'marker_missing' : 'marker_unreadable')
  }
}

function addDiagnostic(list, code, severity = 'warning', detail = null) {
  if (!list.some((item) => item.code === code)) list.push(diagnostic(code, severity, detail))
}

function pathValue(object, dotted) {
  return dotted.split('.').reduce((value, key) => (
    value && Object.hasOwn(value, key) ? value[key] : undefined
  ), object)
}

function flattenContext(context) {
  const values = {
    schemaVersion: String(context.schemaVersion),
    root: context.root,
    layout: context.layout ?? 'ambiguous',
    generation: context.generation == null ? 'none' : String(context.generation),
    source: context.source,
    aliasUsed: context.aliasUsed ? '1' : '0',
    'provenance.systemd': context.provenance.systemd ? '1' : '0',
    'provenance.invocationId': context.provenance.invocationId || '',
    'authority.state': context.authority.state,
    'authority.generation': context.authority.generation == null ? 'none' : String(context.authority.generation),
    'authority.operationId': context.authority.operationId || '',
    'authority.manifestDigest': context.authority.manifestDigest || '',
    'legacy.present': context.legacy.present ? '1' : '0',
    'legacy.queueRecords': String(context.legacy.queueRecords),
    canProceed: context.canProceed ? '1' : '0',
    requiredAction: context.requiredAction || '',
    diagnostics: context.diagnostics.map((d) => d.code).join(',')
  }
  for (const [key, value] of Object.entries(context.paths || {})) {
    if (typeof value === 'string') values[`paths.${key}`] = value
  }
  return values
}

function checkDerivedPaths(root, paths) {
  for (const [name, value] of Object.entries(paths)) {
    if (typeof value !== 'string' || !isAbsolute(value)) continue
    const rel = relative(root, resolve(value))
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new ResolverError('state_path_rejected', `Resolved path escapes state root: ${name}`)
    }
    if (rel) inspectRelativePath(root, rel)
  }
}

export function resolveStateContext({
  env = process.env,
  cli = {},
  operation = 'diagnostic',
  verify = 'identify',
  allowLegacy = false
} = {}) {
  if (!OPERATIONS.has(operation)) throw new ResolverError('state_operation_invalid')
  if (!VERIFY_MODES.has(verify)) throw new ResolverError('state_verify_mode_invalid')

  const diagnostics = []
  const normalizedEnv = resolveSwarmStateEnv(env)
  for (const item of normalizedEnv.diagnostics.filter((entry) => entry.type === 'alias_conflict')) {
    addDiagnostic(diagnostics, 'state_alias_conflict', 'error', item.canonical)
  }
  const systemd = hasValue(env.INVOCATION_ID)
  const invocationId = systemd ? env.INVOCATION_ID : null

  let rootRaw
  let source = 'default'
  let aliasUsed = false
  if (cli.stateRoot !== undefined) {
    rootRaw = cli.stateRoot
    source = 'cli'
  } else if (Object.hasOwn(env, 'SWARM_STATE_DIR')) {
    rootRaw = env.SWARM_STATE_DIR
    source = systemd ? 'unit-env' : 'env'
  } else if (Object.hasOwn(env, 'SWARM_STATE_ROOT')) {
    rootRaw = env.SWARM_STATE_ROOT
    aliasUsed = true
    source = systemd ? 'unit-env-alias' : 'env-alias'
    addDiagnostic(diagnostics, 'state_alias_used')
  } else {
    rootRaw = DEFAULT_SWARM_STATE_ROOT
  }
  const root = safeRoot(rootRaw)

  const v1Present = markerExists(root, CUTOVER_MARKER_REL)
  const v2Present = markerExists(root, CUTOVER_MARKER_V2_REL)
  const markerPresent = v1Present || v2Present
  const witnessRoot = hasValue(env.SWARM_MIGRATION_WITNESS_ROOT)
    ? safeRoot(env.SWARM_MIGRATION_WITNESS_ROOT)
    : null
  const manifestRoot = hasValue(env.SWARM_MIGRATION_MANIFEST_ROOT)
    ? safeRoot(env.SWARM_MIGRATION_MANIFEST_ROOT)
    : null

  let markerLayout = null
  let markerGeneration = null
  let markerError = null
  if (v2Present) {
    markerLayout = 'canonical'
    markerGeneration = 2
    try {
      const rec = readMarkerJson(root, CUTOVER_MARKER_V2_REL)
      if (rec.schema_version !== '2.0.0' || rec.generation !== 2) throw new Error('invalid_v2_marker')
    } catch {
      markerError = 'state_marker_invalid'
    }
  } else if (v1Present) {
    markerLayout = 'legacy'
    markerGeneration = 1
    try {
      const rec = readMarkerJson(root, CUTOVER_MARKER_REL)
      if (rec.schema_version !== '1.0.0') throw new Error('invalid_v1_marker')
    } catch {
      markerError = 'state_marker_invalid'
    }
  }

  const explicitLayout = cli.stateLayout !== undefined || Object.hasOwn(env, 'SWARM_STATE_LAYOUT')
  const rawLayout = cli.stateLayout !== undefined ? cli.stateLayout : env.SWARM_STATE_LAYOUT
  let layout = null
  let layoutSource = null
  if (explicitLayout) {
    if (typeof rawLayout !== 'string' || !rawLayout.trim()) throw new ResolverError('state_layout_invalid')
    layout = rawLayout.trim().toLowerCase()
    if (!LAYOUT_VALUES.has(layout)) throw new ResolverError('state_layout_invalid')
    layoutSource = cli.stateLayout !== undefined ? 'cli' : (systemd ? 'unit-env' : 'env')
  } else if (markerLayout) {
    layout = markerLayout
    layoutSource = 'detected-marker'
  } else if (systemd) {
    addDiagnostic(diagnostics, 'state_layout_required_under_systemd', 'error')
  } else if (operation === 'diagnostic') {
    // Diagnostics may display a labeled legacy view, but this is not an
    // operational selection and never authorizes reads or writes.
    layout = 'legacy'
    layoutSource = 'ambiguous'
    addDiagnostic(diagnostics, 'state_layout_ambiguous')
  } else {
    addDiagnostic(diagnostics, 'state_layout_ambiguous', 'error')
  }

  let generation = null
  let generationExplicit = cli.migrationGeneration !== undefined || Object.hasOwn(env, 'SWARM_MIGRATION_GENERATION')
  const rawGeneration = cli.migrationGeneration !== undefined
    ? cli.migrationGeneration
    : env.SWARM_MIGRATION_GENERATION
  if (generationExplicit) {
    const normalized = String(rawGeneration ?? '').trim()
    if (!GENERATION_VALUES.has(normalized)) throw new ResolverError('state_generation_invalid')
    generation = Number(normalized)
  } else if (markerGeneration != null) {
    generation = markerGeneration
  } else if (layout) {
    generation = layout === 'canonical' ? 2 : 1
    addDiagnostic(diagnostics, 'state_generation_inferred_from_layout')
  }

  if (systemd && !explicitLayout) {
    addDiagnostic(diagnostics, 'state_layout_required_under_systemd', 'error')
  }
  if (markerError) addDiagnostic(diagnostics, markerError, 'error')
  // Both markers are not automatically ambiguous: a valid V2 chain may
  // supersede V1. If V2 verification fails, the V1 marker is never a fallback.
  if (markerLayout && layout && layout !== markerLayout) {
    const code = markerGeneration === 1 && layout === 'canonical' && generation === 2
      ? 'state_v1_cannot_authorize_generation2'
      : 'state_layout_generation_mismatch'
    addDiagnostic(diagnostics, code, 'error')
    markerError = code
  }
  if (markerGeneration != null && generation != null && markerGeneration !== generation) {
    const code = markerGeneration === 1 && generation === 2
      ? 'state_v1_cannot_authorize_generation2'
      : 'state_layout_generation_mismatch'
    addDiagnostic(diagnostics, code, 'error')
    markerError = code
  }
  if (layout && generation != null
    && ((layout === 'canonical' && generation !== 2) || (layout === 'legacy' && generation !== 1))) {
    addDiagnostic(diagnostics, 'state_layout_generation_mismatch', 'error')
    markerError = 'state_layout_generation_mismatch'
  }

  if (layoutSource === 'ambiguous') source = 'ambiguous'
  else if (cli.stateRoot !== undefined || cli.stateLayout !== undefined || cli.migrationGeneration !== undefined) source = 'cli'
  else if (source === 'env-alias' || source === 'unit-env-alias') { /* preserve alias provenance */ }
  else if (systemd && (Object.hasOwn(env, 'SWARM_STATE_LAYOUT') || Object.hasOwn(env, 'SWARM_MIGRATION_GENERATION'))) source = 'unit-env'
  else if (!systemd && (Object.hasOwn(env, 'SWARM_STATE_LAYOUT') || Object.hasOwn(env, 'SWARM_MIGRATION_GENERATION'))) source = 'env'
  else if (source === 'default' && markerLayout) source = 'detected-marker'

  const authority = {
    state: 'none',
    generation: markerGeneration,
    operationId: null,
    manifestDigest: null
  }
  if (markerPresent && !markerError) authority.state = 'candidate'
  if (markerPresent && !markerError && verify === 'none') {
    addDiagnostic(diagnostics, 'state_authority_verification_required')
  }
  if (markerPresent && !markerError && verify !== 'none') {
    try {
      if (!witnessRoot) throw new ResolverError('state_witness_root_missing')
      if (v2Present) {
        const parent = resolveAuthority({ stateRoot: root, witnessRoot })
        if (parent.authority !== 'canonical') throw new ResolverError('v1_parent_authority_required')
        const current = resolveAuthorityV2({ stateRoot: root, witnessRoot })
        if (current.parent_operation_id !== parent.operation_id
          || current.parent_manifest_digest !== parent.manifest_digest) {
          throw new ResolverError('v2_parent_authority_mismatch')
        }
        authority.operationId = current.operation_id
        authority.manifestDigest = current.manifest_digest
        authority.state = 'identified'
      } else {
        const current = resolveAuthority({ stateRoot: root, witnessRoot })
        authority.operationId = current.operation_id
        authority.manifestDigest = current.manifest_digest
        authority.state = 'identified'
      }
      if (verify === 'authorize') {
        if (!manifestRoot || !witnessRoot) throw new ResolverError('canonical_migration_context_missing')
        const verified = resolveVerifiedCanonicalContext({
          stateRoot: root,
          env: {
            ...env,
            SWARM_STATE_DIR: root,
            SWARM_STATE_LAYOUT: layout,
            SWARM_MIGRATION_GENERATION: String(generation),
            SWARM_MIGRATION_MANIFEST_ROOT: manifestRoot,
            SWARM_MIGRATION_WITNESS_ROOT: witnessRoot
          }
        })
        authority.state = 'verified'
        authority.generation = verified.generation
        authority.operationId = verified.authority.operation_id
        authority.manifestDigest = verified.authority.manifest_digest
      }
    } catch (error) {
      authority.state = 'none'
      addDiagnostic(diagnostics, mapAuthorityError(error), 'error')
    }
  }

  if (v1Present && v2Present && verify !== 'none'
    && authority.state !== 'identified' && authority.state !== 'verified') {
    addDiagnostic(diagnostics, 'state_authority_ambiguous', 'error')
    markerError = 'state_authority_ambiguous'
    authority.state = 'none'
  }
  if (!markerPresent) {
    addDiagnostic(diagnostics, 'state_authority_missing')
    authority.state = explicitLayout && !markerError ? 'candidate' : 'none'
  }

  // Path construction itself must always receive a valid layout/generation
  // pair, even when the caller's requested pair is conflicted or unresolved.
  // The returned context retains the unresolved/conflicted values separately.
  const pathLayout = layout || markerLayout || (generation === 2 ? 'canonical' : 'legacy')
  const pathGeneration = pathLayout === 'canonical' ? 2 : 1
  const paths = statePaths({
    ...env,
    SWARM_STATE_DIR: root,
    SWARM_STATE_LAYOUT: pathLayout,
    SWARM_MIGRATION_GENERATION: String(pathGeneration)
  })
  checkDerivedPaths(root, paths)

  const legacyPresent = treePresent(root, 'queue')
  const bothTrees = treePresent(root, 'queue') && treePresent(root, 'active/queue')
  if (!markerPresent && bothTrees) addDiagnostic(diagnostics, 'state_authority_missing')
  const context = {
    schemaVersion: 1,
    operation,
    root,
    layout: layout || (operation === 'diagnostic' && !systemd ? 'legacy' : null),
    generation,
    source: SOURCE_VALUES.has(source) ? source : 'ambiguous',
    aliasUsed,
    provenance: Object.freeze({ systemd, invocationId }),
    diagnostics,
    authority: Object.freeze(authority),
    paths,
    legacy: Object.freeze({ present: legacyPresent, queueRecords: countLegacyQueueRecords(root) }),
    canProceed: false,
    requiredAction: null
  }

  let canProceed = operation === 'diagnostic'
  let requiredAction = null
  if (operation === 'read-state') {
    const identified = authority.state === 'identified' || authority.state === 'verified'
    const explicitReadSelection = explicitLayout && !markerError
    canProceed = Boolean(layout && (
      identified
        ? (generation !== 1 || allowLegacy)
        : explicitReadSelection && (layout !== 'legacy' || allowLegacy)
    ))
    if (!canProceed) {
      requiredAction = markerPresent && !identified
        ? 'verify-authority'
        : layout === 'legacy' ? 'allow-legacy' : 'explicit-layout'
    }
  } else if (operation === 'read-sensitive' || operation === 'mutate') {
    canProceed = authority.state === 'verified' && generation === 2 && !markerError
    if (!canProceed) {
      requiredAction = !layout || generation == null
        ? 'explicit-layout'
        : generation !== 2 ? 'canonical-generation-2' : 'verify-authority'
    }
  }
  if (operation !== 'diagnostic' && diagnostics.some((item) => item.severity === 'error')) {
    canProceed = false
  }
  if (!requiredAction) {
    const codes = new Set(diagnostics.map((item) => item.code))
    if (codes.has('state_layout_ambiguous')
      || codes.has('state_layout_required_under_systemd')
      || codes.has('state_layout_generation_mismatch')
      || codes.has('state_v1_cannot_authorize_generation2')) {
      requiredAction = 'explicit-layout'
    } else if (codes.has('state_alias_conflict')) {
      requiredAction = 'resolve-env-alias-conflict'
    } else if (markerPresent && authority.state === 'none') {
      requiredAction = 'verify-authority'
    }
  }

  context.canProceed = canProceed
  context.requiredAction = requiredAction
  return Object.freeze(context)
}

function mapAuthorityError(error) {
  const code = error?.code || 'state_authority_verification_failed'
  const map = {
    v1_parent_authority_required: 'state_v2_parent_authority_invalid',
    v2_parent_authority_mismatch: 'state_v2_parent_authority_invalid',
    cutover_v2_mismatch: 'state_marker_witness_mismatch',
    cutover_witness_mismatch: 'state_marker_witness_mismatch',
    invalid_cutover_marker: 'state_marker_invalid',
    invalid_cutover_witness: 'state_witness_invalid',
    invalid_cutover_marker_v2: 'state_marker_invalid',
    invalid_cutover_witness_v2: 'state_witness_invalid',
    v2_authority_missing: 'state_witness_missing',
    canonical_migration_context_missing: 'state_manifest_context_missing',
    v1_manifest_missing: 'state_manifest_missing',
    v2_manifest_missing: 'state_manifest_missing',
    v1_manifest_digest_mismatch: 'state_manifest_digest_mismatch',
    v2_manifest_digest_mismatch: 'state_manifest_digest_mismatch',
    v2_receipt_missing: 'state_receipt_missing',
    v2_receipt_digest_mismatch: 'state_receipt_digest_mismatch',
    invalid_c1_receipt: 'state_receipt_invalid'
  }
  return map[code] || code.replace(/[^a-z0-9]+/gi, '_').toLowerCase()
}

function shellQuote(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new ResolverError('state_output_value_invalid')
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

export function renderStateContext(context, mode = 'json', field = null) {
  if (mode === 'json') return JSON.stringify(context, null, 2) + '\n'
  if (mode === 'shell') {
    if (!context.canProceed && context.operation !== 'diagnostic') throw new ResolverError('state_context_not_authorized')
    return SHELL_FIELDS.map(([name, getValue]) => {
      const value = String(getValue(context))
      const validator = SHELL_VALIDATORS.get(name)
      if (!validator.test(value)) throw new ResolverError('state_shell_value_rejected')
      return name + '=' + shellQuote(value)
    }).join('\n') + '\n'
  }
  if (mode === 'print') {
    if (!field) throw new ResolverError('state_print_field_required')
    const aliases = { queueActive: 'paths.queueActiveDir', queueRoot: 'paths.queueDir', identity: 'paths.identityDir' }
    const value = pathValue(context, aliases[field] || field)
    if (value === undefined || value === null || typeof value === 'object') throw new ResolverError('state_print_field_unknown')
    const rendered = String(value)
    if (/[\0\r\n]/.test(rendered)) throw new ResolverError('state_output_value_invalid')
    return rendered + '\n'
  }
  if (mode === 'null') {
    const flattened = flattenContext(context)
    return Object.entries(flattened).map(([key, value]) => {
      if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(key)) throw new ResolverError('state_null_key_invalid')
      if (/[\0\r\n]/.test(String(value))) throw new ResolverError('state_output_value_invalid')
      return key + '=' + String(value) + '\0'
    }).join('')
  }
  throw new ResolverError('state_output_mode_invalid')
}

function parseArgs(argv) {
  const cli = {}
  let operation = 'diagnostic'
  let verify = 'identify'
  let allowLegacy = false
  let mode = 'json'
  let field = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const take = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new ResolverError('state_context_argument_missing')
      return argv[++i]
    }
    if (arg === '--state-root') cli.stateRoot = take()
    else if (arg === '--state-layout') cli.stateLayout = take()
    else if (arg === '--migration-generation') cli.migrationGeneration = take()
    else if (arg === '--operation') operation = take()
    else if (arg === '--verify') verify = take()
    else if (arg === '--allow-legacy') allowLegacy = true
    else if (arg === '--json') mode = 'json'
    else if (arg === '--shell') mode = 'shell'
    else if (arg === '--print') { mode = 'print'; field = take() }
    else if (arg === '--null') mode = 'null'
    else throw new ResolverError('state_context_argument_unknown')
  }
  return { cli, operation, verify, allowLegacy, mode, field }
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv)
    const context = resolveStateContext(args)
    const output = renderStateContext(context, args.mode, args.field)
    process.stdout.write(output)
    if (!context.canProceed && args.operation !== 'diagnostic') process.exitCode = 78
  } catch (error) {
    // No partial stdout is ever emitted: rendering completes before this write.
    process.stderr.write((error?.code || 'state_context_failed') + '\n')
    process.exitCode = 78
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}

#!/usr/bin/env node
/**
 * SWARM-PORTABLE-001 (#214) — single state-root resolver.
 *
 * Every state path (ring ledger, registries, leases, ledgers, backups, reports, handoffs)
 * resolves through here, honouring SWARM_STATE_DIR first, then the legacy SWARM_STATE_ROOT,
 * then the default ~/.local/state/curl-ai-bridge. A clone, container or CI runner sets
 * SWARM_STATE_DIR and nothing writes into the developer's real state tree.
 */
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSwarmStateEnv } from './env.mjs'

export const DEFAULT_STATE_ROOT = join(homedir(), '.local', 'state', 'curl-ai-bridge')

function resolveValidatedStateConfiguration(env = process.env, { requireRoot = false } = {}) {
  // Resolve aliases/defaults once, then enforce the Generation-2 pin at the
  // shared boundary used by every exported path-selection helper.
  const resolvedEnv = resolveSwarmStateEnv(env)
  validateGeneration2StatePin(env, resolvedEnv)
  if (requireRoot && !resolvedEnv.stateDir) throw new Error('state_root_invalid')
  return resolvedEnv
}

export function resolveStateRoot(env = process.env) {
  return resolveValidatedStateConfiguration(env, { requireRoot: true }).stateDir
}

/** Join segments onto the resolved state root. */
export function statePath(env = process.env, ...segments) {
  return join(resolveStateRoot(env), ...segments)
}

/** Every well-known state location, derived once from the same root. */
export const STATE_LAYOUTS = Object.freeze(['legacy', 'canonical'])

export function resolveStateLayout(env = process.env) {
  const layout = resolveValidatedStateConfiguration(env).layout
  if (layout === null) {
    throw new Error(`state_layout_invalid:${String(env.SWARM_STATE_LAYOUT || '').trim().toLowerCase()}`)
  }
  return layout
}

/**
 * State layout registry.
 *
 * 'legacy' is intentionally the default and preserves the pre-F4 paths on master.
 * 'canonical' is an explicit opt-in for controlled integration tests and, later,
 * a separately authorized live activation.
 */
function validateGeneration2StatePin(env, resolvedEnv) {
  const rawLayout = String(env.SWARM_STATE_LAYOUT ?? '').trim().toLowerCase()
  const rawGeneration = String(env.SWARM_MIGRATION_GENERATION ?? '').trim()
  const generation2Requested = rawLayout === 'canonical' || rawGeneration === '2'
  if (!generation2Requested) return

  const rootValues = [env.SWARM_STATE_DIR, env.SWARM_STATE_ROOT]
  const hasExplicitRoot = rootValues.some((value) => typeof value === 'string' && value.trim().length > 0)
  const hasWhitespaceRoot = rootValues.some((value) => typeof value === 'string' && value.length > 0 && value.trim().length === 0)
  if (rawLayout !== 'canonical' || rawGeneration !== '2' || !hasExplicitRoot || hasWhitespaceRoot
    || typeof resolvedEnv.stateDir !== 'string' || !isAbsolute(resolvedEnv.stateDir)) {
    throw new Error('generation2_state_pin_incomplete:require_absolute_explicit_canonical_layout_generation2_and_state_root')
  }
  if (resolvedEnv.diagnostics.some((item) => item.type === 'alias_conflict' || item.type === 'invalid_state_dir')) {
    throw new Error('generation2_state_pin_ambiguous')
  }
  const manifest = String(env.SWARM_MIGRATION_MANIFEST_ROOT || '').trim()
  const witness = String(env.SWARM_MIGRATION_WITNESS_ROOT || '').trim()
  if (!manifest || !witness || !isAbsolute(manifest) || !isAbsolute(witness)) {
    throw new Error('generation2_state_anchors_missing_or_invalid:require_absolute_manifest_and_witness_roots')
  }
}

export function statePaths(env = process.env) {
  const resolvedEnv = resolveValidatedStateConfiguration(env, { requireRoot: true })
  const root = resolvedEnv.stateDir
  const layout = resolvedEnv.layout
  if (layout === null) {
    throw new Error(`state_layout_invalid:${String(env.SWARM_STATE_LAYOUT || '').trim().toLowerCase()}`)
  }
  const canonical = layout === 'canonical'
  const activeRoot = join(root, 'active')
  const ledgerRoot = join(root, 'ledger')
  const intakeRoot = join(root, 'intake')

  const pathFor = (legacyRel, canonicalRel) => join(root, canonical ? canonicalRel : legacyRel)
  const queueDir = pathFor('queue', 'active/queue')
  const casesDir = pathFor('queue/cases', 'active/queue/cases')
  const queueActiveDir = pathFor('queue/active', 'active/queue/active')
  const overnightDir = pathFor('overnight', 'active/overnight')
  const sessionsDir = pathFor('sessions', 'active/sessions')
  const quotaLedgerDir = pathFor('overnight', 'ledger/overnight')
  const orchestratorLockDir = canonical ? ledgerRoot : root
  const lifecycleTransitionsPath = pathFor('lifecycle-transitions.jsonl', 'ledger/lifecycle-transitions.jsonl')
  const poolCallsPath = pathFor('overnight/pool-calls-5h.jsonl', 'ledger/overnight/pool-calls-5h.jsonl')

  return {
    root,
    layout,
    activeRoot,
    ledgerRoot,
    intakeRoot,
    relayDir: pathFor('relay', 'active/relay'),
    // Registries were not part of the CP-2 mutable-state snapshot; retain their
    // existing root-level paths until a separately verified migration covers them.
    registriesDir: join(root, 'registries'),
    discoveriesDir: join(root, 'discoveries'),
    jobsDir: join(root, 'registries', 'jobs'),
    workItemsDir: join(root, 'registries', 'work-items'),
    queueDir,
    casesDir,
    queueActiveDir,
    overnightDir,
    quotaLedgerDir,
    handoffsDir: pathFor('handoffs', 'active/handoffs'),
    notificationsDir: pathFor('notifications', 'active/notifications'),
    identityDir: pathFor('identity', 'active/identity'),
    authorityStatePath: pathFor('identity/authority-state.json', 'active/identity/authority-state.json'),
    supervisorSessionsPath: join(root, 'identity', 'supervisor-sessions.json'),
    reportsDir: join(root, 'reports'),
    lessonsDir: pathFor('lessons', 'active/lessons'),
    sessionsDir,
    sessionsRegistryPath: join(sessionsDir, 'swarm-sessions.json'),
    repoCheckpointsDir: pathFor('repo-checkpoints', 'active/repo-checkpoints'),
    backupsDir: pathFor('repo-checkpoints/.backups', 'active/repo-checkpoints/.backups'),
    sqliteBackupsDir: join(root, 'backups', 'sqlite'),
    quarantineDir: join(root, 'quarantine'),
    ringStatePath: pathFor('relay/ring-state.json', 'active/relay/ring-state.json'),
    orchestratorLockDir,
    orchestratorLockPath: join(orchestratorLockDir, 'orchestrator.lock.json'),
    checkpointLedgerPath: pathFor('repo-checkpoints/checkpoint-ledger.jsonl', 'active/repo-checkpoints/checkpoint-ledger.jsonl'),
    lifecycleTransitionsPath,
    poolCallsPath,
    rotationPath: pathFor('overnight/gemini-model-rotation.json', 'active/overnight/gemini-model-rotation.json'),
    stopSwitchPath: pathFor('overnight/STOP_SWARM', 'ledger/STOP_SWARM'),
    translationRegistryPath: join(root, 'translation-registry.json'),
    translationUsagePath: pathFor('translation-usage.jsonl', 'ledger/translation-usage.jsonl'),
    workflowsDir: pathFor('workflows', 'active/workflows'),
    workspaceIndexPath: pathFor('workspace-index.json', 'active/workspace-index.json')
  }
}

/** Normalize a known semantic state directory back to its owning state root. */
export function resolveStateRootForPath(pathValue, env = process.env) {
  const configured = statePaths(env)
  const candidate = resolve(String(pathValue || configured.root))
  const known = [
    configured.root,
    configured.overnightDir,
    configured.quotaLedgerDir,
    configured.relayDir,
    configured.orchestratorLockDir
  ].map((entry) => resolve(entry))
  if (known.includes(candidate)) return configured.root
  const sep = candidate.includes('\\\\') ? '\\\\' : '/'
  const suffixes = [
    sep + 'ledger' + sep + 'overnight',
    sep + 'active' + sep + 'overnight',
    sep + 'overnight',
    sep + 'active' + sep + 'relay',
    sep + 'relay',
    sep + 'ledger'
  ]
  for (const suffix of suffixes) {
    if (candidate.endsWith(suffix)) return candidate.slice(0, -suffix.length) || sep
  }
  return candidate
}

/** Resolve the exact legacy counterpart for a canonical-only relative path. */
export function legacyCounterpartForCanonical(canonicalRel) {
  if (typeof canonicalRel !== 'string' || !canonicalRel.trim()) throw new Error('canonical_path_required')
  const mappings = [
    ['active/queue/active/', 'queue/active/'],
    ['active/sessions/', 'sessions/'],
    ['intake/plans/', 'plans/'],
    ['intake/seeds/', 'queue/'],
    ['ledger/overnight/', 'overnight/']
  ]
  for (const [canonicalPrefix, legacyPrefix] of mappings) {
    if (canonicalRel.startsWith(canonicalPrefix)) {
      const tail = canonicalRel.slice(canonicalPrefix.length)
      if (!tail || tail.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('canonical_path_invalid')
      return `${legacyPrefix}${tail}`
    }
  }
  if (canonicalRel.startsWith('ledger/')) {
    const tail = canonicalRel.slice('ledger/'.length)
    if (!tail || tail.includes('/') || tail === '.' || tail === '..') throw new Error('canonical_path_invalid')
    const exactLedgerCounterparts = {
      'STOP_SWARM': 'overnight/STOP_SWARM',
      'lifecycle-transitions.jsonl': 'lifecycle-transitions.jsonl',
      'translation-usage.jsonl': 'translation-usage.jsonl',
      'state-io-journal.jsonl': 'state-io-journal.jsonl',
      'orchestrator.lock.json': 'orchestrator.lock.json',
      'relay-ring.lock.json': 'relay/relay-ring.lock.json'
    }
    if (Object.hasOwn(exactLedgerCounterparts, tail)) return exactLedgerCounterparts[tail]
    throw new Error('canonical_namespace_not_allowlisted:' + canonicalRel)
  }
  throw new Error(`canonical_namespace_not_allowlisted:${canonicalRel}`)
}
export const BOOTSTRAP_DIRS = Object.freeze([
  'relay',
  'registries/jobs',
  'registries/work-items',
  'discoveries',
  'queue/cases',
  'queue/active',
  'overnight',
  'handoffs',
  'reports',
  'lessons',
  'sessions',
  'repo-checkpoints/.backups'
])

export function bootstrapDirsForLayout(env = process.env) {
  if (resolveStateLayout(env) === 'legacy') return BOOTSTRAP_DIRS
  return Object.freeze([
    'active/relay',
    'registries/jobs',
    'registries/work-items',
    'discoveries',
    'active/queue/cases',
    'active/queue/active',
    'active/overnight',
    'active/handoffs',
    'active/lessons',
    'active/sessions',
    'active/notifications',
    'active/identity',
    'active/workflows',
    'active/repo-checkpoints/.backups',
    'ledger/overnight',
    'intake/plans',
    'intake/seeds',
    'reports',
    'quarantine',
    'backups/sqlite'
  ])
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  process.stdout.write(`${JSON.stringify({ ok: true, mode: 'paths', paths: statePaths() }, null, 2)}\n`)
}

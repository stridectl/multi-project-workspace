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
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSwarmStateEnv } from './env.mjs'

export const DEFAULT_STATE_ROOT = join(homedir(), '.local', 'state', 'curl-ai-bridge')

export function resolveStateRoot(env = process.env) {
  // Single source of truth for SWARM_STATE_DIR / legacy SWARM_STATE_ROOT alias
  // handling (and the default root) lives in resolveSwarmStateEnv (env contract).
  const stateDir = resolveSwarmStateEnv(env).stateDir
  if (!stateDir) throw new Error('state_root_invalid')
  return stateDir
}

/** Join segments onto the resolved state root. */
export function statePath(env = process.env, ...segments) {
  return join(resolveStateRoot(env), ...segments)
}

/**
 * #474 E5 dual-read identity for swarm-sessions.json records.
 * Bare sessionId is ambiguous across CLIs, so the axis-qualified key is
 * `cli=<cli>|session=<sessionId>`; a missing cli reads as 'noname'.
 * Empty sessionIds stay empty (never invented): such rows never match.
 */
export function registrySessionKey(record) {
  const cli = record?.cli != null && String(record.cli) ? String(record.cli) : 'noname'
  const rawId = record?.sessionId ?? record?.session_id
  const sessionId = rawId != null ? String(rawId) : ''
  return `cli=${cli}|session=${sessionId}`
}

/**
 * Prefer the (cli, sessionId) tuple when cli is present; bare sessionId
 * still accepted as legacy fallback. Returns null for empty sessionIds.
 */
export function findRegistrySession(sessions, record) {
  if (!Array.isArray(sessions)) return null
  const rawId = record?.sessionId ?? record?.session_id
  if (rawId == null || String(rawId) === '') return null
  const sessionId = String(rawId)
  const cli = record?.cli != null && String(record.cli) ? String(record.cli) : null
  if (cli) {
    const tupleKey = registrySessionKey({ cli, sessionId })
    const tuple = sessions.find((s) => s && registrySessionKey(s) === tupleKey)
    if (tuple) return tuple
  }
  return sessions.find((s) => s && String(s.sessionId ?? s.session_id ?? '') === sessionId) || null
}

/** Every well-known state location, derived once from the same root. */
export const STATE_LAYOUTS = Object.freeze(['legacy', 'canonical'])

export function resolveStateLayout(env = process.env) {
  const resolved = resolveSwarmStateEnv(env)
  const layout = resolved.layout
  if (layout === null) {
    throw new Error('state_layout_invalid:' + String(env.SWARM_STATE_LAYOUT || '').trim().toLowerCase())
  }
  const mismatch = resolved.diagnostics.find((entry) => entry.type === 'state_layout_generation_mismatch')
  if (mismatch) {
    throw new Error('state_layout_generation_mismatch:' + mismatch.layout + ':' + mismatch.migrationGeneration + ':required=' + mismatch.requiredGeneration)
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
export function statePaths(env = process.env) {
  const root = resolveStateRoot(env)
  const layout = resolveStateLayout(env)
  const canonical = layout === 'canonical'
  const activeRoot = join(root, 'active')
  const ledgerRoot = join(root, 'ledger')
  const intakeRoot = join(root, 'intake')

  const pathFor = (legacyRel, canonicalRel) => join(root, canonical ? canonicalRel : legacyRel)
  const queueDir = pathFor('queue', 'active/queue')
  const casesDir = pathFor('queue/cases', 'active/queue/cases')
  const queueActiveDir = pathFor('queue/active', 'active/queue/active')
  const todosDir = pathFor('queue/todos', 'active/queue/todos')
  const wishlistDir = pathFor('wishlist', 'active/wishlist')
  const artifactsDir = pathFor('artifacts', 'active/artifacts')
  const overnightDir = pathFor('overnight', 'active/overnight')
  const sessionsDir = pathFor('sessions', 'active/sessions')
  const quotaLedgerDir = pathFor('overnight', 'ledger/overnight')
  const orchestratorLockDir = canonical ? ledgerRoot : root
  const lifecycleTransitionsPath = pathFor('lifecycle-transitions.jsonl', 'ledger/lifecycle-transitions.jsonl')
  const poolCallsPath = pathFor('overnight/pool-calls-5h.jsonl', 'ledger/overnight/pool-calls-5h.jsonl')

  const pathValues = {
    root,
    activeRoot,
    ledgerRoot,
    intakeRoot,
    relayDir: pathFor('relay', 'active/relay'),
    registriesDir: join(root, 'registries'),
    discoveriesDir: join(root, 'discoveries'),
    jobsDir: join(root, 'registries', 'jobs'),
    workItemsDir: join(root, 'registries', 'work-items'),
    queueDir,
    casesDir,
    queueActiveDir,
    todosDir,
    wishlistDir,
    artifactsDir,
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
  const canonicalPathKeys = new Set([
    'activeRoot', 'ledgerRoot', 'intakeRoot', 'relayDir', 'queueDir', 'casesDir',
    'queueActiveDir', 'todosDir', 'wishlistDir', 'artifactsDir',
    'overnightDir', 'quotaLedgerDir', 'handoffsDir',
    'notificationsDir', 'identityDir', 'authorityStatePath', 'lessonsDir',
    'sessionsDir', 'sessionsRegistryPath', 'repoCheckpointsDir', 'backupsDir',
    'ringStatePath', 'orchestratorLockDir', 'orchestratorLockPath',
    'checkpointLedgerPath', 'lifecycleTransitionsPath', 'poolCallsPath',
    'rotationPath', 'stopSwitchPath', 'translationUsagePath', 'workflowsDir',
    'workspaceIndexPath'
  ])
  const sharedRootKeys = new Set([
    'root', 'registriesDir', 'discoveriesDir', 'jobsDir', 'workItemsDir',
    'supervisorSessionsPath', 'reportsDir', 'sqliteBackupsDir', 'quarantineDir',
    'translationRegistryPath'
  ])
  const pathClassifications = Object.freeze(Object.fromEntries(
    Object.keys(pathValues).map((key) => [
      key,
      sharedRootKeys.has(key) ? 'shared_root'
        : canonical && canonicalPathKeys.has(key) ? 'canonical_gen2'
          : !canonical && canonicalPathKeys.has(key) ? 'legacy_only'
            : 'unresolved'
    ])
  ))
  return {
    ...pathValues,
    layout,
    pathClassifications,
    unresolvedPathKeys: Object.freeze(Object.keys(pathValues).filter((key) => pathClassifications[key] === 'unresolved'))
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

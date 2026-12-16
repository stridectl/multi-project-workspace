import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDecipheriv, createHash } from 'node:crypto'

const require = createRequire(import.meta.url)

export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_ENV_FILE = resolve(ROOT_DIR, '.env')
export const DEFAULT_DATABASE_PATH = resolve(ROOT_DIR, 'apps/api/data/workspace.sqlite')

// --- Env contract versioning -------------------------------------------------
// v4 is the active contract: poolBindings tuples are authoritative pool
// identities (MM-NAMING-SYSTEM) and legacy composite ids are display joins.
// v1/v2/v3 remain loadable via SWARM_ENV_CONTRACT_VERSION pins.
export const ENV_CONTRACT_V1 = 'workspace-env-name-aliases/v1'
export const ENV_CONTRACT_V2 = 'workspace-env-name-aliases/v2'
export const ENV_CONTRACT_V3 = 'workspace-env-name-aliases/v3'
export const ENV_CONTRACT_V4 = 'workspace-env-name-aliases/v4'
export const ENV_CONTRACT_SUPPORTED_VERSIONS = Object.freeze([ENV_CONTRACT_V1, ENV_CONTRACT_V2, ENV_CONTRACT_V3, ENV_CONTRACT_V4])
export const DEFAULT_ENV_CONTRACT_VERSION = 'v4'

export const ENV_CONTRACT = Object.freeze(
  JSON.parse(readFileSync(new URL('./env-name-aliases.v4.json', import.meta.url), 'utf8'))
)
export const ENV_CONTRACT_VALIDATION = validateEnvContract(ENV_CONTRACT)
export const ENV_CONTRACT_VERSION = parseEnvContractVersion(ENV_CONTRACT)
export const ENV_CONTRACT_MIGRATION = Object.freeze({
  activeVersion: DEFAULT_ENV_CONTRACT_VERSION,
  targetVersion: 'v4',
  dualVersionSupported: true,
  reconciled: true,
})
export const ENV_NAME_ALIASES = Object.freeze(ENV_CONTRACT.aliases)

export const ENV_CONTRACT_FILE_V1 = new URL('./env-name-aliases.json', import.meta.url)
export const ENV_CONTRACT_FILE_V2 = new URL('./env-name-aliases.v2.json', import.meta.url)
export const ENV_CONTRACT_FILE_V3 = new URL('./env-name-aliases.v3.json', import.meta.url)
export const ENV_CONTRACT_FILE_V4 = new URL('./env-name-aliases.v4.json', import.meta.url)

/**
 * Pick which contract document governs loading for this process.
 *
 * v4 is the default contract: poolBindings tuples are authoritative pool
 * identities and legacy composite ids are display joins. Version pins
 * (v1/v2/v3) or a `SWARM_ENV_CONTRACT_FILE` override still select older
 * documents for legacy consumers without disturbing v4 workflows.
 */
export function resolveEnvContractSource({ env = process.env } = {}) {
  const override = String(env.SWARM_ENV_CONTRACT_FILE || '').trim()
  if (override) {
    return Object.freeze({ path: resolve(override), version: null, reason: 'file_override', diagnostics: [] })
  }
  const pin = parseEnvContractVersionPin(env.SWARM_ENV_CONTRACT_VERSION)
  const diagnostics = []
  if (!pin.valid && pin.requested) {
    diagnostics.push({ type: 'invalid_version_pin', value: pin.requested, allowed: ['v1', 'v2', 'v3', 'v4'] })
  }
  if (pin.valid && pin.requested === 'v1') {
    try {
      readFileSync(ENV_CONTRACT_FILE_V1, 'utf8')
      return Object.freeze({ path: ENV_CONTRACT_FILE_V1, version: 'v1', reason: 'pinned_v1_document', diagnostics })
    } catch {
      diagnostics.push({ type: 'version_unavailable', requested: 'v1', available: 'v2' })
    }
  }
  if (pin.valid && pin.requested === 'v2') {
    try {
      readFileSync(ENV_CONTRACT_FILE_V2, 'utf8')
      return Object.freeze({ path: ENV_CONTRACT_FILE_V2, version: 'v2', reason: 'pinned_v2_document', diagnostics })
    } catch {
      diagnostics.push({ type: 'version_unavailable', requested: 'v2', available: 'v2-default' })
    }
  }
  if (pin.valid && pin.requested === 'v3') {
    try {
      readFileSync(ENV_CONTRACT_FILE_V3, 'utf8')
      return Object.freeze({ path: ENV_CONTRACT_FILE_V3, version: 'v3', reason: 'pinned_v3_document', diagnostics })
    } catch {
      diagnostics.push({ type: 'version_unavailable', requested: 'v3', available: 'v4-default' })
    }
  }
  if (pin.valid && pin.requested === 'v4') {
    try {
      readFileSync(ENV_CONTRACT_FILE_V4, 'utf8')
      return Object.freeze({ path: ENV_CONTRACT_FILE_V4, version: 'v4', reason: 'pinned_v4_document', diagnostics })
    } catch {
      diagnostics.push({ type: 'version_unavailable', requested: 'v4', available: 'v4-default' })
    }
  }
  return Object.freeze({
    path: ENV_CONTRACT_FILE_V4,
    version: 'v4',
    reason: pin.valid ? 'pinned_v4_document' : 'default_after_reconcile',
    diagnostics,
  })
}

/** Load the contract document that governs this process (v1–v4, default v4). */
export function loadActiveEnvContract({ env = process.env } = {}) {
  const source = resolveEnvContractSource({ env })
  const loaded = loadEnvContract(source.path, { env })
  return Object.freeze({
    ...loaded,
    reason: source.reason,
    diagnostics: [...source.diagnostics, ...loaded.diagnostics],
  })
}

/** Map a contract document to its supported version tag ('v1' | 'v2' | null). */
export function parseEnvContractVersion(contract) {
  const version = contract?.schemaVersion
  if (version === ENV_CONTRACT_V1) return 'v1'
  if (version === ENV_CONTRACT_V2) return 'v2'
  if (version === ENV_CONTRACT_V3) return 'v3'
  if (version === ENV_CONTRACT_V4) return 'v4'
  return null
}

function _validateMigrationBlock(migration, issues) {
  if (!migration || typeof migration !== 'object' || Array.isArray(migration)) {
    issues.push('invalid_migration_block')
    return
  }
  if (typeof migration.reconciled !== 'boolean') issues.push('invalid_migration_reconciled')
  if (migration.removedAliases !== undefined) {
    if (!Array.isArray(migration.removedAliases)) {
      issues.push('removed_aliases_not_array')
    } else if (migration.removedAliases.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      issues.push('invalid_removed_alias')
    }
  }
}

function _validatePoolBindings(bindings, issues) {
  if (!Array.isArray(bindings)) {
    issues.push('pool_bindings_not_array')
    return
  }
  const fields = ['pool', 'cli', 'gateway', 'aggregator', 'legacy']
  const seenFlat = new Set()
  const seenLegacy = new Set()
  bindings.forEach((b, i) => {
    if (!b || typeof b !== 'object' || fields.some((f) => typeof b[f] !== 'string' || !b[f].trim())) {
      issues.push(`invalid_pool_binding:${i}`)
      return
    }
    if (fields.slice(0, 4).some((f) => /[|=]/.test(b[f]))) issues.push(`invalid_pool_binding_value:${i}`)
    const flat = `pool=${b.pool}|cli=${b.cli}|gateway=${b.gateway}|aggregator=${b.aggregator}`
    if (seenFlat.has(flat)) issues.push(`duplicate_pool_binding:${flat}`)
    seenFlat.add(flat)
    if (seenLegacy.has(b.legacy)) issues.push(`duplicate_legacy_binding:${b.legacy}`)
    seenLegacy.add(b.legacy)
  })
}

export function validateEnvContract(contract) {
  const issues = []
  const envName = /^[A-Za-z_][A-Za-z0-9_]*$/
  const version = parseEnvContractVersion(contract)
  if (!version) issues.push('schema_version')
  if (version === 'v2' || version === 'v3' || version === 'v4') {
    // v2+ documents must declare their migration state; v1 documents keep the
    // pre-migration shape where the block is absent.
    _validateMigrationBlock(contract.migration, issues)
    // Optional poolAliases group: canonical pool -> [legacy pool names].
    // Consumed by the agents registry so pool renames are env-configured.
    if (contract.poolAliases !== undefined) {
      const pa = contract.poolAliases
      // Pool ids are kebab-case identifiers, not env-var names.
      const poolName = /^[A-Za-z0-9][A-Za-z0-9-]*$/
      if (!pa || typeof pa !== 'object' || Array.isArray(pa)) {
        issues.push('pool_aliases_not_object')
      } else {
        const ownedPoolAliases = new Map()
        for (const [canonical, legacyNames] of Object.entries(pa)) {
          if (!poolName.test(canonical)) issues.push(`invalid_pool_alias_canonical:${canonical}`)
          if (!Array.isArray(legacyNames)) {
            issues.push(`pool_aliases_not_array:${canonical}`)
          } else {
            for (const name of legacyNames) {
              if (!poolName.test(name)) issues.push(`invalid_pool_alias_name:${canonical}`)
              if (name === canonical) issues.push(`pool_self_alias:${canonical}`)
              const previous = ownedPoolAliases.get(name)
              if (previous) issues.push(`pool_alias_collision:${name}:${previous}:${canonical}`)
              ownedPoolAliases.set(name, canonical)
            }
          }
        }
        for (const [alias, canonical] of ownedPoolAliases) {
          if (Object.hasOwn(pa, alias) && alias !== canonical) {
            issues.push(`pool_canonical_alias_collision:${alias}:${canonical}`)
          }
        }
      }
    }
    if (version === 'v3' || version === 'v4') _validatePoolBindings(contract.poolBindings, issues)
  }
  const ownedNames = new Map()
  for (const [canonical, aliases] of Object.entries(contract?.aliases || {})) {
    if (!envName.test(canonical)) issues.push(`invalid_canonical:${canonical}`)
    if (!Array.isArray(aliases)) {
      issues.push(`aliases_not_array:${canonical}`)
      continue
    }
    for (const alias of aliases) {
      if (!envName.test(alias)) issues.push(`invalid_alias:${canonical}:${alias}`)
      if (alias === canonical) issues.push(`self_alias:${canonical}`)
      const previous = ownedNames.get(alias)
      if (previous) issues.push(`alias_name_collision:${alias}:${previous}:${canonical}`)
      ownedNames.set(alias, canonical)
    }
  }
  const canonicalNames = new Set(Object.keys(contract?.aliases || {}))
  for (const [alias, canonical] of ownedNames) {
    if (canonicalNames.has(alias) && alias !== canonical) {
      issues.push(`canonical_alias_collision:${alias}:${canonical}`)
    }
  }
  for (const [group, keys] of Object.entries(contract?.canonicalKeys || {})) {
    if (!Array.isArray(keys)) {
      issues.push(`keys_not_array:${group}`)
      continue
    }
    if (new Set(keys).size !== keys.length) issues.push(`duplicate_key:${group}`)
    for (const key of keys) if (!envName.test(key)) issues.push(`invalid_key:${group}:${key}`)
  }
  for (const [name, profile] of Object.entries(contract?.loaderProfiles || {})) {
    // A profile may be process-env-only (defaultFile: null + relativeTo:
    // 'processEnv') — e.g. swarmState — with no dotenv file involvement.
    const envOnly = profile && profile.defaultFile === null && profile.relativeTo === 'processEnv'
    if (!profile || (profile.defaultFile !== null && typeof profile.defaultFile !== 'string') || !Array.isArray(profile.precedence)) {
      issues.push(`invalid_loader_profile:${name}`)
      continue
    }
    if (!envOnly && !['workspaceRoot', 'loaderDirectory', 'repositoryRoot'].includes(profile.relativeTo)) {
      issues.push(`invalid_loader_root:${name}`)
    }
    if (profile.selectorRelativeTo && !['workspaceRoot', 'loaderDirectory', 'repositoryRoot'].includes(profile.selectorRelativeTo)) {
      issues.push(`invalid_selector_root:${name}`)
    }
    if (new Set(profile.precedence).size !== profile.precedence.length) {
      issues.push(`duplicate_precedence_source:${name}`)
    }
    if (profile.selector && !envName.test(profile.selector)) issues.push(`invalid_selector:${name}`)
  }
  if (issues.length) throw new Error(`env_contract_invalid:${issues.join(',')}`)
  return { ok: true, schemaVersion: contract.schemaVersion, version }
}

/** Read, validate and version-tag a contract document from disk. */
export function loadEnvContract(path, { env = process.env } = {}) {
  let contract
  try {
    contract = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`env_contract_unreadable:${path}:${error.message}`)
  }
  const validation = validateEnvContract(contract)
  const version = parseEnvContractVersion(contract)
  const pin = parseEnvContractVersionPin(env.SWARM_ENV_CONTRACT_VERSION)
  const diagnostics = []
  if (pin.requested && pin.requested !== version) {
    // Dual-version support: the workflow's pin is recorded even when the
    // document on disk is the other version, so callers can decide (v1 stays
    // active during the refactor, v2 documents load for migrated workflows).
    diagnostics.push({ type: 'version_unavailable', requested: pin.requested, available: version, path })
  }
  return Object.freeze({ contract, version, schemaVersion: validation.schemaVersion, path, diagnostics })
}

function parseEnvContractVersionPin(raw) {
  const requested = String(raw ?? '').trim().toLowerCase()
  if (!requested) return { requested: null, valid: true }
  if (requested === '1' || requested === 'v1') return { requested: 'v1', valid: true }
  if (requested === '2' || requested === 'v2') return { requested: 'v2', valid: true }
  if (requested === '3' || requested === 'v3') return { requested: 'v3', valid: true }
  if (requested === '4' || requested === 'v4') return { requested: 'v4', valid: true }
  return { requested: raw, valid: false }
}

/**
 * Resolve which contract version governs the current process.
 * Default stays v1 until the workspace is fully reconciled to v2; a valid
 * `SWARM_ENV_CONTRACT_VERSION` pin selects either version for migrated
 * workflows. Invalid pins fall back to the default with a diagnostic.
 */
export function selectEnvContractVersion({ contract = ENV_CONTRACT, env = process.env } = {}) {
  const available = parseEnvContractVersion(contract)
  const pin = parseEnvContractVersionPin(env.SWARM_ENV_CONTRACT_VERSION)
  const diagnostics = []
  if (!pin.valid) diagnostics.push({ type: 'invalid_version_pin', value: pin.requested, allowed: ['v1', 'v2', 'v3', 'v4'] })
  let active
  if (pin.valid && pin.requested) {
    active = pin.requested
    if (pin.requested !== available) {
      diagnostics.push({ type: 'version_unavailable', requested: pin.requested, available })
    }
  } else {
    // v4 governs (default); older documents still load for pinned workflows
    // via loadEnvContract.
    active = DEFAULT_ENV_CONTRACT_VERSION
  }
  return Object.freeze({ active, available, pinned: Boolean(pin.valid && pin.requested), diagnostics })
}

export function resolveEnvFilePath(profileName, { baseDir, baseDirs = {}, env = process.env, contract = ENV_CONTRACT } = {}) {
  const profile = contract.loaderProfiles?.[profileName]
  if (!profile) throw new Error(`env_loader_profile_unknown:${profileName}`)
  const selected = profile.selector ? env[profile.selector] : undefined
  const requested = selected || profile.defaultFile
  if (isAbsolute(requested)) return resolve(requested)
  const rootName = selected ? (profile.selectorRelativeTo || profile.relativeTo) : profile.relativeTo
  const root = baseDirs[rootName] || baseDir
  if (!root) throw new Error(`env_loader_base_dir_required:${profileName}:${rootName}`)
  return resolve(root, requested)
}

// dotenv is loaded lazily so `./workspace install` still works on a fresh
// clone before node_modules exists. The fallback covers the simple KEY=value
// shape that bootstrap needs.
let dotenvParser
function scanDotEnvAssignmentNames(text) {
  const counts = new Map()
  const spellings = new Map()
  let multilineQuote = null
  const closingQuoteIndex = (line, quote) => {
    for (let index = 1; index < line.length; index += 1) {
      if (quote === '"' && line[index] === '\\') {
        index += 1
      } else if (line[index] === quote) {
        return index
      }
    }
    return -1
  }

  for (const line of text.split(/\r?\n/)) {
    if (multilineQuote) {
      if (closingQuoteIndex(line, multilineQuote) >= 0) multilineQuote = null
      continue
    }
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/)
    if (!match) continue
    const key = match[1]
    counts.set(key, (counts.get(key) || 0) + 1)
    const folded = key.toUpperCase()
    if (!spellings.has(folded)) spellings.set(folded, new Set())
    spellings.get(folded).add(key)
    const rhs = match[2].trimStart()
    const quote = rhs[0]
    if ((quote === '"' || quote === "'") && closingQuoteIndex(rhs, quote) < 0) {
      multilineQuote = quote
    }
  }
  return {
    duplicateKeys: [...counts].filter(([, count]) => count > 1).map(([key]) => key),
    caseCollisions: [...spellings.values()].filter((keys) => keys.size > 1).map((keys) => [...keys].sort())
  }
}

export function parseDotEnvDocument(contents) {
  if (dotenvParser === undefined) {
    try {
      dotenvParser = require('dotenv').parse
    } catch {
      dotenvParser = parseDotEnvFallback
    }
  }
  const text = String(contents ?? '').replace(/^\uFEFF/, '')
  const parsed = dotenvParser(text)
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') {
      parsed[key] = value.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
  }
  const { duplicateKeys, caseCollisions } = scanDotEnvAssignmentNames(text)
  return {
    values: parsed,
    duplicateKeys,
    caseCollisions
  }
}

export function parseDotEnv(contents) {
  return parseDotEnvDocument(contents).values
}

export function parseDotEnvFallback(contents) {
  const parsed = {}
  const lines = String(contents ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match) continue
    const key = match[1]
    let value = match[2].trimStart()
    const quote = value[0]
    if (quote === '"' || quote === "'") {
      let quoted = value.slice(1)
      while (true) {
        let close = -1
        for (let cursor = 0; cursor < quoted.length; cursor += 1) {
          if (quote === '"' && quoted[cursor] === '\\') {
            cursor += 1
          } else if (quoted[cursor] === quote) {
            close = cursor
            break
          }
        }
        if (close >= 0) {
          value = quoted.slice(0, close)
          break
        }
        if (index + 1 >= lines.length) {
          value = quoted
          break
        }
        quoted += `\n${lines[++index]}`
      }
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      }
    } else {
      value = value.replace(/\s+#.*$/, '').trim()
    }
    parsed[key] = value
  }
  return parsed
}

/**
 * Resolve DATABASE_PATH consistently across hosts. Relative values are
 * anchored to the workspace root so a command never depends on the caller's
 * current directory; absolute values are used as-is.
 */
export function resolveDatabasePath({
  env = process.env,
  rootDir = ROOT_DIR,
  fallback = DEFAULT_DATABASE_PATH
} = {}) {
  const configured = env.DATABASE_PATH
  if (!configured) return fallback
  return isAbsolute(configured) ? resolve(configured) : resolve(rootDir, configured)
}

/**
 * Machine-local scratch space for scheduling state, study output, and other
 * transient files. Honors WORKSPACE_TMP_DIR and otherwise uses the OS temp
 * directory, so the same checkout works on Linux, macOS, and Windows.
 */
export function workspaceTmpDir({ env = process.env } = {}) {
  const configured = env.WORKSPACE_TMP_DIR
  return configured ? resolve(configured) : join(tmpdir(), 'opencode')
}

function decryptEnv(contents, key) {
  const parts = contents.trim().split(':')
  if (parts.length !== 3) {
    throw new Error('Encrypted env file must use iv:tag:ciphertext format.')
  }
  const derivedKey = createHash('sha256').update(key).digest()
  const iv = Buffer.from(parts[0], 'base64')
  const tag = Buffer.from(parts[1], 'base64')
  const encrypted = Buffer.from(parts[2], 'base64')
  const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
}

export function loadWorkspaceEnv({
  env = process.env,
  envFile = null,
  contract = ENV_CONTRACT
} = {}) {
  // Workspace precedence (contract loaderProfiles): process.env > .env.local
  // > .env > encrypted fallback. .env.local applies first (process wins over
  // both); .env then only fills keys still undefined.
  let localValues = {}
  let localConflicts = []
  let localCollisions = []
  if (envFile == null) {
    const localPath = resolve(ROOT_DIR, '.env.local')
    if (existsSync(localPath)) {
      const localResult = loadWorkspaceEnv({ env, envFile: localPath, contract })
      const { aliasConflicts: lc, collisions: lcol, ...rest } = localResult
      localValues = rest
      localConflicts = lc || []
      localCollisions = lcol || []
    }
  }
  let contents
  let path = envFile == null
    ? resolveEnvFilePath('workspace', { baseDir: ROOT_DIR, env, contract })
    : resolve(envFile)
  try {
    contents = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const encryptedPath = envFile == null
      ? resolve(ROOT_DIR, contract.loaderProfiles.workspace.encryptedFallback)
      : `${path}.enc`
    try {
      const encrypted = readFileSync(encryptedPath, 'utf8')
      const key = env.WORKSPACE_ENV_KEY
      if (!key) {
        throw new Error('WORKSPACE_ENV_KEY is required to decrypt the encrypted env file.')
      }
      contents = decryptEnv(encrypted, key)
      path = encryptedPath
    } catch (encryptedError) {
      if (encryptedError.code === 'ENOENT') {
        return Object.keys(localValues).length || localConflicts.length || localCollisions.length
          ? { ...localValues, aliasConflicts: localConflicts, collisions: localCollisions }
          : {}
      }
      throw encryptedError
    }
  }

  const parsedDocument = parseDotEnvDocument(contents)
  const parsed = parsedDocument.values
  const normalizedFile = normalizeEnvNames(parsed)
  const normalizedProcess = normalizeEnvNames(env)
  const collisions = Object.entries(normalizedFile.values)
    .filter(([key, value]) => (
      typeof value === 'string' && typeof normalizedProcess.values[key] === 'string' &&
      normalizedProcess.values[key] !== value
    ))
    .map(([key]) => ({ key, winner: 'process.env', shadowedSource: path }))
  collisions.push(
    ...parsedDocument.duplicateKeys.map((key) => ({ type: 'duplicate_key', key, source: path })),
    ...parsedDocument.caseCollisions.map((keys) => ({ type: 'case_collision', keys, source: path }))
  )
  for (const canonical of Object.keys(contract.aliases || ENV_NAME_ALIASES)) {
    if (env[canonical] === undefined && normalizedProcess.values[canonical] !== undefined) {
      env[canonical] = normalizedProcess.values[canonical]
    }
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' || env[key] !== undefined) continue
    // A process-level alias is still higher priority than a file-level
    // canonical name; normalize before applying either side.
    if (Object.hasOwn(normalizedProcess.values, key)) continue
    env[key] = value
  }
  for (const [key, value] of Object.entries(normalizedFile.values)) {
    if (env[key] === undefined && !Object.hasOwn(normalizedProcess.values, key)) env[key] = value
  }
  return {
    ...normalizedFile.values,
    ...localValues,
    aliasConflicts: [...localConflicts, ...normalizedFile.conflicts, ...normalizedProcess.conflicts],
    collisions: [...localCollisions, ...collisions]
  }
}

/** Normalize declared legacy variable names and report conflicting spellings. */
export function normalizeEnvNames(source = {}, aliases = ENV_NAME_ALIASES) {
  const values = { ...source }
  const conflicts = []
  for (const [canonical, legacyNames] of Object.entries(aliases)) {
    const present = [canonical, ...legacyNames].filter((key) => (
      typeof source[key] === 'string' && source[key].trim() !== ''
    ))
    if (!present.length) continue
    const canonicalValue = source[canonical]
    values[canonical] = typeof canonicalValue === 'string' && canonicalValue.trim() !== ''
      ? canonicalValue
      : source[present[0]]
    if (new Set(present.map((key) => source[key])).size > 1) {
      conflicts.push({ canonical, names: present })
    }
  }
  return { values, conflicts }
}

export function resolveDefaultProject(env = process.env) {
  const normalized = normalizeEnvNames(env).values
  return String(normalized.SWARM_DEFAULT_PROJECT || 'curl-ai-bridge').trim() || 'curl-ai-bridge'
}

/**
 * Single resolver for the swarm state environment (SWARM-STATE-ENV contract).
 *
 * State-root, layout, migration-authority and dispatch-state variables resolve
 * through here so entrypoints agree on one canonical spelling, one legacy
 * alias table (from the active env-name-aliases contract), and one diagnostics shape. Never
 * read SWARM_STATE_* / SWARM_MIGRATION_* variables directly in entrypoints:
 * add a field here and consume it, so a correction lands in exactly one place.
 */
export const SWARM_STATE_LAYOUTS = Object.freeze(['legacy', 'canonical'])
export const SWARM_MIGRATION_GENERATIONS = Object.freeze(['1', '2'])
export const DEFAULT_SWARM_STATE_ROOT = join(homedir(), '.local', 'state', 'curl-ai-bridge')

export function resolveSwarmStateEnv(env = process.env) {
  const normalized = normalizeEnvNames(env)
  const diagnostics = [...normalized.conflicts.map((conflict) => ({ type: 'alias_conflict', ...conflict }))]
  for (const legacy of ENV_NAME_ALIASES.SWARM_STATE_DIR || []) {
    if (typeof env[legacy] === 'string' && env[legacy].trim() !== '' && !(typeof env.SWARM_STATE_DIR === 'string' && env.SWARM_STATE_DIR.trim() !== '')) {
      diagnostics.push({ type: 'alias_used', alias: legacy, canonical: 'SWARM_STATE_DIR' })
    }
  }
  const rawStateDir = normalized.values.SWARM_STATE_DIR
  // Preserve the historical contract: an unset (or empty) value falls back to
  // the default root, while a present-but-whitespace value is invalid (the
  // caller's fail-closed guard, not a silent default).
  const stateDir = rawStateDir === undefined || rawStateDir === ''
    ? DEFAULT_SWARM_STATE_ROOT
    : (String(rawStateDir).trim() || null)
  if (stateDir === null) diagnostics.push({ type: 'invalid_state_dir', reason: 'whitespace_only' })
  const layoutRaw = String(normalized.values.SWARM_STATE_LAYOUT ?? 'legacy').trim().toLowerCase()
  const layout = SWARM_STATE_LAYOUTS.includes(layoutRaw) ? layoutRaw : null
  if (layout === null) diagnostics.push({ type: 'invalid_layout', value: layoutRaw, allowed: [...SWARM_STATE_LAYOUTS] })
  // The default generation follows the selected layout; an explicitly supplied
  // generation is never normalized or silently corrected.
  const generationDefault = layout === 'canonical' ? '2' : '1'
  const generationRaw = String(normalized.values.SWARM_MIGRATION_GENERATION ?? generationDefault).trim()
  const migrationGeneration = SWARM_MIGRATION_GENERATIONS.includes(generationRaw) ? generationRaw : null
  if (migrationGeneration === null) diagnostics.push({ type: 'invalid_migration_generation', value: generationRaw, allowed: [...SWARM_MIGRATION_GENERATIONS] })
  if (layout !== null && migrationGeneration !== null
    && ((layout === 'canonical' && migrationGeneration !== '2') || (layout === 'legacy' && migrationGeneration !== '1'))) {
    diagnostics.push({
      type: 'state_layout_generation_mismatch',
      layout,
      migrationGeneration,
      requiredGeneration: layout === 'canonical' ? '2' : '1'
    })
  }
  const manifestRoot = String(normalized.values.SWARM_MIGRATION_MANIFEST_ROOT || '').trim() || null
  const witnessRoot = String(normalized.values.SWARM_MIGRATION_WITNESS_ROOT || '').trim() || null
  if (layout === 'canonical' && (!manifestRoot || !witnessRoot)) {
    diagnostics.push({ type: 'canonical_migration_context_missing', missing: [!manifestRoot && 'SWARM_MIGRATION_MANIFEST_ROOT', !witnessRoot && 'SWARM_MIGRATION_WITNESS_ROOT'].filter(Boolean) })
  }
  const dispatchStateDir = String(normalized.values.DISPATCH_STATE_DIR || '').trim() || null
  return Object.freeze({
    stateDir,
    layout,
    migrationGeneration,
    manifestRoot,
    witnessRoot,
    dispatchStateDir,
    diagnostics
  })
}

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  ENV_CONTRACT,
  normalizeEnvNames,
  parseDotEnvDocument as parseWorkspaceDotEnvDocument
} from '../../../../../scripts/env.mjs'

/**
 * Strictly allowlisted toolchain/environment keys that the portable loader will
 * read from .env / .env.local / process.env. Non-allowlisted keys (such as API
 * keys, tokens, or passwords) are never extracted or emitted.
 */
export const TOOLCHAIN_ENV_ALLOWLIST = Object.freeze([
  // Node.js & npm ecosystem
  'NODE_BIN',
  'NPM_CONFIG_PREFIX',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'NVM_DIR',
  'NVM_BIN',
  'NVM_HOME',
  'NVM_SYMLINK',
  'VOLTA_HOME',
  'COREPACK_HOME',
  // Python & uv ecosystem
  'PYTHON_BIN',
  'UV_BIN',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
  'UV_TOOL_DIR',
  'UV_TOOL_BIN_DIR',
  'VIRTUAL_ENV',
  'PIP_CACHE_DIR',
  // Shells
  'PWSH_BIN',
  'POWERSHELL_BIN',
  'GIT_BASH_BIN',
  // Workspace & workflow utilities
  'GIT_BIN',
  'GH_BIN',
  'CURL_BIN',
  'JQ_BIN',
  'RG_BIN',
  'SQLITE3_BIN',
  'DOCKER_BIN',
  // AI CLIs
  'OPENCODE_BIN',
  'CODEX_BIN',
  'CLAUDE_BIN',
  'AGY_BIN',
  'HERMES_BIN',
  'COPILOT_BIN',
  // Companion repository roots
  'MPW_ROOT',
  'CAB_ROOT'
])

const ALLOWLIST_SET = new Set(TOOLCHAIN_ENV_ALLOWLIST)

export function isSafeSingleLineValue(value) {
  return typeof value === 'string' && value.length > 0 && !/[\r\n\0]/.test(value)
}

export function parseDotEnv(content) {
  const parsed = normalizeEnvNames(parseWorkspaceDotEnvDocument(content).values).values
  return Object.fromEntries(
    Object.entries(parsed).filter(([key, value]) => (
      ALLOWLIST_SET.has(key) && isSafeSingleLineValue(value)
    ))
  )
}

function defaultReadText(targetPath) {
  try {
    return existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null
  } catch {
    return null
  }
}

/**
 * Load portable, non-secret toolchain configuration with layered precedence:
 *   1. Explicit process.env overrides (highest)
 *   2. Project .env.local
 *   3. Project .env
 *   4. Discovered inventory defaults (lowest, when provided)
 */
export function loadToolchainEnvConfig({
  cwd = process.cwd(),
  env = process.env,
  inventory = null,
  readText = defaultReadText
} = {}) {
  const dotEnvPath = path.join(cwd, '.env')
  const dotEnvLocalPath = path.join(cwd, '.env.local')

  const dotEnvDocument = parseWorkspaceDotEnvDocument(readText(dotEnvPath))
  const dotEnvLocalDocument = parseWorkspaceDotEnvDocument(readText(dotEnvLocalPath))
  const fromDotEnv = parseDotEnvDocument(dotEnvDocument)
  const fromDotEnvLocal = parseDotEnvDocument(dotEnvLocalDocument)

  const fromProcessEnv = {}
  for (const key of TOOLCHAIN_ENV_ALLOWLIST) {
    if (typeof env[key] === 'string') {
      const trimmed = env[key].trim()
      if (isSafeSingleLineValue(trimmed)) {
        fromProcessEnv[key] = trimmed
      }
    }
  }

  const fromDiscovery = {}
  if (inventory) {
    if (inventory.node?.active?.path) fromDiscovery.NODE_BIN = inventory.node.active.path
    if (inventory.node?.npm?.globalPrefix) fromDiscovery.NPM_CONFIG_PREFIX = inventory.node.npm.globalPrefix
    if (inventory.node?.managers?.fnm?.fnmDir && inventory.node.managers.fnm.detected) {
      fromDiscovery.FNM_DIR = inventory.node.managers.fnm.fnmDir
    }
    if (inventory.node?.managers?.fnm?.multishellPath) {
      fromDiscovery.FNM_MULTISHELL_PATH = inventory.node.managers.fnm.multishellPath
    }
    if (inventory.node?.managers?.nvm?.nvmDir) fromDiscovery.NVM_DIR = inventory.node.managers.nvm.nvmDir
    if (inventory.python?.active?.path) fromDiscovery.PYTHON_BIN = inventory.python.active.path
    if (inventory.python?.uv?.path) fromDiscovery.UV_BIN = inventory.python.uv.path
    if (inventory.python?.uv?.cacheDir) fromDiscovery.UV_CACHE_DIR = inventory.python.uv.cacheDir
    if (inventory.python?.activeVirtualEnv) fromDiscovery.VIRTUAL_ENV = inventory.python.activeVirtualEnv
    for (const util of inventory.utilities || []) {
      const key = `${util.name.toUpperCase()}_BIN`
      if (util.available && util.path && ALLOWLIST_SET.has(key)) {
        fromDiscovery[key] = util.path
      }
    }
    for (const cli of inventory.aiClis || []) {
      const key = `${cli.name.toUpperCase()}_BIN`
      if (cli.available && cli.path && ALLOWLIST_SET.has(key)) {
        fromDiscovery[key] = cli.path
      }
    }
  }

  const values = {}
  const sources = {}
  const collisions = []
  const sourceValues = {
    'process.env': fromProcessEnv,
    '.env.local': fromDotEnvLocal,
    '.env': fromDotEnv,
    discovery: fromDiscovery
  }
  const precedence = ENV_CONTRACT.loaderProfiles.workspace.precedence
  for (const key of TOOLCHAIN_ENV_ALLOWLIST) {
    const winner = precedence.find((source) => key in sourceValues[source])
    if (winner) {
      values[key] = sourceValues[winner][key]
      sources[key] = winner
    }

    const candidates = precedence
      .filter((source) => key in sourceValues[source])
      .map((source) => [source, sourceValues[source][key]])
    if (new Set(candidates.map(([, value]) => value)).size > 1) {
      collisions.push({
        type: 'source_precedence',
        key,
        winner: sources[key],
        shadowedSources: candidates.map(([source]) => source).filter((source) => source !== sources[key])
      })
    }
  }

  for (const [source, document] of [
    ['.env', dotEnvDocument],
    ['.env.local', dotEnvLocalDocument]
  ]) {
    for (const key of document.duplicateKeys) {
      if (ALLOWLIST_SET.has(key)) collisions.push({ type: 'duplicate_key', key, source })
    }
    for (const keys of document.caseCollisions) {
      const allowed = keys.filter((key) => ALLOWLIST_SET.has(key))
      if (allowed.length > 1) collisions.push({ type: 'case_collision', keys: allowed, source })
    }
  }

  return {
    schemaVersion: 'toolchain-env-config/v1.0',
    readOnly: true,
    values,
    sources,
    collisions,
    loadedFiles: [
      ...(Object.keys(fromDotEnv).length > 0 ? ['.env'] : []),
      ...(Object.keys(fromDotEnvLocal).length > 0 ? ['.env.local'] : [])
    ]
  }
}

function parseDotEnvDocument(document) {
  const parsed = normalizeEnvNames(document.values).values
  return Object.fromEntries(
    Object.entries(parsed).filter(([key, value]) => (
      ALLOWLIST_SET.has(key) && isSafeSingleLineValue(value)
    ))
  )
}

// Objective: Pure workspace env algebra - env-contract versions, pool bindings, dotenv parsing and assignment scanning.
// Requirements: Zero host I/O. Documents and raw text are values; the adapter owns files, profiles and probes.
// Relevant Files: scripts/env.mjs (adapter), scripts/env-core.mjs
// Important Context: Extracted from the user file env.mjs without behavior change.
import { createDecipheriv, createHash } from 'node:crypto'

export const ENV_CONTRACT_V1 = 'workspace-env-name-aliases/v1'

export const ENV_CONTRACT_V2 = 'workspace-env-name-aliases/v2'

export const ENV_CONTRACT_V3 = 'workspace-env-name-aliases/v3'

export const ENV_CONTRACT_V4 = 'workspace-env-name-aliases/v4'

export const ENV_CONTRACT_SUPPORTED_VERSIONS = Object.freeze([ENV_CONTRACT_V1, ENV_CONTRACT_V2, ENV_CONTRACT_V3, ENV_CONTRACT_V4])

export const DEFAULT_ENV_CONTRACT_VERSION = 'v4'

export const ENV_CONTRACT_MIGRATION = Object.freeze({
  activeVersion: DEFAULT_ENV_CONTRACT_VERSION,
  targetVersion: 'v4',
  dualVersionSupported: true,
  reconciled: true,
})

export const ENV_CONTRACT_FILE_V1 = new URL('./env-name-aliases.json', import.meta.url)

export const ENV_CONTRACT_FILE_V2 = new URL('./env-name-aliases.v2.json', import.meta.url)

export const ENV_CONTRACT_FILE_V3 = new URL('./env-name-aliases.v3.json', import.meta.url)

export function parseEnvContractVersion(contract) {
  const version = contract?.schemaVersion
  if (version === ENV_CONTRACT_V1) return 'v1'
  if (version === ENV_CONTRACT_V2) return 'v2'
  if (version === ENV_CONTRACT_V3) return 'v3'
  if (version === ENV_CONTRACT_V4) return 'v4'
  return null
}

export function _validateMigrationBlock(migration, issues) {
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

export function _validatePoolBindings(bindings, issues) {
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

export function scanDotEnvAssignmentNames(text) {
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

export function decryptEnv(contents, key) {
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

export const SWARM_STATE_LAYOUTS = Object.freeze(['legacy', 'canonical'])

export const SWARM_MIGRATION_GENERATIONS = Object.freeze(['1', '2'])

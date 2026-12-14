#!/usr/bin/env node
/**
 * Canonical OpenCode CLI resolver — opencode-resolver/v1.
 * Import resolveOpenCodeBin() for structured results; CLI mode prints binPath.
 */
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RESOLVER_PATH = fileURLToPath(import.meta.url)

function canonicalPath(value) {
  try { return realpathSync(value) } catch { return null }
}

function validateExecutable(candidate) {
  let linkStat
  try {
    linkStat = lstatSync(candidate)
  } catch {
    return { ok: false, status: 'not_executable' }
  }

  try {
    const realPath = realpathSync(candidate)
    if (!statSync(realPath).isFile()) return { ok: false, status: 'not_executable' }
    accessSync(realPath, constants.X_OK)
    return { ok: true, realPath }
  } catch (error) {
    if (linkStat.isSymbolicLink() && (error?.code === 'ENOENT' || error?.code === 'ELOOP')) {
      return { ok: false, status: 'broken_or_loop' }
    }
    return { ok: false, status: 'not_executable' }
  }
}

function hasOpencode2WrapperSignature(candidate, realPath) {
  if (candidate.split(/[\\/]/).pop() !== 'opencode') return false
  try {
    const lines = readFileSync(realPath, 'utf8').trim().split(/\r?\n/)
    return lines.some((line) =>
      /^exec\s+["']?\$\(dirname\s+["']?\$0["']?\)["']?\/opencode["']?\s+["']?\$@["']?\s*$/.test(line.trim())
    )
  } catch {
    return false
  }
}

function resolveCandidate(candidate, source, checked) {
  const absolutePath = resolve(candidate)
  checked.push({ candidate: absolutePath, source })
  const validation = validateExecutable(absolutePath)
  if (!validation.ok) return { ok: false }
  return { ok: true, binPath: absolutePath, realPath: validation.realPath, source }
}

function failure(reason, detail, checked, skipped) {
  return { ok: false, reason, binPath: null, realPath: null, detail, checked, skipped }
}

/**
 * @param {object} options
 * @param {NodeJS.ProcessEnv|Record<string, string|undefined>} [options.env]
 * @param {string} [options.cwd]
 * @param {string} [options.callerPath]
 * @param {string[]} [options.excludeRealPaths]
 */
export function resolveOpenCodeBin(options = {}) {
  const env = options.env ?? process.env
  const cwd = resolve(options.cwd ?? process.cwd())
  const checked = []
  const skipped = []
  const selfPaths = new Set()
  const callerPath = options.callerPath ?? process.argv[1]
  for (const value of [RESOLVER_PATH, callerPath, ...(options.excludeRealPaths ?? [])]) {
    if (typeof value !== 'string' || !value.trim()) continue
    const realPath = canonicalPath(resolve(cwd, value))
    if (realPath) selfPaths.add(realPath)
  }
  const override = typeof env.OPENCODE_BIN === 'string' ? env.OPENCODE_BIN.trim() : ''

  if (override) {
    const candidate = resolve(cwd, override)
    const result = resolveCandidate(candidate, 'override', checked)
    if (!result.ok) {
      return failure('invalid_opencode_bin', `OPENCODE_BIN is not an executable regular file: ${candidate}`, checked, skipped)
    }
    if (selfPaths.has(result.realPath) || hasOpencode2WrapperSignature(candidate, result.realPath)) {
      skipped.push({ candidate, realPath: result.realPath, status: 'self_referential_wrapper' })
      return failure('invalid_opencode_bin', `OPENCODE_BIN resolves to a self-referential OpenCode wrapper: ${candidate}`, checked, skipped)
    }
    return { ok: true, ...result, skipped }
  }

  const home = typeof env.HOME === 'string' && env.HOME.trim()
    ? resolve(cwd, env.HOME.trim())
    : resolve(cwd, process.env.HOME || '')

  const pathValue = typeof env.PATH === 'string' ? env.PATH : ''
  for (const entry of pathValue.split(delimiter)) {
    if (!entry) continue
    const candidate = resolve(cwd, entry, 'opencode')
    // `checked` is the ordered audit trail: include every candidate before
    // validation, whether it resolves or is subsequently rejected.
    checked.push({ candidate, source: 'path' })
    const validation = validateExecutable(candidate)
    if (!validation.ok) {
      skipped.push({ candidate, status: validation.status })
      continue
    }
    const realPath = validation.realPath
    if (selfPaths.has(realPath) || hasOpencode2WrapperSignature(candidate, realPath)) {
      skipped.push({ candidate, realPath, status: 'self_referential_wrapper' })
      continue
    }
    return { ok: true, binPath: candidate, realPath, source: 'path', skipped, checked }
  }

  const legacyCandidate = resolve(cwd, join(home, '.opencode', 'bin', 'opencode'))
  const legacy = resolveCandidate(legacyCandidate, 'legacy_fallback', checked)
  if (legacy.ok) {
    if (selfPaths.has(legacy.realPath) || hasOpencode2WrapperSignature(legacyCandidate, legacy.realPath)) {
      skipped.push({ candidate: legacyCandidate, realPath: legacy.realPath, status: 'self_referential_wrapper' })
    } else {
      return { ok: true, ...legacy, skipped }
    }
  }

  const hadSelfReference = skipped.some((item) => item.status === 'self_referential_wrapper')
  return failure(
    hadSelfReference ? 'self_referential_wrapper' : 'opencode_not_found',
    hadSelfReference
      ? 'Only self-referential OpenCode wrappers were found in PATH and no fallback resolved.'
      : 'No executable OpenCode binary was found in the configured resolution tiers.',
    checked,
    skipped
  )
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(RESOLVER_PATH)) {
  const result = resolveOpenCodeBin()
  if (result.ok) process.stdout.write(`${result.binPath}\n`)
  else {
    process.stderr.write(`${JSON.stringify(result)}\n`)
    process.exitCode = result.reason === 'invalid_opencode_bin' ? 2 : 127
  }
}

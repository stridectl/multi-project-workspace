#!/usr/bin/env node
/**
 * W4 portable workspace bundle (#292 / #297).
 *
 * Zero-LLM packer that assembles a self-contained, reconstructible workspace
 * bundle: manifest, workflow scripts, lessons subset, queue/cases snapshot and
 * ideas docs — with all secret-bearing content excluded or redacted.
 *
 * Secrets policy (fail closed): .env / key-file names are excluded outright;
 * any copied text matching secret patterns (sk-…, gn_…, Bearer tokens, key=value
 * assignment with KEY/TOKEN/SECRET in the name) is redacted to [REDACTED].
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, lstatSync, realpathSync } from 'node:fs'
import { join, relative, basename, dirname, resolve, isAbsolute, sep } from 'node:path'

export const SECRET_KEY_PATTERN = /\b(sk-[A-Za-z0-9_-]{8,}|gn_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|xox[bap]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,})/g
export const SECRET_ASSIGN_PATTERN = /^\s*(?:export\s+)?[A-Za-z0-9_]*(API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY)[A-Za-z0-9_]*\s*=\s*\S+.*$/gm
export const SECRET_FILENAME_PATTERN = /(^|\/)\.env($|\.|[^/]*$)|(^|\/)[^/]*\.pem$|(^|\/)[^/]*credentials[^/]*$|(^|\/)[^/]*graphn\.env$/i

const SENSITIVE_JSON_KEYS = new Set([
  'apikey', 'privatekey', 'accesskey', 'secretkey', 'clientsecret', 'secret',
  'password', 'passwd', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'authtoken', 'authorization', 'credentials', 'credential'
])
const JSON_METADATA_KEYS = new Set([
  'estimatedtokens', 'maxtokens', 'matchedtokens', 'tokencount', 'tokens',
  'maxtokencount', 'matchedtokencount', 'estimatedtokencount'
])
const SENSITIVE_JSON_SUFFIX = /(?:apikey|privatekey|accesskey|secretkey|clientsecret|secret|password|passwd|token|authorization|credentials)$/
const SENSITIVE_JSON_PREFIX = /^token(?:value|key|secret|password|passwd|auth|authorization|credentials?)$/
const SENSITIVE_JSON_COMPOUNDS = [
  'apikey', 'privatekey', 'accesskey', 'secretkey', 'clientsecret',
  'accesstoken', 'refreshtoken', 'idtoken', 'authtoken'
]
const SENSITIVE_JSON_SEGMENT_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'authorization', 'credentials', 'credential'
])

function jsonKeySegments(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function isSensitiveJsonKey(key, value) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!normalized) return false
  const metadata = JSON_METADATA_KEYS.has(normalized)
  const segments = jsonKeySegments(key)
  const compound = SENSITIVE_JSON_COMPOUNDS.includes(normalized) ||
    SENSITIVE_JSON_COMPOUNDS.some((part) => normalized.includes(part))
  const paired = segments.some((segment, index) =>
    index > 0 && SENSITIVE_JSON_COMPOUNDS.includes(segments[index - 1] + segment))
  const single = segments.some((segment) => SENSITIVE_JSON_SEGMENT_WORDS.has(segment))
  const sensitive = metadata || SENSITIVE_JSON_KEYS.has(normalized) ||
    SENSITIVE_JSON_SUFFIX.test(normalized) ||
    SENSITIVE_JSON_PREFIX.test(normalized) ||
    compound || paired || single
  if (!sensitive) return false
  // Token-count metadata is safe only when it is actually numeric. A string,
  // object, null, or other opaque value under one of these names is a
  // credential-shaped value and must not inherit the metadata exemption.
  if (metadata) {
    return typeof value !== 'number' || !Number.isFinite(value)
  }
  return true
}

function isSensitiveYamlKey(key, value) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '')
  if (JSON_METADATA_KEYS.has(normalized) && /^-?(?:\d+\.?\d*|\.\d+)$/.test(String(value ?? '').trim())) {
    return false
  }
  return isSensitiveJsonKey(key, value)
}

const SENSITIVE_KEY_FRAGMENT = /(?:^|[^A-Za-z0-9_])(?:api[_-]?key|api[_-]?token|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|credentials?)["']?\s*[:=]/i

function hasSensitiveKeyFragment(text) {
  return SENSITIVE_KEY_FRAGMENT.test(String(text || ''))
}

function hasUnsupportedYamlNodeProperty(key) {
  return /(^|\s)(?:!!|![A-Za-z]|&|\*)/.test(String(key || ''))
}

function redactTextSecrets(text) {
  return String(text || '')
    .replace(SECRET_KEY_PATTERN, '[REDACTED]')
    .replace(SECRET_ASSIGN_PATTERN, (line) => `${line.split('=')[0].trim()}=[REDACTED]`)
}

const MAX_JSON_NESTING = 32
const MAX_JSON_STRING_CHARS = 64 * 1024

function isLikelyJsonContainer(text) {
  const trimmed = String(text || '').trim()
  const opener = trimmed[0]
  if (opener !== '{' && opener !== '[') return false
  const next = trimmed.slice(1).trimStart()[0] ?? ''
  if (opener === '{') return next === '}' || next === '"'
  return next === ']' || next === '"' || next === '[' || next === '{' ||
    next === '-' || /\d/.test(next) || next === 't' || next === 'f' || next === 'n'
}

function redactJsonString(value, state, depth) {
  let redacted = redactTextSecrets(value)
  if (redacted !== value) state.changed = true
  const trimmed = value.trim()
  const container = isLikelyJsonContainer(value)
  const quoted = trimmed.startsWith('"') && trimmed.endsWith('"')
  const sensitiveFragment = hasSensitiveKeyFragment(value)
  const candidate = container || quoted || sensitiveFragment
  if (candidate && (depth >= MAX_JSON_NESTING || value.length > MAX_JSON_STRING_CHARS)) {
    throw new Error('refusing to bundle excessively nested JSON')
  }
  if (value.length > MAX_JSON_STRING_CHARS || !candidate) return redacted

  try {
    const parsed = JSON.parse(value)
    if (!parsed || (typeof parsed !== 'object' && typeof parsed !== 'string')) return redacted
    if (typeof parsed === 'string' && parsed === value) return redacted
    const nestedState = { changed: false }
    const nested = redactJsonValue(parsed, nestedState, depth + 1)
    if (nestedState.changed) {
      state.changed = true
      return JSON.stringify(nested)
    }
  } catch {
    if (container || sensitiveFragment) throw new Error('refusing to bundle malformed JSON')
  }
  return redacted
}

function redactJsonValue(value, state, depth = 0) {
  if (depth > MAX_JSON_NESTING) throw new Error('refusing to bundle excessively nested JSON')
  if (Array.isArray(value)) {
    return value.map((entry) => redactJsonValue(entry, state, depth + 1))
  }
  if (value && typeof value === 'object') {
    const result = Object.create(null)
    const outputKeys = new Set()
    for (const [key, entry] of Object.entries(value)) {
      const outputKey = redactTextSecrets(key)
      if (outputKeys.has(outputKey)) {
        throw new Error('refusing to bundle JSON with duplicate redacted keys')
      }
      outputKeys.add(outputKey)
      if (outputKey !== key) state.changed = true
      if (isSensitiveJsonKey(key, entry)) {
        state.changed = true
        result[outputKey] = '[REDACTED]'
      } else {
        result[outputKey] = redactJsonValue(entry, state, depth + 1)
      }
    }
    return result
  }
  if (typeof value === 'string') return redactJsonString(value, state, depth)
  return value
}

function redactParsedJson(input, value) {
  const state = { changed: false }
  const redacted = redactJsonValue(value, state)
  // Valid JSON is serialized only when the decoded structure actually
  // changed. Returning the original input otherwise avoids applying raw-text
  // regular expressions to JSON source and preserves unrelated formatting.
  if (!state.changed) return input
  const serialized = JSON.stringify(redacted)
  return input.endsWith('\n') ? `${serialized}\n` : serialized
}

function hasMalformedJsonMarkup(input) {
  return /[{}\[\]\\]/.test(input) || hasSensitiveKeyFragment(input)
}

function redactJsonText(input) {
  if (!input.trim()) return input
  try {
    return redactParsedJson(input, JSON.parse(input))
  } catch {
    // Try JSON Lines before falling back to the existing text redactor.
  }
  const lines = input.split('\n')
  const parsed = []
  const failures = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim()) {
      parsed.push(null)
      continue
    }
    try {
      parsed.push({ ok: true, value: JSON.parse(line) })
    } catch {
      parsed.push({ ok: false })
      failures.push(index)
    }
  }
  if (failures.length > 0) {
    const hasJsonValue = parsed.some((entry) => entry?.ok)
    const hasContainerFailure = failures.some((index) => /^\s*[\[{]/.test(lines[index]))
    if (hasJsonValue || hasContainerFailure || /^\s*[\[{]/.test(input) || hasMalformedJsonMarkup(input)) {
      throw new Error('refusing to bundle malformed JSON')
    }
    return redactTextSecrets(input)
  }
  return lines.map((line, index) => {
    if (!line.trim()) return line
    return redactParsedJson(line, parsed[index].value)
  }).join('\n')
}

// JSON and JSONL inputs are parsed structurally so escaped keys and nested
// values cannot bypass redaction. Source files and prose retain text-only
// redaction, avoiding changes to executable wrapper code.
export function redactSecrets(text, { json = false } = {}) {
  const input = String(text || '')
  return json ? redactJsonText(input) : redactTextSecrets(input)
}

function normalizeBundlePath(relPath) {
  return String(relPath || '').replaceAll('\\', '/')
}

export function isSecretPath(relPath) {
  return SECRET_FILENAME_PATTERN.test(normalizeBundlePath(relPath))
}

function decodeYamlKey(raw) {
  const text = String(raw || '').trim()
  if (text.startsWith('"')) {
    try {
      const decoded = JSON.parse(text)
      return typeof decoded === 'string'
        ? { key: decoded, unsupported: false }
        : { key: null, unsupported: true }
    } catch {
      return { key: null, unsupported: true }
    }
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) return { key: null, unsupported: true }
    return { key: text.slice(1, -1).replaceAll("''", "'"), unsupported: false }
  }
  return { key: text, unsupported: false }
}

function parseYamlKeyAt(input, start, { multiline = false } = {}) {
  let cursor = start
  while (cursor < input.length && /\s/.test(input[cursor])) cursor++
  if (cursor >= input.length) return null
  const quote = input[cursor]

  if (quote === '"' || quote === "'") {
    let index = cursor + 1
    let escaped = false
    for (; index < input.length; index++) {
      const char = input[index]
      if (escaped) {
        escaped = false
        continue
      }
      if (quote === '"' && char === '\\') {
        escaped = true
        continue
      }
      if (char !== quote) continue
      if (quote === "'" && input[index + 1] === "'") {
        index++
        continue
      }
      const decoded = decodeYamlKey(input.slice(cursor, index + 1))
      let end = index + 1
      while (end < input.length && (
        input[end] === ' ' || input[end] === '\t' || (multiline && /\s/.test(input[end]))
      )) end++
      return { ...decoded, valueStart: input[end] === ':' ? end + 1 : null }
    }
    return { key: null, unsupported: true, valueStart: null }
  }

  let index = cursor
  while (index < input.length && !/[:,\[\]{}\r\n]/.test(input[index])) index++
  const raw = input.slice(cursor, index).trim()
  if (!raw) return null
  const decoded = decodeYamlKey(raw)
  let end = index
  while (end < input.length && (
    input[end] === ' ' || input[end] === '\t' || (multiline && /\s/.test(input[end]))
  )) end++
  return { ...decoded, valueStart: input[end] === ':' ? end + 1 : null }
}

function yamlValueAt(input, index) {
  if (index === null || index === undefined) return ''
  const value = /^\s*([^,\n}\]]*)/.exec(input.slice(index))?.[1] ?? ''
  return value.replace(/\s+#.*$/, '').trim()
}

function hasEscapedYamlSecrets(text) {
  const input = String(text || '')
  const doubleQuoted = /"(?:\\[\s\S]|[^"\\])*"/g
  let match
  while ((match = doubleQuoted.exec(input)) !== null) {
    let decoded
    try {
      decoded = JSON.parse(match[0])
    } catch {
      // Unsupported YAML double-quote escapes are excluded fail-closed.
      if (match[0].includes('\\')) return true
      continue
    }
    if (typeof decoded === 'string' &&
      (redactTextSecrets(decoded) !== decoded || hasSensitiveKeyFragment(decoded))) return true
  }
  return false
}

function yamlKeyIsUnsafe(key, value) {
  return hasUnsupportedYamlNodeProperty(key) ||
    isSensitiveYamlKey(key, value) ||
    hasSensitiveKeyFragment(key) ||
    hasSensitiveKeyFragment(value)
}

function hasSensitiveYamlKey(text) {
  const input = String(text || '')
  const lines = input.split(/\r?\n/)

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    // Flow collections are handled by the marker scanner below. Parsing their
    // first key as a block key would include closing braces in the value.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) continue

    let start = 0
    while (start < line.length && /\s/.test(line[start])) start++
    if (line[start] === '-' && /\s/.test(line[start + 1] || '')) {
      start++
      while (start < line.length && /\s/.test(line[start])) start++
    }

    if (line[start] === '?' && /\s/.test(line[start + 1] || '')) {
      const parsed = parseYamlKeyAt(line, start + 1)
      if (parsed?.unsupported) return true
      if (parsed?.key) {
        let value = yamlValueAt(line, parsed.valueStart)
        if (parsed.valueStart === null) {
          const next = lines[lineIndex + 1]
          if (next && /^\s*:/.test(next)) {
            value = next.replace(/^\s*:\s*/, '').replace(/\s+#.*$/, '').trim()
          }
        }
        if (yamlKeyIsUnsafe(parsed.key, value)) return true
      }
      continue
    }

    const parsed = parseYamlKeyAt(line, start)
    if (parsed?.unsupported) return true
    if (parsed?.key) {
      const value = yamlValueAt(line, parsed.valueStart)
      if (yamlKeyIsUnsafe(parsed.key, value)) return true
    }
  }

  // Scan flow entries and explicit mappings across line boundaries. The key
  // parser respects quoted colons and reports unsupported quoted syntax so the
  // file is excluded instead of risking a credential-bearing bypass.
  for (let index = 0; index < input.length; index++) {
    const marker = input[index]
    if (marker !== '{' && marker !== ',' && marker !== '?') continue
    const parsed = parseYamlKeyAt(input, index + 1, { multiline: true })
    if (!parsed) continue
    if (parsed.unsupported) return true
    if (parsed.key && yamlKeyIsUnsafe(parsed.key, yamlValueAt(input, parsed.valueStart))) return true
  }
  return false
}

function isWithinRoot(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function assertSourceRoot(dir) {
  if (!dir || !existsSync(dir)) return
  const st = lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing symlinked source root: ${dir}`)
  }
}

function ensureOutputDirectory(outDir, targetDir) {
  const root = resolve(outDir)
  const target = resolve(targetDir)
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`refusing output path outside bundle: ${targetDir}`)
  }
  const rootStat = lstatSync(root)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`refusing symlinked output root: ${outDir}`)
  }
  const rootReal = realpathSync(root)
  let current = root
  for (const part of rel ? rel.split(sep) : []) {
    current = join(current, part)
    if (existsSync(current)) {
      const st = lstatSync(current)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`refusing symlink in output path: ${current}`)
      }
    } else {
      mkdirSync(current)
    }
    if (!isWithinRoot(rootReal, realpathSync(current))) {
      throw new Error(`refusing output path outside bundle: ${current}`)
    }
  }
}

function listFilesRecursive(dir, { maxFiles = 400, maxBytes = 512 * 1024 } = {}) {
  if (!dir) return []
  let rootStat
  try {
    rootStat = lstatSync(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`refusing symlink or non-directory source root: ${dir}`)
  }
  const root = realpathSync(dir)

  const out = []
  const walk = (cur) => {
    if (out.length >= maxFiles) return
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name)
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        throw new Error(`refusing symlink in portable bundle: ${abs}`)
      }
      if (st.isDirectory() && (name === '__pycache__' || name === '.pytest_cache')) continue
      if (st.isFile() && /\.(?:pyc|pyo)$/i.test(name)) continue
      if (st.isDirectory()) {
        const real = realpathSync(abs)
        if (!isWithinRoot(root, real)) throw new Error(`refusing path outside source root: ${abs}`)
        walk(abs)
      } else if (st.isFile() && st.size <= maxBytes) {
        const real = realpathSync(abs)
        if (!isWithinRoot(root, real)) throw new Error(`refusing path outside source root: ${abs}`)
        out.push(abs)
      }
      if (out.length >= maxFiles) return
    }
  }
  walk(dir)
  return out
}

/**
 * Build the portable bundle as an in-memory file map { relPath -> content }.
 * Everything is derived from the repo + state dirs; nothing is mutated.
 */
export function buildPortableBundle({
  repoDir = process.cwd(),
  stateDir = join(process.env.HOME || '', '.local', 'state', 'curl-ai-bridge'),
  maxFileBytes = 256 * 1024
} = {}) {
  assertSourceRoot(repoDir)
  assertSourceRoot(stateDir)
  const files = new Map()
  let excludedSecrets = 0
  let redactedFiles = 0

  const put = (relPath, content) => {
    const normalized = normalizeBundlePath(relPath)
    // YAML has no standard parser in this packer; exclude sensitive-key files
    // instead of risking an incomplete text redaction.
    const yamlWithSecrets = /\.ya?ml$/i.test(normalized) &&
      (hasSensitiveYamlKey(content) || hasEscapedYamlSecrets(content))
    if (isSecretPath(normalized) || yamlWithSecrets) {
      excludedSecrets++
      return
    }
    let text
    try {
      text = redactSecrets(content, { json: /\.(?:json|jsonl)$/i.test(normalized) })
    } catch (error) {
      // A file that cannot be safely transformed is excluded and counted;
      // one malformed input must not abort every other portable artifact.
      if (typeof error?.message === 'string' && error.message.startsWith('refusing to bundle')) {
        excludedSecrets++
        return
      }
      throw error
    }
    if (text !== content) redactedFiles++
    if (files.has(normalized)) throw new Error(`duplicate portable bundle path: ${normalized}`)
    files.set(normalized, text)
  }

  // 1. Workflow scripts (the swarm loop itself).
  const scriptsDir = join(repoDir, 'scripts')
  if (existsSync(scriptsDir)) {
    for (const abs of listFilesRecursive(scriptsDir)) {
      const name = basename(abs)
      if (/^swarm-.*\.mjs$/.test(name)) {
        const raw = readFileSync(abs, 'utf8')
        if (raw.length <= maxFileBytes) put(join('workflows', name), raw)
      }
    }
  }

  // 2. Repository workflows and governance documents (portable copy).
  const workflowsDir = join(repoDir, 'workflows')
  if (existsSync(workflowsDir)) {
    for (const abs of listFilesRecursive(workflowsDir)) {
      const rel = relative(workflowsDir, abs)
      const raw = readFileSync(abs, 'utf8')
      if (raw.length <= maxFileBytes) put(join('workflows', rel), raw)
    }
  }
  const governanceDir = join(repoDir, 'docs/governance')
  if (existsSync(governanceDir)) {
    for (const abs of listFilesRecursive(governanceDir)) {
      const rel = relative(governanceDir, abs)
      const raw = readFileSync(abs, 'utf8')
      if (raw.length <= maxFileBytes) put(join('docs/governance', rel), raw)
    }
  }

  // 3. Lessons subset (decision lessons + register).
  const lessonsDir = join(stateDir, 'lessons')
  for (const abs of listFilesRecursive(lessonsDir, { maxFiles: 50 })) {
    put(join('state', 'lessons', relative(lessonsDir, abs)), readFileSync(abs, 'utf8'))
  }

  // 3. Queue + cases snapshot.
  const queueDir = join(stateDir, 'queue')
  for (const sub of ['active', 'cases']) {
    for (const abs of listFilesRecursive(join(queueDir, sub), { maxFiles: 100 })) {
      put(join('state', 'queue', sub, relative(join(queueDir, sub), abs)), readFileSync(abs, 'utf8'))
    }
  }

  // 4. Ideas docs (portable knowledge).
  const ideasDir = join(repoDir, 'docs', 'ideas')
  for (const abs of listFilesRecursive(ideasDir, { maxFiles: 100 })) {
    put(join('docs', 'ideas', relative(ideasDir, abs)), readFileSync(abs, 'utf8'))
  }

  const manifest = {
    schema: 'portable-workspace/v1',
    createdAt: new Date().toISOString(),
    repoDir,
    stateDir,
    fileCount: files.size,
    excludedSecrets,
    redactedFiles,
    contents: {
      workflows: [...files.keys()].filter((p) => p.startsWith('workflows/')),
      state: [...files.keys()].filter((p) => p.startsWith('state/')),
      docs: [...files.keys()].filter((p) => p.startsWith('docs/'))
    }
  }

  return {
    ok: true,
    manifest,
    files,
    totalChars: [...files.values()].reduce((n, c) => n + c.length, 0)
  }
}

/** Write the bundle to an output directory. Returns the manifest summary. */
export function writePortableBundle(bundle, outDir) {
  if (!outDir) throw new Error('writePortableBundle: outDir required')
  mkdirSync(outDir, { recursive: true })
  const written = new Set()
  const writeOutput = (rel, content, { manifest = false } = {}) => {
    const normalized = normalizeBundlePath(rel)
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..') || isSecretPath(normalized) || (!manifest && normalized === 'manifest.json')) {
      throw new Error(`refusing unsafe portable bundle path: ${rel}`)
    }
    if (written.has(normalized)) throw new Error(`duplicate portable bundle path: ${normalized}`)
    written.add(normalized)
    const abs = join(outDir, ...normalized.split('/'))
    ensureOutputDirectory(outDir, dirname(abs))
    let existing
    try { existing = lstatSync(abs) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (existing && (existing.isSymbolicLink() || existing.nlink > 1)) {
      throw new Error(`refusing unsafe output file: ${abs}`)
    }
    writeFileSync(abs, content)
  }
  for (const [rel, content] of bundle.files) writeOutput(rel, content)
  const manifestPath = join(outDir, 'manifest.json')
  writeOutput('manifest.json', `${JSON.stringify(bundle.manifest, null, 2)}\n`, { manifest: true })
  return { ok: true, outDir, manifestPath, fileCount: bundle.manifest.fileCount }
}

const isMain = process.argv[1] && process.argv[1].endsWith('swarm-portable-pack.mjs')

if (isMain) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`Usage: node scripts/swarm-portable-pack.mjs [options]
      --repo <dir>       Repo root (default: cwd)
      --state <dir>      State root (default: ~/.local/state/curl-ai-bridge)
  -o, --out <dir>        Write bundle here (required to persist; prints summary otherwise)
      --json             Output full JSON summary
  -h, --help             Show this help
`)
    process.exit(0)
  }
  const opt = (flag) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : null
  }
  const bundle = buildPortableBundle({ repoDir: opt('--repo') || process.cwd(), stateDir: opt('--state') || undefined })
  const out = opt('--out')
  if (out) {
    const res = writePortableBundle(bundle, out)
    process.stdout.write(JSON.stringify({ ...res, excludedSecrets: bundle.manifest.excludedSecrets, redactedFiles: bundle.manifest.redactedFiles }) + '\n')
  } else {
    const { manifest, totalChars } = bundle
    process.stdout.write(JSON.stringify({ ok: true, fileCount: manifest.fileCount, totalChars, excludedSecrets: manifest.excludedSecrets, redactedFiles: manifest.redactedFiles, workflows: manifest.contents.workflows.length, state: manifest.contents.state.length, docs: manifest.contents.docs.length }) + '\n')
  }
}

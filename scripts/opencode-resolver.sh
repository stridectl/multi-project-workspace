#!/bin/sh
# POSIX shell binding for opencode-resolver/v1.
# stdout: selected absolute executable path; stderr: structured JSON on failure.
# Exit: 0 success, 2 invalid explicit OPENCODE_BIN, 127 unresolved.
# Resolve the binding and invoking wrapper without relying on Bash features.
canonical_path() {
  _candidate=$1
  if command -v readlink >/dev/null 2>&1; then
    _resolved=$(readlink -f "$_candidate" 2>/dev/null) && {
      printf '%s\n' "$_resolved"
      return 0
    }
  fi
  _parent=$(dirname "$_candidate")
  _base=$(basename "$_candidate")
  (CDPATH= cd -P "$_parent" 2>/dev/null && printf '%s/%s\n' "$(pwd -P)" "$_base")
}
OPENCODE_RESOLVER_SELF_PATH=$(canonical_path "$0" 2>/dev/null || printf '%s' "$0")
export OPENCODE_RESOLVER_SELF_PATH
if [ -n "${OPENCODE_CALLER_PATH:-}" ]; then
  OPENCODE_CALLER_REAL_PATH=$(canonical_path "$OPENCODE_CALLER_PATH" 2>/dev/null || printf '%s' "$OPENCODE_CALLER_PATH")
  export OPENCODE_CALLER_REAL_PATH
fi
command -v node >/dev/null 2>&1 || {
  printf '%s\n' '{"ok":false,"reason":"opencode_not_found","binPath":null,"realPath":null,"detail":"Node.js is required by the OpenCode resolver binding.","checked":[],"skipped":[]}' >&2
  exit 127
}
exec node - "$@" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const delimiter = path.delimiter
const checked = []
const skipped = []
const cwd = process.cwd()
const abs = (p) => path.resolve(cwd, p)
const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
function validate(candidate) {
  let link
  try { link = fs.lstatSync(candidate) } catch (error) { return { ok: false, status: error && ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'not_found' : 'not_executable' } }
  try {
    const realPath = fs.realpathSync(candidate)
    if (!fs.statSync(realPath).isFile()) return { ok: false, status: 'not_executable' }
    fs.accessSync(realPath, fs.constants.X_OK)
    return { ok: true, realPath }
  } catch (error) {
    if (link.isSymbolicLink() && ['ENOENT', 'ELOOP'].includes(error && error.code)) return { ok: false, status: 'broken_or_loop' }
    return { ok: false, status: 'not_executable' }
  }
}
function add(candidate, source) { const item = { candidate: abs(candidate), source }; checked.push(item); return item.candidate }
function succeed(selected) {
  if (process.env.OPENCODE_RESOLVER_JSON === '1') {
    process.stdout.write(JSON.stringify({ ok: true, ...selected, checked, skipped }) + '\n')
  } else {
    process.stdout.write(selected.binPath + '\n')
  }
  process.exit(0)
}
function fail(reason, detail) {
  process.stderr.write(JSON.stringify({ ok: false, reason, binPath: null, realPath: null, detail, checked, skipped }) + '\n')
  process.exit(reason === 'invalid_opencode_bin' ? 2 : 127)
}
function wrapperSignature(candidate, realPath) {
  if (path.basename(candidate) !== 'opencode') return false
  try {
    return fs.readFileSync(realPath, 'utf8').trim().split(/\r?\n/).some(line =>
      /^exec\s+["']?\$\(dirname\s+["']?\$0["']?\)["']?\/opencode["']?\s+["']?\$@["']?\s*$/.test(line.trim()))
  } catch { return false }
}
const excluded = new Set()
for (const item of [
  process.env.OPENCODE_RESOLVER_SELF_PATH || '',
  process.env.OPENCODE_CALLER_REAL_PATH || process.env.OPENCODE_CALLER_PATH || '',
  ...(process.env.OPENCODE_EXCLUDE_REAL_PATHS || '').split(delimiter)
]) {
  if (item.trim()) {
    const resolved = real(abs(item.trim()))
    if (resolved) excluded.add(resolved)
  }
}
let hadSelfReference = false
function select(candidate, source, failClosed = false) {
  const absolute = add(candidate, source)
  const result = validate(absolute)
  if (!result.ok) {
    skipped.push({ candidate: absolute, source, status: result.status })
    return null
  }
  if (excluded.has(result.realPath) || wrapperSignature(absolute, result.realPath)) {
    skipped.push({ candidate: absolute, realPath: result.realPath, source, status: 'self_referential_wrapper' })
    hadSelfReference = true
    if (failClosed) fail('invalid_opencode_bin', `OPENCODE_BIN resolves to a self-referential OpenCode wrapper: ${absolute}`)
    return null
  }
  return { binPath: absolute, realPath: result.realPath, source }
}
const override = typeof process.env.OPENCODE_BIN === 'string' ? process.env.OPENCODE_BIN.trim() : ''
if (override) {
  const selected = select(override, 'override', true)
  if (!selected) fail('invalid_opencode_bin', `OPENCODE_BIN is not an executable regular file: ${abs(override)}`)
  succeed(selected)
}
const home = process.env.HOME && process.env.HOME.trim() ? abs(process.env.HOME.trim()) : process.env.HOME || ''
const stridectlHome = process.env.STRIDECTL_HOME && process.env.STRIDECTL_HOME.trim() ? abs(process.env.STRIDECTL_HOME.trim()) : path.join(home, '.stridectl')
const sandbox = select(path.join(stridectlHome, 'bin', 'opencode'), 'stridectl_sandbox')
if (sandbox) succeed(sandbox)
for (const entry of (process.env.PATH || '').split(delimiter)) {
  if (!entry) continue
  const candidate = abs(path.join(entry, 'opencode'))
  checked.push({ candidate, source: 'path' })
  const result = validate(candidate)
  if (!result.ok) { skipped.push({ candidate, source: 'path', status: result.status }); continue }
  if (excluded.has(result.realPath) || wrapperSignature(candidate, result.realPath)) {
    skipped.push({ candidate, realPath: result.realPath, source: 'path', status: 'self_referential_wrapper' })
    hadSelfReference = true
    continue
  }
  succeed({ binPath: candidate, realPath: result.realPath, source: 'path' })
}
const legacy = select(path.join(home, '.opencode', 'bin', 'opencode'), 'legacy_fallback')
if (legacy) succeed(legacy)
fail(hadSelfReference ? 'self_referential_wrapper' : 'opencode_not_found', hadSelfReference
  ? 'Self-referential OpenCode wrappers were rejected and no later resolution tier succeeded.'
  : 'No executable OpenCode binary was found in the configured resolution tiers.')
NODE

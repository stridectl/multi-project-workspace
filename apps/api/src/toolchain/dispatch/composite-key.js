/**
 * Labeled composite keys (MM-NAMING-SYSTEM): cli=<v>|session=<v>.
 * Legacy `<cli>:<sessionId>` keys normalize input-side for dual-read;
 * bare session ids (no cli segment) pass through unchanged.
 */
const norm = (v) => (v === undefined || v === null ? null : String(v))

export function compositeKeyFor(cli, sessionId) {
  return `cli=${norm(cli) ?? ''}|session=${norm(sessionId) ?? ''}`
}

export function normalizeCompositeKey(key) {
  if (typeof key !== 'string' || !key) return key ?? null
  if (key.includes('|session=')) return key
  const idx = key.indexOf(':')
  return idx > 0 ? `cli=${key.slice(0, idx)}|session=${key.slice(idx + 1)}` : key
}

export function sessionIdOfCompositeKey(key) {
  if (typeof key !== 'string' || !key) return null
  const normalized = normalizeCompositeKey(key)
  const marker = '|session='
  const at = normalized.indexOf(marker)
  return at >= 0 ? normalized.slice(at + marker.length) : normalized
}

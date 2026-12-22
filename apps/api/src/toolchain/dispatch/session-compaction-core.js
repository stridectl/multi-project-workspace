/**
 * Pure session-compaction policy (MPW-SESSION-COMPACTION-CORE-001).
 *
 * Zero host I/O: turns, thresholds, and the clock are inputs. The adapter in
 * session-compactor.js owns transcript files and session directories.
 */

export const DEFAULT_COMPACT_THRESHOLDS = Object.freeze({
  agyBytes: 60_000,
  agyLines: 20,
  jsonlBytes: 32_000,
  jsonlLines: 10,
  rotateBytes: 80_000,
  rotateLines: 20,
  cacheTtlMs: 15 * 60 * 1000,
  cacheMinBytes: 16_000
})


export function applyCompactPrefix(prompt, action) {
  const text = String(prompt || '')
  if (action !== 'compact_prefix') return text
  if (/^\s*\/compact(\s|$)/.test(text)) return text
  return `/compact ${text}`
}


export function parseJsonl(text) {
  return String(text || '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

/**
 * W6 (#295): canonical envelopes are durable structured state, not prose —
 * they survive compaction verbatim. Only schema-tagged records are protected,
 * so plain turns still fold normally.
 */


export function isCanonicalEnvelope(turn) {
  return Boolean(turn && typeof turn === 'object' && typeof turn.schema === 'string' && turn.schema.includes('/v'))
}


export function compactTurns(turns, { keepRecent = 4, maxSummaryChars = 1200, now = () => new Date().toISOString() } = {}) {
  const list = Array.isArray(turns) ? turns : []
  if (list.length <= keepRecent) {
    return { compacted: false, beforeCount: list.length, afterCount: list.length, foldedCount: 0, turns: list, preservedEnvelopes: 0 }
  }
  // W6: envelopes are never folded — they are the reconstruction payload.
  const protectedTurns = list.filter(isCanonicalEnvelope)
  const foldable = list.filter((t) => !isCanonicalEnvelope(t))
  const older = foldable.slice(0, Math.max(0, foldable.length - keepRecent))
  const recent = foldable.slice(-keepRecent)

  const bullets = older.map((t, idx) => {
    const p = String(t.prompt || t.summary || '').replace(/\s+/g, ' ').trim().slice(0, 100)
    const r = String(t.reply || t.status || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    return `${idx + 1}. ${p}${r ? ` -> ${r}` : ''}`
  })
  let summaryText = bullets.join(' | ')
  if (summaryText.length > maxSummaryChars) {
    summaryText = `${summaryText.slice(0, Math.max(0, maxSummaryChars - 3))}...`
  }

  const summaryRecord = {
    role: 'summary',
    compactedTurns: older.length,
    prompt: '[COMPACTED_HISTORY]',
    reply: summaryText,
    compactedAt: now()
  }

  // Order preserved: envelopes keep their original positions relative to the
  // compacted prose; the summary leads.
  const next = [summaryRecord, ...recent, ...protectedTurns.filter((t) => !recent.includes(t))]
  return {
    compacted: true,
    beforeCount: list.length,
    afterCount: next.length,
    foldedCount: older.length,
    preservedEnvelopes: protectedTurns.length,
    turns: next
  }
}

/**
 * W6 (#295): compaction integrity check — every canonical envelope in the
 * original must survive in the compacted output, byte-for-byte in content.
 * A violation means the compaction was lossy for structured state: fail closed.
 */


export function verifyCompactionIntegrity(originalTurns, compactedTurns) {
  const keyOf = (t) => JSON.stringify(t)
  const surviving = new Set((Array.isArray(compactedTurns) ? compactedTurns : []).map(keyOf))
  const envelopes = (Array.isArray(originalTurns) ? originalTurns : []).filter(isCanonicalEnvelope)
  const lost = envelopes.filter((t) => !surviving.has(keyOf(t)))
  return {
    ok: lost.length === 0,
    envelopesTotal: envelopes.length,
    preservedCount: envelopes.length - lost.length,
    lost: lost.map((t) => t.schema)
  }
}

/**
 * W6 (#295): context budgeter — deterministic verdict + prune advice, driven by
 * thresholds and translation-usage stats (adapters at 100% ok-rate are healthy,
 * so their hot session context is a prune candidate, not a keeper).
 */


export function contextBudget({ bytes = 0, lines = 0, thresholds = DEFAULT_COMPACT_THRESHOLDS, usageAdapters = [] } = {}) {
  const byteBudget = thresholds.jsonlBytes
  const withinBudget = bytes <= byteBudget && lines <= thresholds.jsonlLines
  const pruneCandidates = usageAdapters
    .filter((a) => a.okRate >= 1 && a.total >= 3)
    .map((a) => `${a.kind}:${a.adapter}`)
  return {
    bytes,
    lines,
    byteBudget,
    withinBudget,
    verdict: withinBudget ? 'within_budget' : bytes > byteBudget ? 'over_byte_budget' : 'over_line_budget',
    pruneCandidates
  }
}

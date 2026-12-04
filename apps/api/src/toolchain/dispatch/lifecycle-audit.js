/**
 * LIFECYCLE AUDIT (#259) — best-effort durable event trail for split-brain guards.
 *
 * Legacy layout retains the historical <stateRoot>/lifecycle-transitions.jsonl path.
 * Canonical layout appends only to ledger/lifecycle-transitions.jsonl through the
 * verified F4 canonical append adapter. A failed audit never changes a guard verdict.
 */
import { appendFileSync } from 'node:fs'
import { statePaths, resolveStateRootForPath } from '../../../../../scripts/swarm-state-paths.mjs'
import {
  appendCanonicalOnlyDurable,
  resolveVerifiedCanonicalContext
} from '../../../../../scripts/swarm-state-dual-resolver.mjs'

export const LIFECYCLE_TRANSITIONS_FILE = 'lifecycle-transitions.jsonl'
export const CANONICAL_LIFECYCLE_REL = 'ledger/lifecycle-transitions.jsonl'

/** Append one lifecycle event. Returns true on success, false on any I/O failure. */
export function appendLifecycleTransition(stateDir, event) {
  try {
    const root = resolveStateRootForPath(stateDir)
    const paths = statePaths({ ...process.env, SWARM_STATE_DIR: root })
    const record = { ...event, at: new Date().toISOString() }
    if (paths.layout === 'canonical') {
      const context = resolveVerifiedCanonicalContext({ stateRoot: paths.root })
      appendCanonicalOnlyDurable({
        stateRoot: paths.root,
        witnessRoot: context.witnessRoot,
        verifiedManifest: context.verifiedManifest,
        canonicalRel: CANONICAL_LIFECYCLE_REL,
        record
      })
    } else {
      appendFileSync(paths.lifecycleTransitionsPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 })
    }
    return true
  } catch {
    return false
  }
}

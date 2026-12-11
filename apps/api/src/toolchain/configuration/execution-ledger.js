import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'

/**
 * Append-only execution ledger for mutating toolchain applies
 * (case WISH-BF037932, decision: both; ledger half).
 *
 * One JSONL record per executed apply lands under the state ledger root
 * (`<stateRoot>/ledger/toolchain-applies.jsonl`), following the dispatch /
 * quota journal append pattern (cf. lifecycle-audit.js, pool-calls journal).
 * The ledger is the authoritative audit record of what was applied, under
 * which mechanical authorization and operator verdict, with what outcome.
 * Appending is best-effort: a failed append never fails the apply itself
 * (lifecycle-audit precedent) — callers surface `ledger.appended=false`.
 *
 * Override the destination with TOOLCHAIN_LEDGER_PATH.
 */

export function ledgerPathFor(env = process.env) {
  if (env.TOOLCHAIN_LEDGER_PATH) return env.TOOLCHAIN_LEDGER_PATH
  return join(statePaths(env).ledgerRoot, 'toolchain-applies.jsonl')
}

export function appendExecutionLedger(record, { env = process.env } = {}) {
  const path = ledgerPathFor(env)
  const entry = { ...record, ts: new Date().toISOString() }
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { path, appended: true }
  } catch (error) {
    return { path, appended: false, error: String(error?.message || error) }
  }
}

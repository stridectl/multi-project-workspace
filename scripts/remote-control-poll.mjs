#!/usr/bin/env node
/**
 * SWARM-REMOTE-CONTROL-001 poll CLI (--dry-run by default).
 * Overnight hook remains OFF by default until explicitly enabled.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readDropboxControlSource } from './remote-control-sources.mjs'
import { parseDirectives } from './remote-control-parser.mjs'
import { dispatch, createLifecycleHandlers } from './remote-control-dispatcher.mjs'
import { resolveStateRoot } from './swarm-state-paths.mjs'

export function parsePollArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const k = a.slice(2)
    if (k === 'dry-run' || k === 'execute' || k === 'json') opts[k] = true
    else if (argv[i + 1] != null) opts[k] = argv[++i]
  }
  return opts
}

export function loadAllowlist(path) {
  if (!path) return null
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'))
    return doc?.allowlist ?? doc
  } catch {
    return null
  }
}

export function runRemoteControlPoll(argv = process.argv.slice(2), deps = {}) {
  const opts = parsePollArgs(argv)
  if (opts['dry-run'] && opts.execute) {
    const out = { ok: false, mode: null, error: 'conflicting_mode_flags', directivesFound: 0 }
    if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    else process.stdout.write(`remote-control-poll: error=${out.error}\n`)
    return { exitCode: 2, out }
  }

  const dryRun = !opts.execute
  const controlPath = opts['control-file'] ? resolve(opts['control-file']) : null
  const source = readDropboxControlSource(controlPath, { readFileSync: deps.readFileSync || readFileSync })
  if (!source.ok) {
    const out = { ok: false, mode: dryRun ? 'dry-run' : 'execute', error: source.error, directivesFound: 0, accepted: [], rejected: [] }
    if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    else process.stdout.write(`remote-control-poll: mode=${out.mode} ok=false error=${out.error}\n`)
    return { exitCode: 1, out }
  }

  const allowlistPath = opts['allowlist-file'] !== undefined
    ? resolve(String(opts['allowlist-file']))
    : process.env.REMOTE_CONTROL_ALLOWLIST_FILE
      ? resolve(process.env.REMOTE_CONTROL_ALLOWLIST_FILE)
      : null
  const allowlist = allowlistPath ? loadAllowlist(allowlistPath) : null
  const items = source.directives.map((directive) => ({
    source: 'dropbox',
    raw: typeof directive === 'string' ? directive : JSON.stringify(directive),
  }))
  const parsed = parseDirectives(items, { now: opts.now ? Date.parse(opts.now) : Date.now(), allowlist })
  const out = {
    ok: parsed.degraded ? false : parsed.rejected.length === 0,
    mode: dryRun ? 'dry-run' : 'execute',
    error: parsed.degraded ? 'missing_allowlist' : null,
    directivesFound: source.directives.length,
    accepted: parsed.accepted.map((d) => ({ id: d.id, type: d.type })),
    rejected: parsed.rejected,
  }

  if (!dryRun && parsed.accepted.length) {
    const stateRoot = opts['state-dir'] ? resolve(opts['state-dir']) : resolveStateRoot()
    const ledgerPath = opts['ledger-file']
      ? resolve(opts['ledger-file'])
      : resolve(stateRoot, 'overnight', 'remote-control-ledger.jsonl')
    const lifecycle = createLifecycleHandlers({
      stateRoot,
      drainSec: opts['drain'] == null ? 60 : Math.max(0, Math.min(300, Number(opts['drain']) || 0)),
      fresh: Boolean(opts.fresh),
    })
    const handlers = {
      ...lifecycle,
      verdict: () => {},
      authorize_j3: () => {},
    }
    out.dispatched = dispatch(parsed.accepted, { ledgerPath, handlers })
  } else {
    out.dispatched = []
  }

  const hasDispatchFailure = out.dispatched.some((r) => r.status === 'failed' || r.status === 'refused')
  out.ok = !parsed.degraded && !hasDispatchFailure

  if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
  else process.stdout.write(
    `remote-control-poll: mode=${out.mode} ok=${out.ok} directives=${out.directivesFound} accepted=${out.accepted.length} rejected=${out.rejected.length}\n`
  )
  return { exitCode: out.ok ? 0 : 1, out }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { exitCode } = runRemoteControlPoll()
  process.exit(exitCode)
}

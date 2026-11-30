#!/usr/bin/env node
/**
 * SWARM-REMOTE-CONTROL-001 poll CLI (--dry-run by default).
 * Overnight hook remains OFF by default until explicitly enabled.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readDropboxControlSource } from './remote-control-sources.mjs'

const argv = process.argv.slice(2)
const opts = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (!a.startsWith('--')) continue
  const k = a.slice(2)
  if (k === 'dry-run' || k === 'execute' || k === 'json') opts[k] = true
  else opts[k] = argv[++i]
}

const dryRun = opts.execute ? false : true
const controlPath = opts['control-file'] ? resolve(opts['control-file']) : null
const source = readDropboxControlSource(controlPath, { readFileSync })

const out = {
  ok: source.ok,
  mode: dryRun ? 'dry-run' : 'execute',
  error: source.error || null,
  directivesFound: source.directives.length
}

if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
else process.stdout.write(`remote-control-poll: mode=${out.mode} ok=${out.ok} directives=${out.directivesFound}\n`)
process.exit(source.ok ? 0 : 1)

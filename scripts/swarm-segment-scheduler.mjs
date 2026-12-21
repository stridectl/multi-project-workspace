#!/usr/bin/env node
/**
 * Performance-ranked 24-hour swarm segment planner - JSON-input CLI.
 * Pure scheduling policy lives in the dispatch core; no dispatch, probes or
 * state mutation.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { buildSegmentSchedule } from '../apps/api/src/toolchain/dispatch/segment-scheduler-core.js'

export * from '../apps/api/src/toolchain/dispatch/segment-scheduler-core.js'

function parseArgs(argv) {
  const opts = { input: null, output: null, round: 1, roundStart: null, now: Date.now() }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--input') opts.input = argv[++i]
    else if (arg === '--output') opts.output = argv[++i]
    else if (arg === '--round') opts.round = Number(argv[++i])
    else if (arg === '--round-start') opts.roundStart = argv[++i]
    else if (arg === '--now') opts.now = Date.parse(argv[++i])
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error('unknown_argument:' + arg)
  }
  return opts
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write('Usage: node scripts/swarm-segment-scheduler.mjs --input <pools-and-events.json> [--round N] [--round-start ISO] [--output file]\n')
    } else {
      if (!opts.input) throw new Error('input_required')
      if (!Number.isFinite(opts.now)) throw new Error('now_invalid')
      const input = JSON.parse(readFileSync(opts.input, 'utf8'))
      const schedule = buildSegmentSchedule({
        pools: input.pools, events: input.events || [], nowMs: opts.now,
        roundNumber: opts.round, roundStartAt: opts.roundStart || new Date(opts.now).toISOString()
      })
      const output = JSON.stringify(schedule, null, 2) + '\n'
      if (opts.output) writeFileSync(opts.output, output, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      else process.stdout.write(output)
    }
  } catch (error) {
    process.stderr.write(String(error?.message || error) + '\n')
    process.exitCode = 1
  }
}

#!/usr/bin/env node
/**
 * Governed Dropbox Sync CLI:
 *   node scripts/swarm-dropbox-sync.mjs --read [--json]
 *   node scripts/swarm-dropbox-sync.mjs --write --agent <name> --role <role> --disposition <UPDATE|NO_UPDATE|CORRECTION> --body "<md>" [--json]
 *   node scripts/swarm-dropbox-sync.mjs --update-status-tick --summary-json '<json>' [--dir <path>] [--status-file <path>] [--json]
 */
import {
  readDropboxState,
  writeDropboxSyncNote,
  updateDropboxStatusTick
} from '../apps/api/src/toolchain/dispatch/dropbox-sync.js'

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const get = (flag, fallback = null) => {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback
}

if (has('-h') || has('--help')) {
  process.stdout.write([
    'Usage: node scripts/swarm-dropbox-sync.mjs [options]',
    '  --read                    Read Dropbox SwarmTracking state (default, strictly read-only)',
    '  --write                   Acquire exclusive write lease and publish a timestamped sync note',
    '  --update-status-tick      Acquire exclusive write lease and update status.json tick summary',
    '  --summary-json <json>     JSON summary object for --update-status-tick',
    '  --status-file <path>      Override Dropbox status.json path',
    '  --dir <path>              Override Dropbox SwarmTracking directory',
    '  --agent <name>            Agent name prefix (default: swarm)',
    '  --role <role>             Rotatable role (default: discoverer)',
    '  --disposition <kind>      UPDATE | NO_UPDATE | CORRECTION (default: UPDATE)',
    '  --body <text>             Markdown body for sync note',
    '  --json                    Output JSON'
  ].join('\n') + '\n')
  process.exit(0)
}

const dropboxDir = get('--dir', null)
const statusFile = get('--status-file', null)
const asJson = has('--json')

const modes = [has('--read') && 'read', has('--write') && 'write', has('--update-status-tick') && 'update-status-tick'].filter(Boolean)
let result

if (modes.length > 1) {
  result = { ok: false, reason: 'ambiguous_mode_flags', modes }
} else if (has('--update-status-tick')) {
  const rawSummary = get('--summary-json', null)
  if (!rawSummary) {
    result = { ok: false, reason: 'summary_json_required' }
  } else {
    try {
      const parsed = JSON.parse(rawSummary)
      result = updateDropboxStatusTick({
        dropboxDir,
        statusPath: statusFile,
        summary: parsed,
        holder: get('--agent', 'swarm-tick-notify')
      })
    } catch {
      result = { ok: false, reason: 'summary_json_malformed' }
    }
  }
} else if (has('--write')) {
  result = writeDropboxSyncNote({
    dropboxDir,
    agent: get('--agent', 'swarm'),
    role: get('--role', 'discoverer'),
    disposition: get('--disposition', 'UPDATE'),
    body: get('--body', '')
  })
} else {
  result = readDropboxState({ dropboxDir })
}

process.stdout.write(asJson ? `${JSON.stringify(result, null, 2)}\n` : `${result.ok ? 'ok' : 'blocked'}: ${result.path || result.reason || `rev=${result.revision}`}\n`)
process.exit(result.ok ? 0 : 2)

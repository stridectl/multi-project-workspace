#!/usr/bin/env node
/**
 * Governed `gemini-api` Swarm Worker (j1/j2 read-only roles: planner, reviewer, discoverer).
 *
 * - Reads Dropbox SwarmTracking state first (`readDropboxState`).
 * - Respects `Status: IDLE` (returns `NO_UPDATE` with zero API calls unless `--force`).
 * - Invokes `gemini-api` CLI with bounded context and optional `--sync` to publish
 *   a lease-fenced `gemini-api-sync-YYYY-MM-DD-HHMM-IST.md` note.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readDropboxState, writeDropboxSyncNote } from '../apps/api/src/toolchain/dispatch/dropbox-sync.js'

export const ALLOWED_ROLES = new Set(['planner', 'reviewer', 'discoverer'])

export function runGeminiApiWorker({
  role = 'reviewer',
  prompt = '',
  packFile = null,
  dropboxDir = null,
  sync = false,
  force = false,
  model = null,
  env = process.env,
  exec = execFileSync
} = {}) {
  if (!ALLOWED_ROLES.has(role)) {
    return { ok: false, reason: `disallowed_role:${role}`, allowedRoles: [...ALLOWED_ROLES] }
  }
  const state = readDropboxState({ dropboxDir, env })
  if (!state.ok) return state

  if (!force && String(state.inbox?.status || '').toUpperCase() === 'IDLE') {
    return { ok: true, skipped: true, disposition: 'NO_UPDATE', reason: 'inbox_idle', revision: state.revision }
  }

  const packContent = packFile && existsSync(packFile) ? readFileSync(packFile, 'utf8').slice(0, 8000) : ''
  const fullPrompt = [
    `Role: ${role} (read-only j1/j2)`,
    `Based-On-Revision: ${state.revision ?? 'unknown'}`,
    `Selected-Slice: ${state.inbox?.selectedSlice || 'NONE'}`,
    packContent ? `\n--- Context Pack ---\n${packContent}` : '',
    prompt ? `\n--- Task ---\n${prompt}` : ''
  ].filter(Boolean).join('\n')

  const args = ['generate', '--prompt', fullPrompt]
  if (model) args.push('--model', String(model))

  let output = ''
  try {
    output = String(exec('gemini-api', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })).trim()
  } catch (err) {
    return { ok: false, reason: 'gemini_api_exec_failed', detail: err?.message || String(err) }
  }

  let syncResult = null
  if (sync && output) {
    syncResult = writeDropboxSyncNote({
      dropboxDir: state.dir,
      env,
      agent: 'gemini-api',
      role,
      disposition: 'UPDATE',
      body: output.slice(0, 4000)
    })
  }

  return {
    ok: true,
    skipped: false,
    agent: 'gemini-api',
    role,
    revision: state.revision,
    selectedSlice: state.inbox?.selectedSlice || 'NONE',
    output,
    sync: syncResult
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))
if (isMain) {
  const argv = process.argv.slice(2)
  const has = (flag) => argv.includes(flag)
  const get = (flag, fallback = null) => {
    const idx = argv.indexOf(flag)
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback
  }
  if (has('-h') || has('--help')) {
    process.stdout.write([
      'Usage: node scripts/swarm-gemini-api.mjs [options]',
      '  --role <planner|reviewer|discoverer>  Read-only role (default: reviewer)',
      '  --prompt <text>                       Task prompt',
      '  --pack-file <path>                    Optional pre-packed context file (<=8KB)',
      '  --model <name>                        Optional gemini-api model override',
      '  --dir <path>                          Override Dropbox SwarmTracking dir',
      '  --sync                                Publish result via lease-fenced Dropbox sync',
      '  --force                               Run even when inbox Status is IDLE',
      '  --json                                Output JSON'
    ].join('\n') + '\n')
    process.exit(0)
  }
  const res = runGeminiApiWorker({
    role: get('--role', 'reviewer'),
    prompt: get('--prompt', ''),
    packFile: get('--pack-file', null),
    model: get('--model', null),
    dropboxDir: get('--dir', null),
    sync: has('--sync'),
    force: has('--force')
  })
  process.stdout.write(has('--json') ? `${JSON.stringify(res, null, 2)}\n` : `${res.ok ? 'ok' : 'error'}: ${res.reason || res.output?.slice(0, 120) || 'done'}\n`)
  process.exit(res.ok ? 0 : 2)
}

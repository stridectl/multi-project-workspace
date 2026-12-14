import { createServer } from 'node:http'
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { resolveEnv, ok, err } from './env.mjs'
import { buildOpenApiSpec } from './openapi.mjs'
import { listWorkflows, loadWorkflow, runWorkflow } from '../../../scripts/swarm-workflow.mjs'
import { projectSchedule, gatherLiveWork } from '../../../scripts/swarm-schedule.mjs'
import { collectWorktreesAndSessions } from './worktrees.mjs'
import { collectMergeReadiness } from './merge-readiness.mjs'

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept'
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { resolve({}) }
    })
  })
}

/**
 * Create a lightweight, zero-dependency HTTP+JSON+SSE server for swarm-api
 * (OpenCode-style server + thin clients/SDKs).
 */
export function createSwarmServer({ env = process.env, basePath = '/api/swarm' } = {}) {
  const sseClients = new Set()
  const emitEvent = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      try { res.write(frame) } catch { sseClients.delete(res) }
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname.startsWith(basePath)
      ? (url.pathname.slice(basePath.length) || '/')
      : url.pathname
    const method = (req.method || 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS)
      res.end()
      return
    }
    const resolved = resolveEnv(env)

    try {
      if (method === 'GET' && pathname === '/openapi.json') {
        const host = req.headers.host || '127.0.0.1:4100'
        return sendJson(res, 200, buildOpenApiSpec({ serverUrl: `http://${host}${basePath}` }))
      }

      if (method === 'GET' && pathname === '/env') {
        return sendJson(res, 200, ok('env', resolved))
      }

      if (method === 'GET' && pathname === '/status') {
        const { tasks, cases } = await gatherLiveWork({ env })
        const wtSnapshot = collectWorktreesAndSessions({ env, stateDir: resolved.SWARM_STATE_DIR })
        const mrSnapshot = collectMergeReadiness({ stateRoot: resolved.SWARM_STATE_DIR })
        return sendJson(res, 200, ok('status', {
          killSwitch: resolved.killSwitch,
          stateDir: resolved.SWARM_STATE_DIR,
          workflows: listWorkflows({ env }).length,
          counts: {
            tasks: tasks.length,
            cases: cases.length,
            worktrees: wtSnapshot.counts.worktrees,
            dirtyWorktrees: wtSnapshot.counts.dirtyWorktrees,
            sessions: wtSnapshot.counts.sessions,
            mergeReady: mrSnapshot.counts.mergeReady,
            needsReview: mrSnapshot.counts.needsReview
          },
          worktrees: wtSnapshot.counts,
          mergeReadiness: mrSnapshot.counts
        }))
      }

      if (method === 'GET' && pathname === '/worktrees') {
        const snapshot = collectWorktreesAndSessions({ env, stateDir: resolved.SWARM_STATE_DIR })
        return sendJson(res, 200, ok('worktrees', snapshot))
      }

      if (method === 'GET' && pathname === '/merge-readiness') {
        const snapshot = collectMergeReadiness({ stateRoot: resolved.SWARM_STATE_DIR })
        return sendJson(res, 200, ok('mergeReadiness', snapshot))
      }

      if (method === 'GET' && pathname === '/schedule') {
        const { tasks, cases } = await gatherLiveWork({ env })
        const plan = projectSchedule({ tasks, cases })
        return sendJson(res, 200, ok('schedule', plan))
      }

      if (method === 'GET' && pathname === '/workflows') {
        return sendJson(res, 200, ok('workflows', listWorkflows({ env })))
      }

      const runMatch = pathname.match(/^\/workflows\/([a-z0-9-]+)\/run$/)
      if (method === 'POST' && runMatch) {
        const wfId = runMatch[1]
        const loaded = loadWorkflow(wfId, { env })
        if (!loaded.ok) return sendJson(res, 404, err('workflow', 'not_found', loaded.reason))
        const body = await readJsonBody(req)
        const execute = Boolean(body.execute)
        if (execute && resolved.killSwitch === 'ARMED') {
          return sendJson(res, 423, err('workflow', 'kill_switch_armed', 'STOP_SWARM is armed', { recoverable: true }))
        }
        const result = runWorkflow(loaded.def, { execute, stateDir: resolved.SWARM_STATE_DIR })
        emitEvent('workflow.run', { id: wfId, execute, ok: result.ok })
        return sendJson(res, result.ok ? 200 : 400, result.ok ? ok('workflow', result) : err('workflow', 'run_failed', result.reason || 'workflow failed'))
      }

      if (method === 'POST' && pathname === '/stop') {
        const ovDir = join(resolved.SWARM_STATE_DIR, 'overnight')
        mkdirSync(ovDir, { recursive: true })
        writeFileSync(join(ovDir, 'STOP_SWARM'), `armed_via_api ${new Date().toISOString()}\n`)
        emitEvent('killSwitch', { killSwitch: 'ARMED' })
        return sendJson(res, 200, ok('killSwitch', { killSwitch: 'ARMED' }))
      }

      if (method === 'POST' && pathname === '/resume') {
        const stopFile = join(resolved.SWARM_STATE_DIR, 'overnight', 'STOP_SWARM')
        if (existsSync(stopFile)) unlinkSync(stopFile)
        emitEvent('killSwitch', { killSwitch: 'clear' })
        return sendJson(res, 200, ok('killSwitch', { killSwitch: 'clear' }))
      }

      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          ...CORS_HEADERS,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        })
        res.write(`event: connected\ndata: ${JSON.stringify({ killSwitch: resolved.killSwitch })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      return sendJson(res, 404, err('api', 'not_found', `No route for ${method} ${pathname}`))
    } catch (e) {
      return sendJson(res, 500, err('api', 'internal_error', e?.message || String(e)))
    }
  })

  return { server, emitEvent }
}

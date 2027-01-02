import { createServer, request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { resolveEnv, ok, err } from './env.mjs'
import { buildOpenApiSpec } from './openapi.mjs'
import { createEventStream, parseLastEventId } from './events.mjs'
import { listWorkflows, loadWorkflow, runWorkflow } from '../../../scripts/swarm-workflow.mjs'
import { projectSchedule, gatherLiveWork } from '../../../scripts/swarm-schedule.mjs'
import { collectWorktreesAndSessions } from './worktrees.mjs'
import { collectMergeReadiness } from './merge-readiness.mjs'
import { collectQuotaHeadroom, collectQuotaBurnRate, collectPoolCooldowns, parseBurnRateParams } from './quotaHeadroom.mjs'
import {
  applyQueueVerdict,
  collectDropboxHealth,
  collectLastTick,
  collectQueueActive,
  collectTimerInfo
} from './swarmLive.mjs'
import { canonicalizeAgentPools, canonicalizeAgentTicks, collectDashboardState, loadPoolContract } from './dashboardState.mjs'
import { importEnvFile, listEnvFiles, readEnvFile } from './envFiles.mjs'
import { collectJournalLog, collectTickLog, JOURNAL_UNITS } from './logs.mjs'
import { runPreflight } from '../../../scripts/swarm-preflight.mjs'

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, last-event-id'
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

const STATIC_CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
})

/**
 * Resolve a dashboard-panel static request inside distDir (#342 hosting).
 * Returns { filePath, contentType } or null when the path escapes distDir
 * or no file/fallback exists. Extensionless paths fall back to index.html
 * (SPA shell); paths with an extension 404 when missing.
 */
export function resolveStaticFile(distDir, rawPathname) {
  let decoded
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  const root = resolve(distDir)
  const rel = decoded.replace(/^\/+/, '')
  const candidate = rel ? resolve(root, rel) : join(root, 'index.html')
  if (candidate !== root && !candidate.startsWith(root + sep)) return null
  const serve = (filePath) => ({
    filePath,
    contentType: STATIC_CONTENT_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream'
  })
  try {
    if (existsSync(candidate) && statSync(candidate).isFile()) return serve(candidate)
  } catch {
    return null
  }
  if (!extname(rel)) {
    const index = join(root, 'index.html')
    if (existsSync(index)) return serve(index)
  }
  return null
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
 * Normalize a status poll snapshot to minimal, sorted, bounded fields.
 * Accepts board tasks ({id|taskId, status|state, priority}) and
 * cases ({case_id|caseId|id, status|state}).
 */
export function summarizeSnapshot(raw = {}) {
  const byString = (a, b) => String(a).localeCompare(String(b))
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : [])
    .map((t) => ({
      taskId: String(t?.taskId ?? t?.id ?? ''),
      state: String(t?.state ?? t?.status ?? 'unknown'),
      priority: t?.priority ?? null
    }))
    .filter((t) => t.taskId)
    .sort((a, b) => byString(a.taskId, b.taskId))
    .slice(0, 100)
  const cases = (Array.isArray(raw.cases) ? raw.cases : [])
    .map((c) => ({
      caseId: String(c?.caseId ?? c?.case_id ?? c?.id ?? ''),
      state: String(c?.state ?? c?.status ?? 'unknown')
    }))
    .filter((c) => c.caseId)
    .sort((a, b) => byString(a.caseId, b.caseId))
    .slice(0, 50)
  return { killSwitch: raw.killSwitch ?? null, tasks, cases }
}

export function snapshotDigest(snapshot) {
  return JSON.stringify(snapshot)
}

/** Diff two summarized snapshots into bounded change lists. */
export function diffSnapshots(prev, next, { maxTaskEvents = 20, maxCaseEvents = 20 } = {}) {
  const prevTasks = new Map((prev?.tasks || []).map((t) => [t.taskId, t]))
  const prevCases = new Map((prev?.cases || []).map((c) => [c.caseId, c]))
  const taskChanges = []
  for (const t of next.tasks) {
    const before = prevTasks.get(t.taskId)
    if (!before || before.state !== t.state || before.priority !== t.priority) {
      taskChanges.push({ taskId: t.taskId, state: t.state, priority: t.priority, previousState: before?.state ?? null })
    }
  }
  const caseChanges = []
  for (const c of next.cases) {
    const before = prevCases.get(c.caseId)
    if (!before || before.state !== c.state) {
      caseChanges.push({ caseId: c.caseId, state: c.state, previousState: before?.state ?? null })
    }
  }
  return {
    statusChanged: !prev || prev.killSwitch !== next.killSwitch
      || prev.tasks.length !== next.tasks.length || prev.cases.length !== next.cases.length,
    taskChanges,
    caseChanges,
    truncated: taskChanges.length > maxTaskEvents || caseChanges.length > maxCaseEvents
  }
}

/**
 * Create a lightweight, zero-dependency HTTP+JSON+SSE server for swarm-api
 * (OpenCode-style server + thin clients/SDKs).
 *
 * SSE (SWARM-NEXT-WISH-001 Phase A): bounded ring buffer with monotonic ids,
 * Last-Event-ID replay, heartbeat comments, client/frame caps, and a bounded
 * status poll that emits `task`/`case` changes plus `status` only when the
 * snapshot digest changes. No new mutation endpoints.
 */
export function createSwarmServer({
  env = process.env,
  basePath = '/api/swarm',
  sseCapacity = 200,
  sseMaxClients = 20,
  sseMaxFrameBytes = 16384,
  sseHeartbeatMs = 15000,
  ssePollMs = 15000,
  statusPoller = null,
  quotaNow = null,
  webDistDir = null,
  apiProxyTarget = 'http://127.0.0.1:3001',
  satelliteProxyTarget = 'http://127.0.0.1:3002',
  coCliProxyTarget = 'http://127.0.0.1:4097',
  preflightRunner = null
} = {}) {
  const eventStream = createEventStream({
    capacity: sseCapacity,
    maxClients: sseMaxClients,
    maxFrameBytes: sseMaxFrameBytes,
    heartbeatMs: sseHeartbeatMs
  })
  eventStream.startHeartbeat()
  const emitEvent = (event, data) => eventStream.emit(event, data)

  let pollTimer = null
  let pollInFlight = false
  let lastSnapshot = null
  let lastDigestValue = null

  async function collectSnapshot() {
    if (statusPoller) return statusPoller({ env })
    const { tasks, cases } = await gatherLiveWork({ env })
    return { killSwitch: resolveEnv(env).killSwitch, tasks, cases }
  }

  async function pollStatusNow() {
    if (pollInFlight) return { ok: false, reason: 'in_flight' }
    pollInFlight = true
    try {
      const snapshot = summarizeSnapshot(await collectSnapshot())
      const digest = snapshotDigest(snapshot)
      if (digest === lastDigestValue) return { ok: true, changed: false }
      const changes = diffSnapshots(lastSnapshot, snapshot)
      const generatedAt = new Date().toISOString()
      for (const change of changes.taskChanges.slice(0, 20)) emitEvent('task', { ...change, generatedAt })
      for (const change of changes.caseChanges.slice(0, 20)) emitEvent('case', { ...change, generatedAt })
      emitEvent('status', {
        killSwitch: snapshot.killSwitch,
        counts: { tasks: snapshot.tasks.length, cases: snapshot.cases.length },
        taskChanges: changes.taskChanges.length,
        caseChanges: changes.caseChanges.length,
        truncated: changes.truncated,
        generatedAt
      })
      lastSnapshot = snapshot
      lastDigestValue = digest
      return { ok: true, changed: true }
    } catch (e) {
      return { ok: false, reason: 'poll_error', error: e?.message || String(e) }
    } finally {
      pollInFlight = false
    }
  }

  if (ssePollMs > 0) {
    pollTimer = setInterval(() => { void pollStatusNow() }, Math.floor(ssePollMs))
    pollTimer.unref?.()
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const isApiPath = url.pathname === basePath || url.pathname.startsWith(basePath + '/')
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

      if (method === 'GET' && pathname === '/dashboard/state') {
        const snapshot = await collectDashboardState({ env })
        return sendJson(res, 200, ok('dashboardState', snapshot))
      }

      if (method === 'POST' && pathname === '/preflight') {
        const body = await readJsonBody(req)
        const query = typeof body.query === 'string' ? body.query.trim() : ''
        if (!query || query.length > 500) {
          return sendJson(res, 400, err('preflight', 'invalid_query', 'query must be a non-empty string up to 500 chars'))
        }
        try {
          const runner = preflightRunner || runPreflight
          const report = runner(query, { rootDir: resolved.SWARM_WORKSPACE_ROOT })
          return sendJson(res, 200, ok('preflight', report))
        } catch (e) {
          return sendJson(res, 502, err('preflight', 'upstream_unavailable', `preflight failed: ${e.message || String(e)}`))
        }
      }

      if (method === 'GET' && pathname === '/env-files') {
        return sendJson(res, 200, ok('envFiles', listEnvFiles({ env })))
      }

      const envImportMatch = pathname.match(/^\/env-files\/(.+)\/import$/)
      if (method === 'POST' && envImportMatch) {
        let scope = envImportMatch[1]
        try { scope = decodeURIComponent(scope) } catch { /* keep raw */ }
        const body = await readJsonBody(req)
        try {
          const result = importEnvFile({ env, scope, content: body.content })
          return sendJson(res, 200, ok('envImport', result))
        } catch (e) {
          const status = e.code === 'unknown_scope' ? 404 : 400
          return sendJson(res, status, err('envFiles', e.code || 'invalid_import', e.message || String(e), { recoverable: true }))
        }
      }

      if (method === 'GET' && pathname === '/logs/tick') {
        const data = collectTickLog({ env, lines: url.searchParams.get('lines') })
        return sendJson(res, 200, ok('tickLog', data))
      }

      if (method === 'GET' && pathname === '/logs/journal') {
        const unit = url.searchParams.get('unit') || ''
        try {
          const data = collectJournalLog({ unit, lines: url.searchParams.get('lines') })
          return sendJson(res, 200, ok('journalLog', data))
        } catch (e) {
          if (e.code === 'unknown_unit') {
            return sendJson(res, 400, err('logs', 'unknown_unit', `${e.message}; allowlist: ${JOURNAL_UNITS.join(', ')}`))
          }
          return sendJson(res, 502, err('logs', 'upstream_unavailable', `journalctl failed: ${e.message || String(e)}`))
        }
      }

      const envFileMatch = pathname.match(/^\/env-files\/(.+)$/)
      if (method === 'GET' && envFileMatch) {
        let scope = envFileMatch[1]
        try { scope = decodeURIComponent(scope) } catch { /* keep raw */ }
        const result = readEnvFile({ env, scope })
        if (!result) return sendJson(res, 404, err('envFiles', 'unknown_scope', `unknown env scope: ${scope}`))
        return sendJson(res, 200, ok('envFile', result))
      }

      if (method === 'GET' && pathname === '/schedule') {
        const { tasks, cases } = await gatherLiveWork({ env })
        const plan = projectSchedule({ tasks, cases })
        return sendJson(res, 200, ok('schedule', plan))
      }

      // #342 dashboard telemetry: ported from apps/api swarmLive routes so the
      // live :4100 server backs the web panel (last-tick, timer, dropbox, queue).
      if (method === 'GET' && pathname === '/status/last-tick') {
        return sendJson(res, 200, ok('lastTick', collectLastTick({ env })))
      }

      if (method === 'GET' && pathname === '/schedule/timer') {
        return sendJson(res, 200, ok('timer', collectTimerInfo({ env })))
      }

      if (method === 'GET' && pathname === '/health/dropbox') {
        return sendJson(res, 200, ok('dropboxHealth', collectDropboxHealth({ env })))
      }

      if (method === 'GET' && pathname === '/queue/active') {
        return sendJson(res, 200, ok('queueActive', collectQueueActive({ env })))
      }

      const verdictMatch = pathname.match(/^\/queue\/([^/]+)\/verdict$/)
      if (method === 'POST' && verdictMatch) {
        let taskId = verdictMatch[1]
        try { taskId = decodeURIComponent(taskId) } catch { /* keep raw segment */ }
        const body = await readJsonBody(req)
        try {
          const result = applyQueueVerdict({
            env,
            taskId,
            verdict: body.verdict,
            reason: body.reason ?? '',
            expectedRevision: body.expectedRevision,
            apply: body.apply !== false
          })
          return sendJson(res, 200, ok('verdict', {
            task: result.task,
            verdict: result.verdict,
            applied: result.applied
          }))
        } catch (e) {
          return sendJson(res, 400, err('verdict', 'verdict_failed', e?.message || String(e), { recoverable: true }))
        }
      }

      if (method === 'GET' && pathname === '/quota/headroom') {
        const data = collectQuotaHeadroom({ env, now: quotaNow ? quotaNow() : undefined })
        return sendJson(res, 200, ok('quotaHeadroom', data))
      }

      if (method === 'GET' && pathname === '/quota/burn-rate') {
        const parsed = parseBurnRateParams(Object.fromEntries(url.searchParams))
        if (!parsed.ok) {
          return sendJson(res, 400, err('quotaBurnRate', parsed.error, 'Invalid burn-rate query parameters (bucket must be daily|hourly, nights an integer)', { recoverable: true }))
        }
        const data = collectQuotaBurnRate({ env, now: quotaNow ? quotaNow() : undefined, nights: parsed.nights, bucket: parsed.bucket })
        if (parsed.clamped) data.clamped = true
        return sendJson(res, 200, ok('quotaBurnRate', data))
      }

      if (method === 'GET' && pathname === '/quota/cooldowns') {
        const data = collectPoolCooldowns({ env, now: quotaNow ? quotaNow() : undefined })
        return sendJson(res, 200, ok('quotaCooldowns', data))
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
        const result = runWorkflow(loaded.def, { execute, stateDir: resolved.SWARM_STATE_DIR, env })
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
        const parsed = parseLastEventId(req.headers['last-event-id'])
        if (!parsed.ok) {
          return sendJson(res, 400, err('events', 'invalid_last_event_id', 'Last-Event-ID must be a non-negative integer', { recoverable: true }))
        }
        if (!eventStream.canAccept()) {
          return sendJson(res, 503, err('events', 'max_clients', 'SSE client limit reached', { recoverable: true }))
        }
        res.writeHead(200, {
          ...CORS_HEADERS,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-swarm-sse-version': '1'
        })
        res.flushHeaders?.()
        const sub = eventStream.subscribe(res, parsed.value)
        if (!sub.ok) {
          try { res.end() } catch { /* client already gone */ }
          return
        }
        const stats = eventStream.stats()
        res.write(`event: connected\ndata: ${JSON.stringify({ killSwitch: resolved.killSwitch, streamVersion: 1, bufferSize: stats.buffered, lastEventId: stats.lastId })}\n\n`)
        req.on('close', () => eventStream.unsubscribe(res))
        return
      }

      // Workbench backend proxy (#453): apps/web main.js uses relative
      // /api/* and /satellite/* fetches that relied on the vite dev proxy.
      // Mirror vite.config.js semantics on the live :4100 host so the
      // statically served panel page can load tasks/models/files/etc.
      // /api/swarm/* stays local (isApiPath) and is never proxied.
      if (!isApiPath) {
        let proxyTarget = null
        let upstreamPath = null
        if (apiProxyTarget && url.pathname.startsWith('/api/')) {
          proxyTarget = apiProxyTarget
          upstreamPath = url.pathname + url.search
        } else if (satelliteProxyTarget && (url.pathname === '/satellite' || url.pathname.startsWith('/satellite/'))) {
          proxyTarget = satelliteProxyTarget
          upstreamPath = (url.pathname.slice('/satellite'.length) || '/') + url.search
        } else if (coCliProxyTarget && url.pathname.startsWith('/co-cli/')) {
          // Agents page (#455): read-only proxy to co-cli backend (:4097).
          if (method !== 'GET' && method !== 'HEAD') {
            return sendJson(res, 405, { error: 'method_not_allowed: co-cli proxy is read-only' })
          }
          proxyTarget = coCliProxyTarget
          upstreamPath = (url.pathname.slice('/co-cli'.length) || '/') + url.search
        }
        if (proxyTarget) {
          const target = new URL(proxyTarget)
          // Agents status (#462): canonicalize co-cli pool duplicates
          // (aider ≡ vercel-aider per env-name-aliases contract) at the
          // gateway so the Agents page shows one card per canonical pool.
          const transformAgents = proxyTarget === coCliProxyTarget && upstreamPath.startsWith('/api/agents/status')
          const upstream = httpRequest({
            hostname: target.hostname,
            port: target.port,
            path: upstreamPath,
            method,
            headers: { ...req.headers, host: target.host }
          }, (upRes) => {
            if (transformAgents) {
              const chunks = []
              upRes.on('data', (c) => chunks.push(c))
              upRes.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8')
                try {
                  const data = JSON.parse(raw)
                  if (Array.isArray(data?.pools?.pools)) {
                    const { aliasMap, canonicalPools } = loadPoolContract(env, resolved)
                    data.pools.pools = canonicalizeAgentPools(data.pools.pools, aliasMap, canonicalPools)
                    if (Array.isArray(data.recent_ticks)) {
                      data.recent_ticks = canonicalizeAgentTicks(data.recent_ticks, aliasMap)
                    }
                  }
                  sendJson(res, upRes.statusCode || 200, data)
                } catch {
                  res.writeHead(upRes.statusCode || 502, { ...CORS_HEADERS, 'content-type': upRes.headers['content-type'] || 'application/json; charset=utf-8' })
                  res.end(raw)
                }
              })
              return
            }
            const headers = { ...CORS_HEADERS, 'content-type': upRes.headers['content-type'] || 'application/json; charset=utf-8' }
            if (upRes.headers['cache-control']) headers['cache-control'] = upRes.headers['cache-control']
            res.writeHead(upRes.statusCode || 502, headers)
            upRes.pipe(res)
          })
          upstream.on('error', (e) => {
            if (!res.headersSent) {
              sendJson(res, 502, { error: `proxy_upstream_unavailable: ${proxyTarget} (${e.code || e.message})` })
            } else {
              res.destroy()
            }
          })
          upstream.setTimeout(30000, () => upstream.destroy(new Error('proxy_timeout')))
          req.pipe(upstream)
          return
        }
      }

      // #342 hosting: serve the built apps/web panel outside /api/swarm.
      if ((method === 'GET' || method === 'HEAD') && !isApiPath) {
        const distDir = webDistDir ?? join(resolved.MPW_DIR, 'apps', 'web', 'dist')
        if (!existsSync(distDir)) {
          return sendJson(res, 404, err('api', 'web_dist_missing', `Web panel dist not found at ${distDir}; build it with: npm run build --workspace apps/web`, { recoverable: true }))
        }
        const file = resolveStaticFile(distDir, url.pathname)
        if (!file) {
          return sendJson(res, 404, err('api', 'not_found', `No route for ${method} ${url.pathname}`))
        }
        const body = readFileSync(file.filePath)
        const isHashedAsset = url.pathname.startsWith('/assets/')
        res.writeHead(200, {
          ...CORS_HEADERS,
          'content-type': file.contentType,
          'content-length': body.length,
          'cache-control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
        })
        res.end(method === 'HEAD' ? undefined : body)
        return
      }

      return sendJson(res, 404, err('api', 'not_found', `No route for ${method} ${pathname}`))
    } catch (e) {
      return sendJson(res, 500, err('api', 'internal_error', e?.message || String(e)))
    }
  })

  server.on('close', () => {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    eventStream.stop()
  })

  return { server, emitEvent, eventStream, pollStatusNow }
}

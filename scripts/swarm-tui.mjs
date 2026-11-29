#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createSwarmServer } from '../packages/swarm-sdk/src/server.mjs'

const DEFAULT_API_URL = 'http://127.0.0.1:4100/api/swarm'

export function normalizeBaseUrl(rawUrl) {
  let u = (rawUrl || process.env.SWARM_API_URL || DEFAULT_API_URL).trim().replace(/\/+$/, '')
  if (!u.endsWith('/api/swarm') && u.split('/').length === 3) {
    u = `${u}/api/swarm`
  }
  return u
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}: ${data?.error?.message || res.statusText}`)
  return data
}

export async function fetchSnapshot(baseUrl) {
  const root = normalizeBaseUrl(baseUrl)
  const [status, env, schedule, workflows] = await Promise.all([
    getJson(`${root}/status`),
    getJson(`${root}/env`),
    getJson(`${root}/schedule`),
    getJson(`${root}/workflows`)
  ])
  return {
    baseUrl: root,
    fetchedAt: new Date().toISOString(),
    status: status.data || {},
    env: env.data || {},
    schedule: schedule.data || {},
    workflows: Array.isArray(workflows.data) ? workflows.data : []
  }
}

export function renderDashboard(snap, { lastEvent = null, message = null } = {}) {
  const ks = snap.status.killSwitch || 'unknown'
  const ksBadge = ks === 'ARMED' ? '[ARMED]' : '[clear]'
  const wfList = snap.workflows.map((w) => w.id || w).join(', ') || '(none)'
  const projected = Array.isArray(snap.schedule.projected) ? snap.schedule.projected : []
  const counts = snap.schedule.counts || snap.status.counts || { tasks: 0, cases: 0 }
  const topLines = projected.slice(0, 5).map(
    (p) => `  ${p.rank}. [${p.kind}] ${p.id} (${p.status}, score ${p.score}) — ${String(p.title || '').slice(0, 60)}`
  )
  const lines = [
    `=== SWARM TUI ===  ${snap.baseUrl}  (${snap.fetchedAt.slice(11, 19)}Z)`,
    `Kill-Switch : ${ksBadge}   |  State Dir: ${snap.status.stateDir || snap.env.SWARM_STATE_DIR || '-'}`,
    `Window / Hor: ${snap.env.SWARM_WINDOW_SEC ?? '-'}s / ${snap.env.SWARM_HORIZON_MS ?? '-'}ms`,
    `Workflows   : ${snap.workflows.length} (${wfList})`,
    `SP-009 Queue: ${counts.tasks ?? 0} task(s), ${counts.cases ?? 0} case(s) (${projected.length} ranked)`,
    ...topLines,
    lastEvent ? `Last Event  : ${lastEvent}` : null,
    message ? `Notice      : ${message}` : null,
    '------------------------------------------------------------------------',
    'Keys: [r] refresh  [s] toggle stop/resume  [w] dry-run governed-cycle  [q] quit'
  ].filter(Boolean)
  return lines.join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name, fb = null) => {
    const i = argv.indexOf(name)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fb
  }
  const explicitUrl = flag('--url')
  let baseUrl = normalizeBaseUrl(explicitUrl)
  const once = argv.includes('--once')
  const intervalMs = Math.max(500, Number(flag('--interval', '3000')) || 3000)

  // OpenCode-style standalone mode: if no --url was passed and default server isn't reachable,
  // auto-start an embedded ephemeral swarm-api server and shut it down cleanly on exit.
  let embeddedServer = null
  if (!explicitUrl) {
    try {
      await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(800) })
    } catch {
      const created = createSwarmServer()
      embeddedServer = created.server
      await new Promise((r) => embeddedServer.listen(0, '127.0.0.1', r))
      const { port } = embeddedServer.address()
      baseUrl = `http://127.0.0.1:${port}/api/swarm`
    }
  }

  let lastEvent = null
  let notice = embeddedServer ? 'Standalone mode (embedded swarm-api)' : null
  let latestSnap = null

  const draw = async () => {
    try {
      latestSnap = await fetchSnapshot(baseUrl)
      if (!once && process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H')
      process.stdout.write(renderDashboard(latestSnap, { lastEvent, message: notice }) + '\n')
    } catch (e) {
      process.stderr.write(
        `swarm-tui: cannot reach swarm-api at ${baseUrl} (${e.message}). Start it with 'swarm serve' or run 'swarm tui' standalone.\n`
      )
      if (once) {
        if (embeddedServer) embeddedServer.close()
        process.exit(1)
      }
    }
  }

  await draw()
  if (once) {
    if (embeddedServer) embeddedServer.close()
    return
  }

  const timer = setInterval(draw, intervalMs)

  // Attach to SSE /events in background for live updates
  const abortCtrl = new AbortController()
  ;(async () => {
    try {
      const res = await fetch(`${baseUrl}/events`, {
        headers: { accept: 'text/event-stream' },
        signal: abortCtrl.signal
      })
      if (!res.ok || !res.body) return
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const frames = buf.split('\n\n')
        buf = frames.pop() || ''
        for (const f of frames) {
          const ev = (f.match(/^event:\s*(.+)$/m) || [])[1] || 'message'
          const data = (f.match(/^data:\s*(.+)$/m) || [])[1] || ''
          lastEvent = `${ev} ${data}`.trim()
          await draw()
        }
      }
    } catch {
      // Ignore abort/disconnect on shutdown
    }
  })()

  const cleanup = () => {
    clearInterval(timer)
    abortCtrl.abort()
    if (embeddedServer) embeddedServer.close()
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.exit(0)
  }

  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', async (key) => {
      if (key === 'q' || key === '\u0003') return cleanup()
      if (key === 'r') {
        notice = 'Refreshed'
        return draw()
      }
      if (key === 's') {
        const armed = latestSnap?.status?.killSwitch === 'ARMED'
        const ep = armed ? '/resume' : '/stop'
        try {
          await fetch(`${baseUrl}${ep}`, { method: 'POST' })
          notice = armed ? 'Kill-switch cleared' : 'Kill-switch ARMED'
        } catch (e) {
          notice = `Error: ${e.message}`
        }
        return draw()
      }
      if (key === 'w') {
        try {
          const r = await fetch(`${baseUrl}/workflows/governed-cycle/run`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ execute: false })
          })
          notice = `governed-cycle dry-run: HTTP ${r.status}`
        } catch (e) {
          notice = `Error: ${e.message}`
        }
        return draw()
      }
    })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

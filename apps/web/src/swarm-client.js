/**
 * Thin browser client for swarm-api (HTTP+JSON+SSE).
 * Zero direct DB or shell access — all state flows through swarm-api.
 */

const DIRECT_SWARM_API_URL = 'http://127.0.0.1:4100/api/swarm'

// Same-origin in Vite dev via the /swarm proxy (vite.config.js); static builds
// have no proxy and keep the direct origin. VITE_SWARM_API_URL overrides both.
export function defaultSwarmApiUrl(env = import.meta.env) {
  if (env?.VITE_SWARM_API_URL) return String(env.VITE_SWARM_API_URL)
  return env?.DEV ? '/swarm' : DIRECT_SWARM_API_URL
}

export const DEFAULT_SWARM_API_URL = defaultSwarmApiUrl()

export function normalizeSwarmApiUrl(rawUrl) {
  let u = String(rawUrl || DEFAULT_SWARM_API_URL).trim().replace(/\/+$/, '')
  if (!u.endsWith('/api/swarm') && u.split('/').length === 3) {
    u = `${u}/api/swarm`
  }
  return u
}

export function createSwarmGuiClient({
  // New API methods for web dashboard enhancements
  // getLastTickStatus: fetches the content of last-tick-status.txt
  // getTimerInfo: fetches next run time of the systemd timer controlling the swarm
  // getDropboxHealth: fetches health status of dropbox.service
  // getQueueInfo: fetches active queue badges and plan SHA for j1, j2, j3
  // setVerdict: sends a verdict action to the server

  baseUrl = DEFAULT_SWARM_API_URL,
  fetchImpl = globalThis.fetch,
  EventSourceImpl = globalThis.EventSource
} = {}) {
  const root = normalizeSwarmApiUrl(baseUrl)

  async function request(method, path, body) {
    const init = {
      method,
      headers: { accept: 'application/json' }
    }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetchImpl(`${root}${path}`, init)
    const payload = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = payload?.error?.message || `HTTP ${res.status}`
      throw new Error(`swarm-api ${method} ${path} failed: ${msg}`)
    }
    return payload
  }

  return {
    baseUrl: root,
    getOpenApi: () => request('GET', '/openapi.json'),
    getEnv: () => request('GET', '/env'),
    getStatus: () => request('GET', '/status'),
    getSchedule: () => request('GET', '/schedule'),
    getWorkflows: () => request('GET', '/workflows'),
    runWorkflow: (id, { execute = false } = {}) =>
      request('POST', `/workflows/${encodeURIComponent(id)}/run`, { execute: Boolean(execute) }),
    stop: () => request('POST', '/stop'),
    resume: () => request('POST', '/resume'),
    getLastTickStatus: () => request('GET', '/status/last-tick'),
    getTimerInfo: () => request('GET', '/schedule/timer'),
    getDropboxHealth: () => request('GET', '/health/dropbox'),
    getQueueInfo: () => request('GET', '/queue/active'),
    setVerdict: (taskId, verdict, reason = '') =>
      request('POST', `/queue/${encodeURIComponent(taskId)}/verdict`, { verdict, reason }),
    subscribeEvents(onEvent) {
      if (!EventSourceImpl) return () => {}
      const es = new EventSourceImpl(`${root}/events`)
      const forward = (type) => (ev) => {
        let data = ev?.data
        try { data = JSON.parse(data) } catch { /* keep raw event data */ }
        onEvent({ type, data })
      }
      es.addEventListener('connected', forward('connected'))
      es.addEventListener('killSwitch', forward('killSwitch'))
      es.addEventListener('workflow.run', forward('workflow.run'))
      return () => es.close()
    }
  }
}

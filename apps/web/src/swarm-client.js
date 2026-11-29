/**
 * Thin browser client for swarm-api (HTTP+JSON+SSE).
 * Zero direct DB or shell access — all state flows through swarm-api.
 */

export const DEFAULT_SWARM_API_URL = 'http://127.0.0.1:4100/api/swarm'

export function normalizeSwarmApiUrl(rawUrl) {
  let u = String(rawUrl || DEFAULT_SWARM_API_URL).trim().replace(/\/+$/, '')
  if (!u.endsWith('/api/swarm') && u.split('/').length === 3) {
    u = `${u}/api/swarm`
  }
  return u
}

export function createSwarmGuiClient({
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
    subscribeEvents(onEvent) {
      if (!EventSourceImpl) return () => {}
      const es = new EventSourceImpl(`${root}/events`)
      const forward = (type) => (ev) => {
        let data = ev?.data
        try { data = JSON.parse(data) } catch {}
        onEvent({ type, data })
      }
      es.addEventListener('connected', forward('connected'))
      es.addEventListener('killSwitch', forward('killSwitch'))
      es.addEventListener('workflow.run', forward('workflow.run'))
      return () => es.close()
    }
  }
}

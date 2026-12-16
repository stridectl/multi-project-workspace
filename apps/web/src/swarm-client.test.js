import { describe, it, expect, vi } from 'vitest'
import { createSwarmGuiClient, defaultSwarmApiUrl, normalizeSwarmApiUrl } from './swarm-client.js'
import viteConfig from '../vite.config.js'
import { mountSwarmPanel } from './swarm-panel.js'

describe('swarm-gui client & panel', () => {
  it('normalizes origin-only and full API URLs', () => {
    expect(normalizeSwarmApiUrl('http://127.0.0.1:4100')).toBe('http://127.0.0.1:4100/api/swarm')
    expect(normalizeSwarmApiUrl('http://127.0.0.1:4100/api/swarm/')).toBe('http://127.0.0.1:4100/api/swarm')
  })

  it('uses one origin policy: /swarm proxy in dev, direct origin for static builds', () => {
    expect(defaultSwarmApiUrl({ DEV: true })).toBe('/swarm')
    expect(defaultSwarmApiUrl({})).toBe('http://127.0.0.1:4100/api/swarm')
    expect(defaultSwarmApiUrl({ DEV: true, VITE_SWARM_API_URL: 'http://example/api/swarm' }))
      .toBe('http://example/api/swarm')
  })

  it('vite proxies /swarm to swarm-api', () => {
    const proxy = viteConfig.server.proxy['/swarm']
    expect(proxy.target).toContain('4100')
    expect(proxy.rewrite('/swarm/status')).toBe('/api/swarm/status')
  })

  it('mounts panel and renders status, workflows, and kill-switch from swarm-api', async () => {
    const fetchMock = vi.fn(async (url) => {
      const json = async () => {
        if (url.endsWith('/status')) return { ok: true, schema: 'swarm.status/v1', data: { killSwitch: 'clear' } }
        if (url.endsWith('/env')) return { ok: true, schema: 'swarm.env/v1', data: { SWARM_WINDOW_SEC: 300 } }
        if (url.endsWith('/schedule')) return { ok: true, schema: 'swarm.schedule/v1', data: { items: [] } }
        if (url.endsWith('/workflows')) return { ok: true, schema: 'swarm.workflows/v1', data: [{ id: 'governed-cycle' }] }
        return { ok: true, data: {} }
      }
      return { ok: true, status: 200, json }
    })

    const client = createSwarmGuiClient({
      baseUrl: 'http://127.0.0.1:4100',
      fetchImpl: fetchMock,
      EventSourceImpl: null
    })

    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })
    expect(container.textContent).toContain('Swarm Control')
    expect(container.textContent).toContain('clear')
    expect(container.textContent).toContain('governed-cycle')
    handle.destroy()
  })

  it('renders last-tick, timer, dropbox health, j1/j2/j3 badges with SHA-256, and gated verdict controls', async () => {
    const fetchMock = vi.fn(async (url) => {
      const json = async () => {
        if (url.endsWith('/status')) return { ok: true, data: { killSwitch: 'clear' } }
        if (url.endsWith('/env')) return { ok: true, data: {} }
        if (url.endsWith('/schedule')) return { ok: true, data: { items: [] } }
        if (url.endsWith('/workflows')) return { ok: true, data: [] }
        if (url.endsWith('/status/last-tick')) return { ok: true, data: { text: '[20:00 IST] done' } }
        if (url.endsWith('/schedule/timer')) return { ok: true, data: { nextRun: '20:15 IST' } }
        if (url.endsWith('/health/dropbox')) return { ok: false, error: { message: 'daemon_offline' } }
        if (url.endsWith('/queue/active')) {
          return {
            ok: true,
            data: {
              tasks: [{
                taskId: 'SWARM-WEB-DASHBOARD-001',
                state: 'review_plan',
                planSha256: 'cb9ec000f77141ac',
                jobs: [{ id: 'j1', status: 'done' }, { id: 'j2', status: 'pending' }, { id: 'j3', status: 'pending' }]
              }]
            }
          }
        }
        return { ok: true, data: {} }
      }
      if (url.endsWith('/health/dropbox')) return { ok: false, status: 503, json }
      return { ok: true, status: 200, json }
    })

    const client = createSwarmGuiClient({ baseUrl: 'http://127.0.0.1:4100', fetchImpl: fetchMock, EventSourceImpl: null })
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(container.textContent).toContain('[20:00 IST] done')
    expect(container.textContent).toContain('20:15 IST')
    expect(container.textContent).toContain('daemon_offline')
    expect(container.textContent).toContain('j1:done')
    expect(container.textContent).toContain('sha256:cb9ec000f77141ac')
    expect(container.querySelectorAll('.swarm-btn-verdict').length).toBe(2)
    handle.destroy()
  })

  it('client request throws on non-ok HTTP with error message', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: { message: 'internal_server_error' } })
    }))

    const client = createSwarmGuiClient({ baseUrl: 'http://127.0.0.1:4100', fetchImpl: fetchMock, EventSourceImpl: null })
    await expect(client.getStatus()).rejects.toThrow('swarm-api GET /status failed: internal_server_error')
  })

  it('client request throws on non-ok HTTP without error payload', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({})
    }))

    const client = createSwarmGuiClient({ baseUrl: 'http://127.0.0.1:4100', fetchImpl: fetchMock, EventSourceImpl: null })
    await expect(client.getStatus()).rejects.toThrow('swarm-api GET /status failed: HTTP 503')
  })

  it('subscribeEvents returns noop unsubscribe when EventSourceImpl is null', () => {
    const client = createSwarmGuiClient({ baseUrl: 'http://127.0.0.1:4100', EventSourceImpl: null })
    const unsubscribe = client.subscribeEvents(() => {})
    expect(typeof unsubscribe).toBe('function')
    unsubscribe() // should not throw
  })
})

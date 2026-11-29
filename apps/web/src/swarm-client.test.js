import { describe, it, expect, vi } from 'vitest'
import { createSwarmGuiClient, normalizeSwarmApiUrl } from './swarm-client.js'
import { mountSwarmPanel } from './swarm-panel.js'

describe('swarm-gui client & panel', () => {
  it('normalizes origin-only and full API URLs', () => {
    expect(normalizeSwarmApiUrl('http://127.0.0.1:4100')).toBe('http://127.0.0.1:4100/api/swarm')
    expect(normalizeSwarmApiUrl('http://127.0.0.1:4100/api/swarm/')).toBe('http://127.0.0.1:4100/api/swarm')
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
})

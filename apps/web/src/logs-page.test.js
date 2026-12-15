import { describe, it, expect, vi } from 'vitest'
import { mountLogsPage } from './logs-page.js'

function makeFetch() {
  return vi.fn(async (path) => {
    if (path.startsWith('/api/swarm/logs/tick')) {
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, data: { source: 'tick', lines: ['alpha line', 'beta API_KEY=[REDACTED]', 'gamma line'] } })
      }
    }
    if (path.startsWith('/api/swarm/logs/journal')) {
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, data: { source: 'journal', unit: 'swarm-api', lines: ['journal alpha'] } })
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) }
  })
}

describe('logs page', () => {
  it('loads tick log, filters lines live, and switches journal source', async () => {
    const container = document.createElement('div')
    const fetchImpl = makeFetch()
    await mountLogsPage(container, { fetchImpl })
    const pre = container.querySelector('#logs-output')
    expect(pre.textContent).toContain('alpha line')
    expect(pre.textContent).toContain('API_KEY=[REDACTED]')

    const search = container.querySelector('#logs-search')
    search.value = 'beta'
    search.dispatchEvent(new Event('input'))
    expect(pre.textContent).toContain('beta')
    expect(pre.textContent).not.toContain('alpha line')

    search.value = ''
    search.dispatchEvent(new Event('input'))
    const source = container.querySelector('#logs-source')
    source.value = 'journal:swarm-api'
    source.dispatchEvent(new Event('change'))
    await vi.waitFor(() => {
      expect(pre.textContent).toContain('journal alpha')
    })
  })

  it('shows an actionable error when the log source fails', async () => {
    const container = document.createElement('div')
    const fetchImpl = vi.fn(async () => { throw new Error('proxy_upstream_unavailable') })
    await mountLogsPage(container, { fetchImpl })
    expect(container.textContent).toContain('Could not load logs:')
    expect(container.querySelector('#logs-output').textContent).toContain('unavailable')
  })
})

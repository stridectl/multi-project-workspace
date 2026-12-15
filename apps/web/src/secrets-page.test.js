import { describe, it, expect, vi } from 'vitest'
import { mountSecretsPage } from './secrets-page.js'

function makeFetch({ importResult } = {}) {
  let posted = null
  const fetchImpl = vi.fn(async (path, options = {}) => {
    const ok = (body) => ({ ok: true, status: 200, json: async () => ({ ok: true, data: body }) })
    if (path === '/api/swarm/env-files') {
      return ok([
        { scope: 'workspace', file: '.env', exists: true, keyCount: 2 },
        { scope: 'apps/api', file: '.env', exists: false, keyCount: 0 }
      ])
    }
    if (path === '/api/swarm/env-files/workspace') {
      return ok({
        scope: 'workspace', file: '.env', exists: true,
        keys: [
          { key: 'SECRET_A', masked: '••••••••', length: 17, fingerprint: 'abc123def456' },
          { key: 'PLAIN', masked: '••••••••', length: 5, fingerprint: 'def456abc123' }
        ]
      })
    }
    if (path === '/api/swarm/env-files/apps%2Fapi' && !options.method) {
      return ok({ scope: 'apps/api', file: '.env', exists: false, keys: [] })
    }
    if (path.endsWith('/import') && options.method === 'POST') {
      posted = JSON.parse(options.body)
      return ok(importResult || { scope: 'workspace', written: ['SECRET_A'], replaced: ['SECRET_A'], added: [], backup: 'workspace-ts.env.bak' })
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: 'not found' } }) }
  })
  return { fetchImpl, getPosted: () => posted }
}

describe('secrets page', () => {
  it('renders masked inventory and export preview without values', async () => {
    const { fetchImpl } = makeFetch()
    const container = document.createElement('div')
    await mountSecretsPage(container, { fetchImpl })
    const text = container.textContent
    expect(text).toContain('SECRET_A')
    expect(text).toContain('••••••••')
    expect(text).toContain('abc123def456')
    expect(text).not.toContain('supersecretvalue')
    expect(container.querySelector('#env-export-output').value).toContain('SECRET_A=••••••••')
  })

  it('imports via POST, clears the textarea, and refreshes inventory', async () => {
    const { fetchImpl, getPosted } = makeFetch()
    const container = document.createElement('div')
    await mountSecretsPage(container, { fetchImpl })
    const area = container.querySelector('#env-import-textarea')
    area.value = 'SECRET_A=newvalue\n'
    container.querySelector('#env-import-submit-btn').click()
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Imported 1 keys')
    })
    expect(getPosted().content).toContain('SECRET_A=newvalue')
    expect(area.value).toBe('')
    expect(container.textContent).not.toContain('newvalue')
  })

  it('shows an actionable error when scopes cannot load', async () => {
    const container = document.createElement('div')
    const fetchImpl = vi.fn(async () => { throw new Error('proxy_upstream_unavailable') })
    await mountSecretsPage(container, { fetchImpl })
    expect(container.textContent).toContain('Could not load env scopes:')
    expect(container.querySelector('button')?.textContent).toBe('Retry')
  })
})

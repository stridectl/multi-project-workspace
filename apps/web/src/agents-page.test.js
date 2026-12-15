import { describe, it, expect, vi } from 'vitest'
import { mountAgentsPage } from './agents-page.js'

const fixture = {
  pools: {
    kill_switch_active: false,
    hours_until_midnight: 5.2,
    ledger_ticks: 1516,
    pools: [
      {
        pool: 'gemini-api', tier: 'T1-daily', available: true, dispatchable: true,
        reliability: 0.98, remaining_ratio: 0.63, burn_deficit: 0.12,
        effective_perf_per_quota: 42.5, reset_in_hours: 3.1, used_5h: 17,
        availability_reason: 'runner_ready'
      },
      {
        pool: 'old-pool', tier: 'T2', available: false, dispatchable: false,
        reliability: 0.4, remaining_ratio: 0.1, burn_deficit: 1.2,
        effective_perf_per_quota: 3, reset_in_hours: 9, used_5h: 99, legacy: true
      }
    ]
  },
  recent_ticks: [{ pool: 'gemini-api', model: 'm1', job: 'implement', tier: 'T1-daily', timestamp: '2026-12-15T00:00:00Z' }],
  rings: [{ ring_id: 'default', active: true, agents: ['a@x'] }]
}

function okFetch(body) {
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => body }))
}

describe('agents page', () => {
  it('renders scored pools with dispatchable state first and LEGACY badge when flagged', async () => {
    const container = document.createElement('div')
    await mountAgentsPage(container, { fetchImpl: okFetch(fixture) })
    const text = container.textContent
    expect(text).toContain('Kill switch: clear')
    expect(text).toContain('1516 ledger ticks')
    expect(text).toContain('gemini-api')
    expect(text).toContain('dispatchable')
    expect(text).toContain('63%')
    expect(text).toContain('LEGACY')
    expect(text).toContain('Recent ticks (1)')
    expect(text).toContain('Rings')
    const rows = container.querySelectorAll('tbody tr')
    expect(rows[0].textContent).toContain('gemini-api')
  })

  it('renders an actionable error state when co-cli is unreachable', async () => {
    const container = document.createElement('div')
    const fetchImpl = vi.fn(async () => { throw new Error('proxy_upstream_unavailable: http://127.0.0.1:4097') })
    await mountAgentsPage(container, { fetchImpl })
    expect(container.textContent).toContain('Could not load agents:')
    expect(container.querySelector('button')?.textContent).toBe('Retry')
  })

  it('renders empty state when co-cli reports no pools', async () => {
    const container = document.createElement('div')
    await mountAgentsPage(container, { fetchImpl: okFetch({ pools: { pools: [] } }) })
    expect(container.textContent).toContain('No pools reported')
  })
})

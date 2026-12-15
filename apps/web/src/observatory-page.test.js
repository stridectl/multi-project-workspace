import { describe, it, expect, vi } from 'vitest'
import { mountObservatoryPage } from './observatory-page.js'

const fixture = {
  killSwitch: false,
  run: { ok: true, ticks: 42 },
  lastTick: '[17:00 IST] idle | task=none',
  pools: [
    { pool: 'gemini-agy', legacy: false, ok: 3, fail: 1, timeouts: 0, quota: { remaining_pct: 71 }, cooldowns: [], updatedAt: '2026-12-15T00:00:00Z' },
    { pool: 'old-pool', legacy: true, ok: 0, fail: 2, timeouts: 0, quota: null, cooldowns: [{ key: 'lane:x', until: '2026-12-15T01:00:00Z' }], updatedAt: null }
  ],
  queue: { byState: { queued: 4, done: 53 } },
  registries: { cases: 12, lessons: 3 },
  wishlists: [{ id: 'W1' }],
  todos: [{ id: 'T1' }, { id: 'T2' }],
  preflightRejections5h: { total: 2, byReason: { quota: 2 } },
  sessionRotation: { rotateRecommended: true, reasons: ['idle>=840s'] },
  alerts: [{ level: 'warn', text: 'Consecutive failures: 2' }]
}

function okFetch(body) {
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, schema: 'swarm.dashboardState/v1', data: body }) }))
}

describe('observatory page', () => {
  it('renders KPI cards, LEGACY pool badge, and alerts', async () => {
    const container = document.createElement('div')
    await mountObservatoryPage(container, { fetchImpl: okFetch(fixture) })
    const text = container.textContent
    expect(text).toContain('Kill switch: clear')
    expect(text).toContain('Run ticks: 42')
    expect(text).toContain('queued: 4')
    expect(text).toContain('1 LEGACY (non-canonical)')
    expect(text).toContain('LEGACY')
    expect(text).toContain('Consecutive failures: 2')
    expect(text).toContain('ROTATE')
    const legacyBadges = container.querySelectorAll('.badge-legacy')
    expect(legacyBadges).toHaveLength(1)
    expect(legacyBadges[0].textContent).toBe('LEGACY')
  })

  it('filters alerts by severity and pools by search/cooldown-only', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    await mountObservatoryPage(container, { fetchImpl: okFetch(fixture) })

    const severity = container.querySelector('#obs-severity-filter')
    severity.value = 'critical'
    severity.dispatchEvent(new Event('change'))
    expect(container.querySelector('#view-agents')?.textContent || container.textContent).toContain('No alerts match')
    severity.value = 'warn'
    severity.dispatchEvent(new Event('change'))
    expect(container.textContent).toContain('Consecutive failures: 2')

    const cooldownOnly = container.querySelector('#obs-cooldown-only')
    cooldownOnly.checked = true
    cooldownOnly.dispatchEvent(new Event('change'))
    const rows = container.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('old-pool')

    window.dispatchEvent(new CustomEvent('swarm:reset-filters'))
    expect(cooldownOnly.checked).toBe(false)
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2)
    container.remove()
  })

  it('renders an actionable error state when the collector fails', async () => {
    const container = document.createElement('div')
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) }))
    await mountObservatoryPage(container, { fetchImpl })
    expect(container.textContent).toContain('Could not load observatory: boom')
    expect(container.querySelector('button')?.textContent).toBe('Retry')
  })
})

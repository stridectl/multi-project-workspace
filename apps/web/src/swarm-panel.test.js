import { describe, it, expect, vi } from 'vitest'
import { mountSwarmPanel } from './swarm-panel.js'

function makeClient(overrides = {}) {
  return {
    baseUrl: 'http://127.0.0.1:4100/api/swarm',
    getStatus: vi.fn(async () => ({ data: { killSwitch: 'clear' } })),
    getEnv: vi.fn(async () => ({ data: {} })),
    getSchedule: vi.fn(async () => ({ data: { counts: { tasks: 1, cases: 0 } } })),
    getWorkflows: vi.fn(async () => ({ data: [{ id: 'governed-cycle' }] })),
    getLastTickStatus: vi.fn(async () => ({ data: { text: '[07:00 IST] tick ok' } })),
    getTimerInfo: vi.fn(async () => ({ data: { nextRun: '07:15 IST' } })),
    getDropboxHealth: vi.fn(async () => ({ data: { status: 'active' } })),
    getQueueInfo: vi.fn(async () => ({
      data: {
        tasks: [{
          taskId: 'SWARM-WEB-DASHBOARD-001',
          state: 'review_plan',
          planSha256: 'abc123def456',
          jobs: [
            { id: 'j1', status: 'done' },
            { id: 'j2', status: 'running' },
            { id: 'j3', status: 'pending' }
          ]
        }]
      }
    })),
    stop: vi.fn(async () => ({ ok: true })),
    resume: vi.fn(async () => ({ ok: true })),
    setVerdict: vi.fn(async () => ({ ok: true })),
    subscribeEvents: vi.fn(() => () => {}),
    ...overrides
  }
}

function makeFailingClient(overrides = {}) {
  return {
    baseUrl: 'http://127.0.0.1:4100/api/swarm',
    getStatus: vi.fn(async () => ({ data: { killSwitch: 'clear' } })),
    getEnv: vi.fn(async () => ({ data: {} })),
    getSchedule: vi.fn(async () => ({ data: { counts: { tasks: 0, cases: 0 } } })),
    getWorkflows: vi.fn(async () => ({ data: [] })),
    getLastTickStatus: vi.fn(async () => ({ data: { text: 'tick' } })),
    getTimerInfo: vi.fn(async () => ({ data: { nextRun: 'soon' } })),
    getDropboxHealth: vi.fn(async () => ({ data: { status: 'active' } })),
    getQueueInfo: vi.fn(async () => ({ data: { tasks: [] } })),
    stop: vi.fn(async () => { throw new Error('stop_failed') }),
    resume: vi.fn(async () => { throw new Error('resume_failed') }),
    setVerdict: vi.fn(async () => { throw new Error('verdict_failed') }),
    subscribeEvents: vi.fn(() => { throw new Error('sse_failed') }),
    ...overrides
  }
}

describe('swarm-panel dashboard enhancements', () => {
  it('displays last-tick-status, systemd timer next-run, dropbox health, and j1/j2/j3 badges with plan SHA-256', async () => {
    const client = makeClient()
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(container.querySelector('.swarm-last-tick')?.textContent).toContain('[07:00 IST] tick ok')
    expect(container.querySelector('.swarm-timer')?.textContent).toContain('07:15 IST')
    expect(container.querySelector('.swarm-dropbox')?.textContent).toContain('active')

    const badges = Array.from(container.querySelectorAll('.swarm-job-badge'))
    expect(badges.map((b) => `${b.dataset.jobId}:${b.dataset.jobStatus}`)).toEqual([
      'j1:done',
      'j2:running',
      'j3:pending'
    ])
    expect(container.querySelector('.swarm-plan-sha')?.textContent).toBe('sha256:abc123def456')

    handle.destroy()
  })

  it('supports object-shaped jobs, alternate field names, and error states', async () => {
    const client = makeClient({
      getLastTickStatus: vi.fn(async () => ({ data: { content: 'raw last-tick-status.txt' } })),
      getTimerInfo: vi.fn(async () => ({ data: { next_run: '08:00 IST' } })),
      getDropboxHealth: vi.fn(async () => ({ data: { healthy: false } })),
      getQueueInfo: vi.fn(async () => ({
        data: {
          tasks: [{
            taskId: 'TASK-2',
            state: 'running',
            plan_sha256: 'deadbeef',
            jobs: { j1: 'done', j2: { status: 'failed' }, j3: 'pending' }
          }]
        }
      }))
    })
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(container.querySelector('.swarm-last-tick')?.textContent).toContain('raw last-tick-status.txt')
    expect(container.querySelector('.swarm-timer')?.textContent).toContain('08:00 IST')
    expect(container.querySelector('.swarm-dropbox')?.textContent).toContain('unhealthy')
    expect(container.querySelector('.swarm-plan-sha')?.textContent).toBe('sha256:deadbeef')
    const badges = Array.from(container.querySelectorAll('.swarm-job-badge'))
    expect(badges.map((b) => `${b.dataset.jobId}:${b.dataset.jobStatus}`)).toEqual([
      'j1:done',
      'j2:failed',
      'j3:pending'
    ])
    // Verdict buttons must be gated off when state !== 'review_plan'
    expect(container.querySelectorAll('.swarm-btn-verdict').length).toBe(0)

    handle.destroy()
  })

  it('gates Pause/Resume button on known killSwitch state and invokes stop/resume', async () => {
    // Unknown killSwitch => disabled
    const unknownClient = makeClient({
      getStatus: vi.fn(async () => ({ data: { killSwitch: 'unknown' } }))
    })
    const container1 = document.createElement('div')
    const h1 = await mountSwarmPanel(container1, { client: unknownClient })
    const btn1 = container1.querySelector('[data-action="toggle-ks"]')
    expect(btn1.disabled).toBe(true)
    h1.destroy()

    // Clear => Pause => calls stop()
    let currentKs = 'clear'
    const toggleClient = makeClient({
      getStatus: vi.fn(async () => ({ data: { killSwitch: currentKs } })),
      stop: vi.fn(async () => { currentKs = 'ARMED'; return { ok: true } }),
      resume: vi.fn(async () => { currentKs = 'clear'; return { ok: true } })
    })
    const container2 = document.createElement('div')
    const h2 = await mountSwarmPanel(container2, { client: toggleClient })

    let btn2 = container2.querySelector('[data-action="toggle-ks"]')
    expect(btn2.disabled).toBe(false)
    expect(btn2.textContent).toBe('Pause')
    await btn2.onclick()
    expect(toggleClient.stop).toHaveBeenCalledTimes(1)

    // Now ARMED => Resume => calls resume()
    btn2 = container2.querySelector('[data-action="toggle-ks"]')
    expect(btn2.textContent).toBe('Resume')
    await btn2.onclick()
    expect(toggleClient.resume).toHaveBeenCalledTimes(1)

    h2.destroy()
  })

  it('invokes setVerdict when gated ACCEPT/REJECT buttons are clicked', async () => {
    const client = makeClient()
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    const acceptBtn = container.querySelector('[data-action="verdict"][data-verdict="ACCEPT"]')
    const rejectBtn = container.querySelector('[data-action="verdict"][data-verdict="REJECT"]')
    expect(acceptBtn).not.toBeNull()
    expect(rejectBtn).not.toBeNull()

    await acceptBtn.onclick()
    expect(client.setVerdict).toHaveBeenCalledWith('SWARM-WEB-DASHBOARD-001', 'ACCEPT')

    handle.destroy()
  })

  it('renders queue error message when getQueueInfo fails', async () => {
    const client = makeClient({
      getQueueInfo: vi.fn(async () => { throw new Error('queue_unavailable') })
    })
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(container.querySelector('.swarm-queue-error')?.textContent).toContain('queue_unavailable')
    handle.destroy()
  })

  it('preserves toggle-ks action error across refresh', async () => {
    const client = makeFailingClient()
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    const toggleBtn = container.querySelector('[data-action="toggle-ks"]')
    await toggleBtn.onclick()

    expect(container.querySelector('.swarm-action-error')?.textContent).toContain('toggleKs: stop_failed')

    // Trigger a refresh - error should persist
    const refreshBtn = container.querySelector('[data-action="refresh"]')
    await refreshBtn.onclick()

    expect(container.querySelector('.swarm-action-error')?.textContent).toContain('toggleKs: stop_failed')
    handle.destroy()
  })

  it('preserves verdict action error across refresh and shows on button', async () => {
    const client = makeFailingClient({
      getQueueInfo: vi.fn(async () => ({
        data: {
          tasks: [{
            taskId: 'TASK-VERDICT',
            state: 'review_plan',
            planSha256: 'sha123',
            jobs: [{ id: 'j1', status: 'pending' }]
          }]
        }
      }))
    })
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    const acceptBtn = container.querySelector('[data-action="verdict"][data-verdict="ACCEPT"]')
    await acceptBtn.onclick()

    // Re-query acceptBtn since onclick triggers render()
    const acceptBtnAfterError = container.querySelector('[data-action="verdict"][data-verdict="ACCEPT"]')
    const actionError = container.querySelector('.swarm-action-error')
    expect(actionError?.textContent).toContain('verdict:TASK-VERDICT:ACCEPT: verdict_failed')
    expect(acceptBtnAfterError?.title).toContain('verdict_failed')
    expect(acceptBtnAfterError?.classList.contains('swarm-btn-error')).toBe(true)

    // Trigger a refresh - error should persist
    const refreshBtn = container.querySelector('[data-action="refresh"]')
    await refreshBtn.onclick()

    // Re-query acceptBtn since render() recreates DOM nodes
    const acceptBtnAfterRefresh = container.querySelector('[data-action="verdict"][data-verdict="ACCEPT"]')
    expect(container.querySelector('.swarm-action-error')?.textContent).toContain('verdict:TASK-VERDICT:ACCEPT: verdict_failed')
    expect(acceptBtnAfterRefresh?.title).toContain('verdict_failed')
    expect(acceptBtnAfterRefresh?.classList.contains('swarm-btn-error')).toBe(true)
    handle.destroy()
  })

  it('guards subscribeEvents failure and renders SSE error', async () => {
    const client = makeFailingClient()
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(container.querySelector('.swarm-sse-error')?.textContent).toContain('SSE: sse_failed')
    handle.destroy()
  })

  it('keeps gated controls disabled while inFlight', async () => {
    let resolveStop
    const client = makeClient({
      stop: vi.fn(async () => new Promise(r => { resolveStop = r }))
    })
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    const toggleBtn = container.querySelector('[data-action="toggle-ks"]')
    const refreshBtn = container.querySelector('[data-action="refresh"]')

    // Click toggle - should set inFlight and disable buttons
    const clickPromise = toggleBtn.onclick()
    
    // Re-query buttons since render() recreates DOM nodes
    const toggleBtnInFlight = container.querySelector('[data-action="toggle-ks"]')
    const refreshBtnInFlight = container.querySelector('[data-action="refresh"]')
    
    // Buttons should be disabled while inFlight
    expect(toggleBtnInFlight?.disabled).toBe(true)
    expect(refreshBtnInFlight?.disabled).toBe(true)

    // Resolve the stop call
    resolveStop({ ok: true })
    await clickPromise

    // After completion, buttons should be enabled again
    expect(toggleBtn.disabled).toBe(false)
    expect(refreshBtn.disabled).toBe(false)

    handle.destroy()
  })

  it('toggles color theme and persists preference', async () => {
    localStorage.removeItem('swarm-workbench-theme')
    const client = makeClient()
    const container = document.createElement('div')
    const handle = await mountSwarmPanel(container, { client })

    expect(document.documentElement.dataset.theme).toBe('dark')
    const themeBtn = container.querySelector('[data-action="theme-toggle"]')
    expect(themeBtn).toBeTruthy()
    expect(themeBtn.textContent).toBe('Light')

    themeBtn.onclick()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(localStorage.getItem('swarm-workbench-theme')).toBe('light')
    expect(themeBtn.textContent).toBe('Dark')

    themeBtn.onclick()
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(localStorage.getItem('swarm-workbench-theme')).toBe('dark')

    handle.destroy()
  })
})

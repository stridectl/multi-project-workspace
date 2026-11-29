import { createSwarmGuiClient } from './swarm-client.js'

/**
 * Mount a thin swarm-gui dashboard panel into a DOM container,
 * backed exclusively by swarm-api HTTP+SSE.
 */
export async function mountSwarmPanel(container, { client = createSwarmGuiClient() } = {}) {
  let state = { status: null, env: null, schedule: null, workflows: [], lastEvent: null, error: null }

  function render() {
    if (!container) return
    const ks = state.status?.killSwitch || 'unknown'
    const wfNames = state.workflows.map((w) => w.id || w).join(', ') || '(none)'
    const projected = Array.isArray(state.schedule?.projected) ? state.schedule.projected : []
    const counts = state.schedule?.counts || state.status?.counts || { tasks: 0, cases: 0 }
    const queueHtml = projected.length
      ? `<ul>${projected.slice(0, 8).map((p) => `<li>[${p.kind}] <strong>${p.id}</strong> (${p.status}, ${p.score}) — ${p.title || ''}</li>`).join('')}</ul>`
      : ''
    container.innerHTML = `
      <section class="swarm-gui-panel" data-kill-switch="${ks}">
        <header>
          <strong>Swarm Control</strong>
          <span class="swarm-badge">${ks}</span>
          <button type="button" data-action="toggle-ks">${ks === 'ARMED' ? 'Resume' : 'Stop'}</button>
          <button type="button" data-action="refresh">Refresh</button>
        </header>
        <div class="swarm-meta">
          <div>API: <code>${client.baseUrl}</code></div>
          <div>Workflows (${state.workflows.length}): ${wfNames}</div>
          <div>SP-009 Queue: ${counts.tasks ?? 0} task(s), ${counts.cases ?? 0} case(s) (${projected.length} ranked)</div>
          ${queueHtml}
          ${state.lastEvent ? `<div>Last SSE: <code>${state.lastEvent}</code></div>` : ''}
          ${state.error ? `<div class="swarm-error">${state.error}</div>` : ''}
        </div>
      </section>
    `
    const toggleBtn = container.querySelector('[data-action="toggle-ks"]')
    const refreshBtn = container.querySelector('[data-action="refresh"]')
    if (toggleBtn) {
      toggleBtn.onclick = async () => {
        try {
          if (state.status?.killSwitch === 'ARMED') await client.resume()
          else await client.stop()
          await refresh()
        } catch (e) {
          state.error = e.message
          render()
        }
      }
    }
    if (refreshBtn) refreshBtn.onclick = () => refresh()
  }

  async function refresh() {
    try {
      const [status, env, schedule, workflows] = await Promise.all([
        client.getStatus(),
        client.getEnv(),
        client.getSchedule(),
        client.getWorkflows()
      ])
      state = {
        ...state,
        status: status.data || {},
        env: env.data || {},
        schedule: schedule.data || {},
        workflows: Array.isArray(workflows.data) ? workflows.data : [],
        error: null
      }
    } catch (e) {
      state.error = e.message
    }
    render()
  }

  await refresh()
  const unsubscribe = client.subscribeEvents((ev) => {
    state.lastEvent = `${ev.type} ${JSON.stringify(ev.data)}`
    refresh()
  })

  return { refresh, destroy: unsubscribe }
}

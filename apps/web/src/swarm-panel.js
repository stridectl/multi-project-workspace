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
      ? `<ul class="swarm-queue">${projected
          .slice(0, 8)
          .map(
            (p) =>
              `<li><span class="swarm-kind swarm-kind-${p.kind}">${p.kind}</span> <strong>${p.id}</strong> <span class="swarm-status">(${p.status} · ${p.score})</span> <span class="swarm-title">${p.title || ''}</span></li>`
          )
          .join('')}</ul>`
      : ''
    container.innerHTML = `
      <section class="swarm-gui-panel" data-kill-switch="${ks}">
        <header class="swarm-header">
          <div class="swarm-header-left">
            <strong class="swarm-heading">Swarm Control</strong>
            <span class="swarm-badge">${ks}</span>
            <span class="swarm-api-url">${client.baseUrl}</span>
          </div>
          <div class="swarm-header-actions">
            <button type="button" class="swarm-btn swarm-btn-ks" data-action="toggle-ks">${ks === 'ARMED' ? 'Resume' : 'Stop'}</button>
            <button type="button" class="swarm-btn" data-action="refresh">Refresh</button>
          </div>
        </header>
        <div class="swarm-stats">
          <span><strong>Workflows:</strong> ${state.workflows.length} (${wfNames})</span>
          <span><strong>SP-009 Queue:</strong> ${counts.tasks ?? 0} task(s), ${counts.cases ?? 0} case(s)</span>
          ${state.lastEvent ? `<span><strong>SSE:</strong> <code>${state.lastEvent}</code></span>` : ''}
        </div>
        ${queueHtml}
        ${state.error ? `<div class="swarm-error">${state.error}</div>` : ''}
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

import { createSwarmGuiClient } from './swarm-client.js'

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

/**
 * Mount a thin swarm-gui dashboard panel into a DOM container,
 * backed exclusively by swarm-api HTTP+SSE.
 */
export async function mountSwarmPanel(container, { client = createSwarmGuiClient() } = {}) {
  let state = {
    status: null,
    env: null,
    schedule: null,
    workflows: [],
    lastTick: null,
    timer: null,
    dropbox: null,
    queueInfo: null,
    lastEvent: null,
    inFlight: false,
    errors: {},
    error: null
  }

  function render() {
    if (!container) return
    container.textContent = ''

    const ks = state.status?.killSwitch || 'unknown'
    const ksKnown = ks === 'ARMED' || ks === 'clear'
    const section = el('section', 'swarm-gui-panel')
    section.dataset.killSwitch = ks

    // Header
    const header = el('header', 'swarm-header')
    const left = el('div', 'swarm-header-left')
    left.append(el('strong', 'swarm-heading', 'Swarm Control'))
    left.append(el('span', 'swarm-badge', ks))
    left.append(el('span', 'swarm-api-url', client.baseUrl))

    const actions = el('div', 'swarm-header-actions')
    const toggleBtn = el('button', 'swarm-btn swarm-btn-ks', ks === 'ARMED' ? 'Resume' : 'Pause')
    toggleBtn.type = 'button'
    toggleBtn.dataset.action = 'toggle-ks'
    toggleBtn.disabled = state.inFlight || !ksKnown
    toggleBtn.onclick = async () => {
      state.inFlight = true
      render()
      try {
        if (state.status?.killSwitch === 'ARMED') await client.resume()
        else await client.stop()
        await refresh()
      } catch (e) {
        state.error = e.message
      } finally {
        state.inFlight = false
        render()
      }
    }

    const refreshBtn = el('button', 'swarm-btn', 'Refresh')
    refreshBtn.type = 'button'
    refreshBtn.dataset.action = 'refresh'
    refreshBtn.disabled = state.inFlight
    refreshBtn.onclick = () => refresh()

    actions.append(toggleBtn, refreshBtn)
    header.append(left, actions)
    section.append(header)

    // Stats & Telemetry
    const stats = el('div', 'swarm-stats')
    const wfNames = state.workflows.map((w) => w.id || w).join(', ') || '(none)'
    const counts = state.schedule?.counts || state.status?.counts || { tasks: 0, cases: 0 }
    stats.append(el('span', null, `Workflows: ${state.workflows.length} (${wfNames})`))
    stats.append(el('span', null, `SP-009 Queue: ${counts.tasks ?? 0} task(s), ${counts.cases ?? 0} case(s)`))
    stats.append(el('span', 'swarm-last-tick', `Last Tick: ${state.errors.lastTick ? `error (${state.errors.lastTick})` : (state.lastTick?.text || state.lastTick?.summary || 'unavailable')}`))
    stats.append(el('span', 'swarm-timer', `Next Timer: ${state.errors.timer ? `error (${state.errors.timer})` : (state.timer?.nextRun || 'unavailable')}`))
    stats.append(el('span', 'swarm-dropbox', `Dropbox: ${state.errors.dropbox ? `error (${state.errors.dropbox})` : (state.dropbox?.status || 'unavailable')}`))
    if (state.lastEvent) stats.append(el('span', 'swarm-sse', `SSE: ${state.lastEvent}`))
    section.append(stats)

    // Active Queue j1/j2/j3 badges + plan SHA-256 + gated verdict controls
    const activeTasks = Array.isArray(state.queueInfo?.tasks) ? state.queueInfo.tasks : []
    if (activeTasks.length > 0) {
      const qList = el('ul', 'swarm-active-queue')
      for (const t of activeTasks) {
        const li = el('li', 'swarm-active-task')
        li.append(el('strong', null, `${t.taskId} (${t.state || 'unknown'}) `))
        for (const j of t.jobs || []) {
          li.append(el('span', `swarm-job-badge swarm-job-${j.status}`, `${j.id}:${j.status} `))
        }
        if (t.planSha256) {
          li.append(el('code', 'swarm-plan-sha', `sha256:${t.planSha256}`))
        }
        if (t.state === 'review_plan' && typeof client.setVerdict === 'function') {
          for (const v of ['ACCEPT', 'REJECT']) {
            const vBtn = el('button', `swarm-btn swarm-btn-verdict`, v)
            vBtn.type = 'button'
            vBtn.disabled = state.inFlight
            vBtn.onclick = async () => {
              state.inFlight = true
              render()
              try {
                await client.setVerdict(t.taskId, v)
                await refresh()
              } catch (e) {
                state.error = e.message
              } finally {
                state.inFlight = false
                render()
              }
            }
            li.append(vBtn)
          }
        }
        qList.append(li)
      }
      section.append(qList)
    }

    if (state.error) {
      section.append(el('div', 'swarm-error', state.error))
    }
    container.append(section)
  }

  async function refresh() {
    const settle = async (fn, key) => {
      if (typeof fn !== 'function') return null
      try {
        const res = await fn()
        delete state.errors[key]
        return res?.data ?? res ?? null
      } catch (e) {
        state.errors[key] = e.message
        return null
      }
    }

    const [status, env, schedule, workflows, lastTick, timer, dropbox, queueInfo] = await Promise.all([
      settle(() => client.getStatus(), 'status'),
      settle(() => client.getEnv(), 'env'),
      settle(() => client.getSchedule(), 'schedule'),
      settle(() => client.getWorkflows(), 'workflows'),
      settle(() => client.getLastTickStatus?.(), 'lastTick'),
      settle(() => client.getTimerInfo?.(), 'timer'),
      settle(() => client.getDropboxHealth?.(), 'dropbox'),
      settle(() => client.getQueueInfo?.(), 'queueInfo')
    ])

    state = {
      ...state,
      status: status || state.status,
      env: env || state.env,
      schedule: schedule || state.schedule,
      workflows: Array.isArray(workflows) ? workflows : state.workflows,
      lastTick,
      timer,
      dropbox,
      queueInfo,
      error: state.errors.status || null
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

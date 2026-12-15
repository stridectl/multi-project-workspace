import { createSwarmGuiClient } from './swarm-client.js'

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function formatLastTick(lastTick, err) {
  if (err) return `error (${err})`
  if (typeof lastTick === 'string') return lastTick || 'unavailable'
  return lastTick?.text || lastTick?.content || lastTick?.summary || 'unavailable'
}

function formatTimer(timer, err) {
  if (err) return `error (${err})`
  const iso = timer?.nextRun || timer?.next_run
  if (!iso) return 'unavailable'
  // #342: show a live countdown alongside the absolute time.
  const ms = new Date(iso).getTime() - Date.now()
  if (Number.isNaN(ms)) return iso
  if (ms <= 0) return `${iso} (now)`
  const totalSec = Math.floor(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const hms = h > 0
    ? `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`
    : `${m}m ${String(s).padStart(2, '0')}s`
  return `${iso} (in ${hms})`
}

function formatDropbox(dropbox, err) {
  if (err) return `error (${err})`
  if (dropbox?.status) return dropbox.status
  if (dropbox?.activeState) return dropbox.activeState
  if (typeof dropbox?.healthy === 'boolean') return dropbox.healthy ? 'healthy' : 'unhealthy'
  return 'unavailable'
}

function normalizeJobs(jobs) {
  if (Array.isArray(jobs)) {
    return jobs.map((j) => ({ id: j.id, status: j.status || 'unknown' }))
  }
  if (jobs && typeof jobs === 'object') {
    return Object.entries(jobs).map(([id, val]) => ({
      id,
      status: typeof val === 'string' ? val : (val?.status || 'unknown')
    }))
  }
  return []
}

/**
 * Mount a thin swarm-gui dashboard panel into a DOM container,
 * backed exclusively by swarm-api HTTP+SSE.
 */
export async function mountSwarmPanel(container, { client = createSwarmGuiClient() } = {}) {
  // Theme init (dark default preserves current appearance; light via toggle).
  try {
    document.documentElement.dataset.theme = localStorage.getItem('swarm-workbench-theme') || 'dark'
  } catch {
    document.documentElement.dataset.theme = 'dark'
  }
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
    error: null,
    actionErrors: {},
    sseError: null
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
      delete state.actionErrors.toggleKs
      render()
      try {
        if (state.status?.killSwitch === 'ARMED') await client.resume()
        else await client.stop()
        await refresh()
      } catch (e) {
        state.actionErrors.toggleKs = e.message
      } finally {
        state.inFlight = false
        render()
      }
    }

    const refreshBtn = el('button', 'swarm-btn', 'Refresh')
    refreshBtn.type = 'button'
    refreshBtn.dataset.action = 'refresh'
    refreshBtn.disabled = state.inFlight
    refreshBtn.onclick = async () => {
      state.inFlight = true
      delete state.actionErrors.refresh
      render()
      try {
        await refresh()
      } catch (e) {
        state.actionErrors.refresh = e.message
      } finally {
        state.inFlight = false
        render()
      }
    }

    const themeBtn = el('button', 'swarm-btn swarm-btn-theme', document.documentElement.dataset.theme === 'light' ? 'Dark' : 'Light')
    themeBtn.type = 'button'
    themeBtn.dataset.action = 'theme-toggle'
    themeBtn.title = 'Toggle color theme'
    themeBtn.onclick = () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'
      document.documentElement.dataset.theme = next
      try { localStorage.setItem('swarm-workbench-theme', next) } catch { /* private mode */ }
      themeBtn.textContent = next === 'light' ? 'Dark' : 'Light'
    }

    actions.append(toggleBtn, refreshBtn, themeBtn)
    header.append(left, actions)
    section.append(header)

    // Stats & Telemetry
    const stats = el('div', 'swarm-stats')
    const wfNames = state.workflows.map((w) => w.id || w).join(', ') || '(none)'
    const counts = state.schedule?.counts || state.status?.counts || { tasks: 0, cases: 0 }
    stats.append(el('span', null, `Workflows: ${state.workflows.length} (${wfNames})`))
    stats.append(el('span', null, `SP-009 Queue: ${counts.tasks ?? 0} task(s), ${counts.cases ?? 0} case(s)`))
    stats.append(el('span', 'swarm-last-tick', `Last Tick: ${formatLastTick(state.lastTick, state.errors.lastTick)}`))
    stats.append(el('span', 'swarm-timer', `Next Timer: ${formatTimer(state.timer, state.errors.timer)}`))
    stats.append(el('span', 'swarm-dropbox', `Dropbox: ${formatDropbox(state.dropbox, state.errors.dropbox)}`))
    if (state.lastEvent) stats.append(el('span', 'swarm-sse', `SSE: ${state.lastEvent}`))
    section.append(stats)

    // Active Queue j1/j2/j3 badges + plan SHA-256 + gated verdict controls
    const activeTasks = Array.isArray(state.queueInfo)
      ? state.queueInfo
      : (Array.isArray(state.queueInfo?.tasks) ? state.queueInfo.tasks : [])
    if (state.errors.queueInfo) {
      section.append(el('div', 'swarm-queue-error', `Active Queue: error (${state.errors.queueInfo})`))
    } else if (activeTasks.length > 0) {
      const qList = el('ul', 'swarm-active-queue')
      for (const t of activeTasks) {
        const li = el('li', 'swarm-active-task')
        li.dataset.taskId = t.taskId || ''
        li.append(el('strong', null, `${t.taskId} (${t.state || 'unknown'}) `))
        for (const j of normalizeJobs(t.jobs)) {
          const badge = el('span', `swarm-job-badge swarm-job-${j.status}`, `${j.id}:${j.status} `)
          badge.dataset.jobId = j.id
          badge.dataset.jobStatus = j.status
          li.append(badge)
        }
        const sha = t.planSha256 || t.plan_sha256
        if (sha) {
          li.append(el('code', 'swarm-plan-sha', `sha256:${sha}`))
        }
        if (t.state === 'review_plan' && typeof client.setVerdict === 'function') {
          for (const v of ['ACCEPT', 'REJECT']) {
            const vBtn = el('button', `swarm-btn swarm-btn-verdict`, v)
            vBtn.type = 'button'
            vBtn.dataset.action = 'verdict'
            vBtn.dataset.verdict = v
            vBtn.dataset.taskId = t.taskId || ''
            vBtn.disabled = state.inFlight
            const verdictKey = `verdict:${t.taskId}:${v}`
            if (state.actionErrors[verdictKey]) {
              vBtn.title = state.actionErrors[verdictKey]
              vBtn.classList.add('swarm-btn-error')
            }
            vBtn.onclick = async () => {
              state.inFlight = true
              delete state.actionErrors[verdictKey]
              render()
              try {
                await client.setVerdict(t.taskId, v)
                await refresh()
              } catch (e) {
                state.actionErrors[verdictKey] = e.message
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
    if (state.sseError) {
      section.append(el('div', 'swarm-error swarm-sse-error', `SSE: ${state.sseError}`))
    }
    if (Object.keys(state.actionErrors).length > 0) {
      const actionErrorDiv = el('div', 'swarm-action-errors')
      for (const [key, msg] of Object.entries(state.actionErrors)) {
        actionErrorDiv.append(el('div', 'swarm-action-error', `${key}: ${msg}`))
      }
      section.append(actionErrorDiv)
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
  let unsubscribe = () => {}

  // #342: 1-second countdown tick — re-renders the timer display without a network
  // fetch. Clears itself once the target time passes (next refresh will update state).
  let countdownInterval = setInterval(() => {
    const iso = state.timer?.nextRun || state.timer?.next_run
    if (iso) render()
  }, 1000)

  try {
    unsubscribe = client.subscribeEvents((ev) => {
      state.lastEvent = `${ev.type} ${JSON.stringify(ev.data)}`
      state.sseError = null
      refresh()
    })
  } catch (e) {
    state.sseError = e.message
    render()
  }

  return { refresh, destroy: () => { clearInterval(countdownInterval); unsubscribe() } }
}

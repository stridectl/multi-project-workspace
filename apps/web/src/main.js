import './style.css'
import { getProjectCards, workspaceSummary } from '../../../packages/shared/index.js'
import {
  buildDraftInput,
  buildTaskQuery,
  formatAiRun,
  formatBillingCategory,
  formatBusyMessage,
  formatJobProgress,
  formatModelMeta,
  formatRelativeTime,
  formatTaskActivity,
  priorities,
  statuses,
  taskTypes,
  waitForRetry
} from './lib.js'
import { mountAgentsPage } from './agents-page.js'
import { mountObservatoryPage } from './observatory-page.js'
import { mountSecretsPage } from './secrets-page.js'
import { mountLogsPage } from './logs-page.js'

const app = document.querySelector('#app')

app.innerHTML = `
  <main class="workspace-shell">
    <div class="workspace-banner">Workspace</div>
    <h1>${workspaceSummary.title}</h1>
    <p class="lead">A lightweight board for planning and tracking development work.</p>

    <nav class="page-nav" aria-label="Pages">
      <button type="button" data-page="workbench" aria-current="page" class="is-selected">Workbench</button>
      <button type="button" data-page="agents" aria-current="false">Agents</button>
      <button type="button" data-page="observatory" aria-current="false">Observatory</button>
      <button type="button" data-page="secrets" aria-current="false">Secrets</button>
      <button type="button" data-page="logs" aria-current="false">Logs</button>
    </nav>

    <div id="view-workbench">
    <div class="hero-band">
      <section class="telemetry-section" aria-labelledby="telemetry-heading">
        <div class="section-heading">
          <div>
            <h3 id="telemetry-heading">Quota &amp; Swarm Telemetry</h3>
            <p>Live quota ledger windows, sync audit status, and recent swarm worktree runs.</p>
          </div>
          <div class="telemetry-actions">
            <span id="telemetry-status" class="satellite-status" aria-live="polite">Loading…</span>
            <button id="refresh-telemetry" type="button" class="secondary-button">Refresh</button>
          </div>
        </div>
        <div id="telemetry-panel" class="telemetry-panel">
          <div class="telemetry-group">
            <h4>Provider Quota</h4>
            <ul id="quota-telemetry-list" class="model-list"></ul>
          </div>
          <div class="telemetry-group">
            <h4>Swarm Runs</h4>
            <ul id="swarm-telemetry-list" class="model-list"></ul>
          </div>
        </div>
      </section>

      <section class="models-section" aria-labelledby="models-heading">
        <div class="section-heading">
          <div>
            <h3 id="models-heading">Models</h3>
            <p>Local models run under resource limits; Colab and Kaggle use their CLIs or a configured HTTP endpoint.</p>
          </div>
          <span id="model-roster-status" class="satellite-status" aria-live="polite">Loading…</span>
        </div>
        <div class="filter-bar">
          <input id="model-search" type="search" placeholder="Search models…" aria-label="Search models">
          <select id="model-status-filter" aria-label="Filter models by status">
            <option value="">All</option>
            <option value="live">live</option>
            <option value="batch">batch</option>
          </select>
        </div>
        <ul id="model-roster" class="model-list"></ul>
      </section>
    </div>

    <div class="workbench-split">
    <section class="task-section" aria-labelledby="tasks-heading">
      <div class="section-heading">
        <div>
          <h2 id="tasks-heading">Development board</h2>
          <p>Capture work, define acceptance criteria, and track progress by project.</p>
        </div>
        <span id="task-count" class="task-count" aria-live="polite"></span>
      </div>

      <form id="task-form" class="task-form">
        <label class="field-title">
          <span>Task</span>
          <input name="title" maxlength="200" placeholder="e.g. Add password reset endpoint" required>
        </label>
        <label class="field-project">
          <span>Project</span>
          <input name="project" list="project-options" maxlength="80" value="workspace" required>
          <datalist id="project-options"></datalist>
        </label>
        <label>
          <span>Type</span>
          <select name="task_type">
            <option value="feature">Feature</option>
            <option value="bug">Bug</option>
            <option value="chore">Chore</option>
            <option value="test">Test</option>
            <option value="docs">Docs</option>
          </select>
        </label>
        <label>
          <span>Priority</span>
          <select name="priority">
            <option value="low">Low</option>
            <option value="medium" selected>Medium</option>
            <option value="high">High</option>
            <option value="urgent">Urgent</option>
          </select>
        </label>
        <label>
          <span>Draft model</span>
          <select id="draft-model">
            <option value="">Auto</option>
          </select>
        </label>
        <label class="field-wide">
          <span>Description <small>(optional)</small></span>
          <textarea name="description" maxlength="2000" rows="2" placeholder="Implementation notes or context"></textarea>
        </label>
        <label class="field-wide">
          <span>Acceptance criteria <small>(optional)</small></span>
          <textarea name="acceptance_criteria" maxlength="2000" rows="3" placeholder="What must be true for this task to be done?"></textarea>
        </label>
        <details class="task-planning field-wide">
          <summary>Objectives, requirements &amp; context <small>(optional)</small></summary>
          <div class="task-planning-fields">
            <label>
              <span>Objectives</span>
              <textarea name="objectives" maxlength="2000" rows="2" placeholder="What outcome should this task achieve?"></textarea>
            </label>
            <label>
              <span>Requirements</span>
              <textarea name="requirements" maxlength="2000" rows="2" placeholder="Constraints, behaviours, or inputs that must be preserved"></textarea>
            </label>
            <label>
              <span>Decisions</span>
              <textarea name="decisions" maxlength="2000" rows="2" placeholder="Choices already made and why"></textarea>
            </label>
            <label>
              <span>Relevant files</span>
              <textarea name="relevant_files" maxlength="2000" rows="2" placeholder="Files, modules, or commands worth inspecting"></textarea>
            </label>
            <label>
              <span>Important context</span>
              <textarea name="important_context" maxlength="2000" rows="2" placeholder="Background, caveats, or constraints for whoever picks this up"></textarea>
            </label>
          </div>
        </details>
        <details class="task-planning field-wide">
          <summary>Work state <small>(optional)</small></summary>
          <div class="task-planning-fields">
            <label>
              <span>Work completed</span>
              <textarea name="work_completed" maxlength="2000" rows="2" placeholder="What is already finished or verified"></textarea>
            </label>
            <label>
              <span>Active work</span>
              <textarea name="work_active" maxlength="2000" rows="2" placeholder="What is currently in progress"></textarea>
            </label>
            <label>
              <span>Blocked work</span>
              <textarea name="work_blocked" maxlength="2000" rows="2" placeholder="What is stalled and why"></textarea>
            </label>
            <label>
              <span>Next move</span>
              <textarea name="next_move" maxlength="2000" rows="2" placeholder="The immediate next action"></textarea>
            </label>
          </div>
        </details>
        <button type="submit">Add task</button>
        <button id="draft-task" class="secondary-button field-wide" type="button">Draft brief with AI</button>
      </form>

      <form id="filter-form" class="filter-form" aria-label="Filter development tasks">
        <label class="search-field">
          <span class="sr-only">Search tasks</span>
          <input name="search" maxlength="200" placeholder="Search title, notes, planning…">
        </label>
        <label>
          <span class="sr-only">Filter by project</span>
          <select name="project"><option value="">All projects</option></select>
        </label>
        <label>
          <span class="sr-only">Filter by status</span>
          <select name="status">
            <option value="">All statuses</option>
            <option value="todo">To do</option>
            <option value="in_progress">In progress</option>
            <option value="blocked">Blocked</option>
            <option value="done">Done</option>
          </select>
        </label>
        <label>
          <span class="sr-only">Filter by priority</span>
          <select name="priority">
            <option value="">All priorities</option>
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </label>
        <label>
          <span class="sr-only">Filter by type</span>
          <select name="task_type">
            <option value="">All types</option>
            <option value="feature">Feature</option>
            <option value="bug">Bug</option>
            <option value="chore">Chore</option>
            <option value="test">Test</option>
            <option value="docs">Docs</option>
          </select>
        </label>
        <button type="submit">Filter</button>
        <button id="clear-filters" class="secondary-button" type="button">Clear</button>
      </form>

      <p id="task-status" class="task-status" role="status" aria-live="polite"></p>
      <ul id="task-list" class="task-list"></ul>
    </section>

    <aside class="inspector" aria-label="Workspace inspector">
      <div class="inspector-tabs" role="tablist" aria-label="Workspace inspector sections">
        <button type="button" role="tab" id="tab-projects" data-tab="projects" aria-selected="true" aria-controls="panel-projects" class="is-selected">Projects</button>
        <button type="button" role="tab" id="tab-files" data-tab="files" aria-selected="false" aria-controls="panel-files">User Files</button>
        <button type="button" role="tab" id="tab-folders" data-tab="folders" aria-selected="false" aria-controls="panel-folders">Folders</button>
        <button type="button" role="tab" id="tab-satellite" data-tab="satellite" aria-selected="false" aria-controls="panel-satellite">Python Satellite</button>
      </div>

    <section class="files-section" id="panel-files" role="tabpanel" aria-labelledby="tab-files" hidden>
      <div class="section-heading">
        <div>
          <h2 id="files-heading">User files</h2>
          <p>Centralized metadata for tracked user files; vendor and transient paths are excluded.</p>
        </div>
        <span id="file-count" class="task-count" aria-live="polite"></span>
      </div>
      <button id="scan-files" class="secondary-button" type="button">Scan user files</button>
      <div class="filter-bar">
        <input id="file-search" type="search" placeholder="Filter user files…" aria-label="Filter user files">
      </div>
      <p id="file-status" class="task-status" role="status" aria-live="polite"></p>
      <ul id="file-list" class="file-list"></ul>
    </section>

    <section class="folders-section" id="panel-folders" role="tabpanel" aria-labelledby="tab-folders" hidden>
      <div class="section-heading">
        <div>
          <h2 id="folders-heading">Folders</h2>
          <p>Centralized folder-level objectives; vendor and transient paths are excluded.</p>
        </div>
        <span id="folder-count" class="task-count" aria-live="polite"></span>
      </div>
      <button id="scan-folders" class="secondary-button" type="button">Scan folders</button>
      <p id="folder-status" class="task-status" role="status" aria-live="polite"></p>
      <ul id="folder-list" class="folder-list"></ul>
    </section>

    <section class="satellite-section" id="panel-satellite" role="tabpanel" aria-labelledby="tab-satellite" hidden>
      <div class="section-heading">
        <div>
          <h2 id="satellite-heading">Python satellite</h2>
          <p>Live task statistics from the shared SQLite database.</p>
        </div>
        <span id="satellite-status" class="satellite-status" aria-live="polite">Connecting…</span>
      </div>
      <div id="satellite-summary" class="satellite-summary"></div>
    </section>

    <section class="projects-section" id="panel-projects" role="tabpanel" aria-labelledby="tab-projects">
      <h2 id="projects-heading">Workspace projects</h2>
      <ul class="project-list">${getProjectCards()}</ul>
    </section>
    </aside>
    </div>
    </div>
    <div id="view-agents" hidden></div>
    <div id="view-observatory" hidden></div>
    <div id="view-secrets" hidden></div>
    <div id="view-logs" hidden></div>

    <div id="task-detail-drawer" class="task-drawer" hidden role="dialog" aria-modal="true" aria-labelledby="drawer-task-title">
      <div id="drawer-backdrop" class="drawer-backdrop"></div>
      <aside class="drawer-panel">
        <header class="drawer-header">
          <div>
            <span id="drawer-task-project" class="badge badge-dim mono"></span>
            <span id="drawer-task-status" class="badge badge-warn"></span>
            <span id="drawer-task-priority" class="badge badge-dim"></span>
            <h3 id="drawer-task-title" class="drawer-title"></h3>
          </div>
          <button type="button" id="close-drawer-btn" class="secondary-button" aria-label="Close task detail drawer">×</button>
        </header>
        <div id="drawer-task-meta" class="drawer-meta mono" hidden></div>
        <div id="drawer-history-root" hidden></div>
        <div id="drawer-form-root"></div>
      </aside>
    </div>
  </main>
`

const taskForm = document.querySelector('#task-form')
const filterForm = document.querySelector('#filter-form')
const taskList = document.querySelector('#task-list')
const taskStatus = document.querySelector('#task-status')
const fileList = document.querySelector('#file-list')
const fileCount = document.querySelector('#file-count')
const fileStatus = document.querySelector('#file-status')
const scanFilesButton = document.querySelector('#scan-files')
const folderList = document.querySelector('#folder-list')
const folderCount = document.querySelector('#folder-count')
const folderStatus = document.querySelector('#folder-status')
const scanFoldersButton = document.querySelector('#scan-folders')
const taskCount = document.querySelector('#task-count')
const projectOptions = document.querySelector('#project-options')
const draftTaskButton = document.querySelector('#draft-task')
const draftModel = document.querySelector('#draft-model')
const modelSearch = document.querySelector('#model-search')
const modelStatusFilter = document.querySelector('#model-status-filter')
const fileSearch = document.querySelector('#file-search')
const modelRoster = document.querySelector('#model-roster')
const modelRosterStatus = document.querySelector('#model-roster-status')
const telemetryStatus = document.querySelector('#telemetry-status')
const refreshTelemetryButton = document.querySelector('#refresh-telemetry')
const quotaTelemetryList = document.querySelector('#quota-telemetry-list')
const swarmTelemetryList = document.querySelector('#swarm-telemetry-list')
let telemetryInFlight = false
let telemetryPollTimer = null
const openTelemetryDiffKeys = new Set()
let tasks = []
let allModels = []
let files = []
let folders = []
let draftController = null
let activeJobId = null

// Workspace inspector tabs (Projects / User Files / Folders / Python Satellite).
const inspectorTabs = document.querySelectorAll('[data-tab]')
function selectInspectorTab(name) {
  inspectorTabs.forEach((tab) => {
    const selected = tab.dataset.tab === name
    tab.setAttribute('aria-selected', String(selected))
    tab.classList.toggle('is-selected', selected)
    document.querySelector(`#panel-${tab.dataset.tab}`)?.toggleAttribute('hidden', !selected)
  })
}
inspectorTabs.forEach((tab) => tab.addEventListener('click', () => selectInspectorTab(tab.dataset.tab)))

// Multi-page views (#455): Workbench | Agents (co-cli proxy) | Observatory.
const pageButtons = document.querySelectorAll('[data-page]')
const viewWorkbench = document.querySelector('#view-workbench')
const viewAgents = document.querySelector('#view-agents')
const viewObservatory = document.querySelector('#view-observatory')
const viewSecrets = document.querySelector('#view-secrets')
const viewLogs = document.querySelector('#view-logs')
const mountedPages = new Set()
function selectPage(name, { push = true } = {}) {
  const page = ['workbench', 'agents', 'observatory', 'secrets', 'logs'].includes(name) ? name : 'workbench'
  pageButtons.forEach((button) => {
    const on = button.dataset.page === page
    button.classList.toggle('is-selected', on)
    if (on) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })
  viewWorkbench.hidden = page !== 'workbench'
  viewAgents.hidden = page !== 'agents'
  viewObservatory.hidden = page !== 'observatory'
  viewSecrets.hidden = page !== 'secrets'
  viewLogs.hidden = page !== 'logs'
  if (push) {
    const path = page === 'workbench' ? '/' : `/${page}`
    if (window.location.pathname !== path) window.history.pushState(null, '', path)
  }
  if (page === 'agents' && !mountedPages.has('agents')) {
    mountedPages.add('agents')
    mountAgentsPage(viewAgents)
  }
  if (page === 'observatory' && !mountedPages.has('observatory')) {
    mountedPages.add('observatory')
    mountObservatoryPage(viewObservatory)
  }
  if (page === 'secrets' && !mountedPages.has('secrets')) {
    mountedPages.add('secrets')
    mountSecretsPage(viewSecrets)
  }
  if (page === 'logs' && !mountedPages.has('logs')) {
    mountedPages.add('logs')
    mountLogsPage(viewLogs)
  }
}
pageButtons.forEach((button) => button.addEventListener('click', () => selectPage(button.dataset.page)))
window.addEventListener('popstate', () => selectPage(window.location.pathname.replace(/^\//, '') || 'workbench', { push: false }))
selectPage(window.location.pathname.replace(/^\//, '') || 'workbench', { push: false })

async function request(path, options) {
  const response = await fetch(path, options)
  if (response.status === 204) return null

  const result = await response.json()
  if (!response.ok) {
    const error = new Error(result.error || 'The request failed.')
    error.status = response.status
    error.state = result.state
    error.retryAfter = result.retryAfter
    error.busyReasons = result.busyReasons
    throw error
  }
  return result
}

function showStatus(message, isError = false) {
  taskStatus.textContent = message
  taskStatus.classList.toggle('is-error', isError)
}

function renderModelRoster(models) {
  modelRoster.replaceChildren()
  for (const model of models) {
    const item = document.createElement('li')
    item.className = 'model-item'
    const name = document.createElement('strong')
    name.textContent = model.label
    const billing = document.createElement('span')
    if (model.billingCategory) {
      billing.className = `model-billing model-billing-${model.billingCategory}`
      billing.textContent = formatBillingCategory(model.billingCategory)
      billing.title = 'Billing category; rate and reset quotas still apply'
    }
    const state = document.createElement('span')
    const stateName = model.state || model.execution
    state.className = `model-state model-state-${stateName}`
    state.textContent = stateName
    const note = document.createElement('small')
    const selection = model.autoSelect === false ? ' · explicit selection only' : ''
    note.textContent = (model.notes || `${model.provider} · ${model.execution}`) + selection
    item.append(name, ...(model.billingCategory ? [billing] : []), state, note)

    const metaText = formatModelMeta(model)
    if (metaText) {
      const meta = document.createElement('span')
      meta.className = 'model-meta'
      meta.textContent = metaText
      item.append(meta)
    }
    modelRoster.append(item)
  }
}

function populateDraftModels(models) {
  const selected = draftModel.value
  draftModel.replaceChildren(new Option('Auto (local models first)', ''))
  for (const model of models) {
    if (model.callable === false) continue
    const suffix = model.autoSelect === false ? ' — explicit' : ''
    draftModel.append(new Option(`${model.label}${suffix}`, model.id))
  }
  if ([...draftModel.options].some((option) => option.value === selected)) {
    draftModel.value = selected
  }
}

function renderTelemetry(providerData, runsData, handoffsData = []) {
  const providers = Array.isArray(providerData?.providers) ? providerData.providers : []
  const runs = Array.isArray(runsData?.runs) ? runsData.runs : (Array.isArray(runsData) ? runsData : [])
  const handoffs = Array.isArray(handoffsData) ? handoffsData : []

  quotaTelemetryList.replaceChildren()
  if (providers.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'telemetry-item'
    empty.textContent = 'No provider quota data.'
    quotaTelemetryList.append(empty)
  } else {
    for (const provider of providers) {
      const item = document.createElement('li')
      item.className = 'telemetry-item'
      const name = document.createElement('strong')
      name.textContent = provider.provider || provider.id || 'provider'
      const details = document.createElement('span')
      details.className = 'model-meta'
      const parts = []
      if (provider.headroomPercent !== undefined && provider.headroomPercent !== null) {
        parts.push(`${provider.headroomPercent}% headroom`)
      }
      if (provider.windows && typeof provider.windows === 'object') {
        const winKeys = Object.keys(provider.windows)
        if (winKeys.length > 0) parts.push(`windows: ${winKeys.join(', ')}`)
      }
      if (provider.syncAudit?.status) {
        parts.push(`syncAudit: ${provider.syncAudit.status}`)
      }
      details.textContent = parts.length > 0 ? parts.join(' · ') : (provider.ok ? 'ok' : 'unavailable')
      item.append(name, details)
      quotaTelemetryList.append(item)
    }
  }

  swarmTelemetryList.replaceChildren()
  if (runs.length === 0 && handoffs.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'telemetry-item'
    empty.textContent = 'No recent swarm runs.'
    swarmTelemetryList.append(empty)
  } else {
    for (const run of runs.slice(0, 5)) {
      const item = document.createElement('li')
      item.className = 'telemetry-item'
      const name = document.createElement('strong')
      name.textContent = run.id || 'run'
      const details = document.createElement('span')
      details.className = 'model-meta'
      const parts = [run.status || 'unknown']
      if (run.isolateWorktrees || run.worktree) parts.push('worktree')
      if (run.reviewerVerdict?.status) {
        parts.push(`reviewer: ${run.reviewerVerdict.status}`)
      }
      if (run.worktreeMerge?.status) {
        const conflictCount = Array.isArray(run.worktreeMerge.conflicts) ? run.worktreeMerge.conflicts.length : 0
        parts.push(conflictCount > 0 ? `merge: ${run.worktreeMerge.status} (${conflictCount} conflicts)` : `merge: ${run.worktreeMerge.status}`)
      }
      if (run.goal) parts.push(String(run.goal).slice(0, 60))
      details.textContent = parts.join(' · ')
      item.append(name, details)

      if (run.reviewerVerdict?.summary) {
        const verdictNote = document.createElement('p')
        verdictNote.className = 'telemetry-verdict'
        verdictNote.textContent = run.reviewerVerdict.summary
        item.append(verdictNote)
      }

      const diffs = Array.isArray(run.worktreeDiffs) ? run.worktreeDiffs : []
      for (const entry of diffs) {
        const diffKey = `${run.id || 'run'}:${entry.agent || entry.branch || 'diff'}`
        const diffDetails = document.createElement('details')
        diffDetails.className = 'telemetry-diff'
        diffDetails.open = openTelemetryDiffKeys.has(diffKey)
        diffDetails.addEventListener('toggle', () => {
          if (diffDetails.open) openTelemetryDiffKeys.add(diffKey)
          else openTelemetryDiffKeys.delete(diffKey)
        })
        const summary = document.createElement('summary')
        summary.textContent = `Diff: ${entry.agent || 'worker'}${entry.branch ? ` (${entry.branch})` : ''}`
        const pre = document.createElement('pre')
        pre.textContent = entry.diff || ''
        diffDetails.append(summary, pre)
        item.append(diffDetails)
      }

      swarmTelemetryList.append(item)
    }

    for (const handoff of handoffs.slice(0, 5)) {
      const item = document.createElement('li')
      item.className = 'telemetry-item'
      const name = document.createElement('strong')
      name.textContent = `[${handoff.source_agent || 'agy'}] ${handoff.conversation_id || handoff.id}`
      const details = document.createElement('span')
      details.className = 'model-meta'
      const parts = []
      if (handoff.target_repo) parts.push(handoff.target_repo)
      if (handoff.task_id) parts.push(`task #${handoff.task_id}`)
      if (handoff.summary) parts.push(String(handoff.summary).slice(0, 80))
      details.textContent = parts.join(' · ') || 'session handoff'
      item.append(name, details)

      const commits = Array.isArray(handoff.completed_commits) ? handoff.completed_commits : []
      const nextActions = Array.isArray(handoff.next_actions) ? handoff.next_actions : []
      if (commits.length > 0 || nextActions.length > 0) {
        const handoffKey = `handoff:${handoff.id || handoff.conversation_id}`
        const handoffDetails = document.createElement('details')
        handoffDetails.className = 'telemetry-diff'
        handoffDetails.open = openTelemetryDiffKeys.has(handoffKey)
        handoffDetails.addEventListener('toggle', () => {
          if (handoffDetails.open) openTelemetryDiffKeys.add(handoffKey)
          else openTelemetryDiffKeys.delete(handoffKey)
        })
        const summary = document.createElement('summary')
        summary.textContent = `Handoff (${commits.length} commits, ${nextActions.length} next)`
        const pre = document.createElement('pre')
        const lines = []
        if (commits.length > 0) lines.push(`Commits: ${commits.join(', ')}`)
        if (nextActions.length > 0) lines.push(`Next: ${nextActions.join(' | ')}`)
        pre.textContent = lines.join('\n')
        handoffDetails.append(summary, pre)
        item.append(handoffDetails)
      }

      swarmTelemetryList.append(item)
    }
  }

  const hasData = providers.length > 0 || runs.length > 0 || handoffs.length > 0
  telemetryStatus.textContent = hasData
    ? `${providers.length} providers · ${runs.length} runs${handoffs.length > 0 ? ` · ${handoffs.length} handoffs` : ''}`
    : 'Unavailable'
  telemetryStatus.classList.toggle('is-error', !hasData)
}

async function loadTelemetry() {
  if (telemetryInFlight) return
  telemetryInFlight = true
  refreshTelemetryButton.disabled = true
  refreshTelemetryButton.textContent = 'Refreshing…'
  try {
    const [providersResult, runsResult, handoffsResult] = await Promise.allSettled([
      request('/api/models/providers'),
      request('/api/agents/runs?limit=5'),
      request('/api/agents/handoffs?limit=5')
    ])
    const providerData = providersResult.status === 'fulfilled' ? providersResult.value : null
    const runsData = runsResult.status === 'fulfilled' ? runsResult.value : null
    const handoffsData = handoffsResult.status === 'fulfilled' ? handoffsResult.value : []
    renderTelemetry(providerData, runsData, handoffsData)
  } finally {
    telemetryInFlight = false
    refreshTelemetryButton.disabled = false
    refreshTelemetryButton.textContent = 'Refresh'
  }
}

function handleVisibilityChange() {
  if (!document.hidden) {
    void loadTelemetry()
  }
}

function stopTelemetryPolling() {
  if (telemetryPollTimer !== null) {
    clearInterval(telemetryPollTimer)
    telemetryPollTimer = null
  }
  document.removeEventListener('visibilitychange', handleVisibilityChange)
}

function startTelemetryPolling() {
  stopTelemetryPolling()
  document.addEventListener('visibilitychange', handleVisibilityChange)
  telemetryPollTimer = setInterval(() => {
    if (!document.hidden) {
      void loadTelemetry()
    }
  }, 15_000)
}

refreshTelemetryButton.addEventListener('click', () => {
  void loadTelemetry()
})

window.addEventListener('beforeunload', stopTelemetryPolling)

function applyModelFilter() {
  const query = (modelSearch?.value || '').trim().toLowerCase()
  const state = modelStatusFilter?.value || ''
  const filtered = allModels.filter((model) => {
    const modelState = model.state || model.execution
    if (state && modelState !== state) return false
    if (!query) return true
    return [model.label, model.provider, model.notes, model.id].filter(Boolean).join(' ').toLowerCase().includes(query)
  })
  renderModelRoster(filtered)
}

async function loadModels() {
  void loadTelemetry()
  startTelemetryPolling()
  try {
    const models = await request('/api/models')
    allModels = models
    applyModelFilter()
    populateDraftModels(models)
    modelRosterStatus.textContent = `${models.length} registered`
    modelRosterStatus.classList.remove('is-error')
  } catch (error) {
    modelRosterStatus.textContent = `Unavailable: ${error.message}`
    modelRosterStatus.classList.add('is-error')
  }
}

modelSearch?.addEventListener('input', applyModelFilter)
modelStatusFilter?.addEventListener('change', applyModelFilter)
fileSearch?.addEventListener('input', () => renderFiles())

// Global reset from the Swarm Control bar (swarm-panel.js dispatches this).
window.addEventListener('swarm:reset-filters', () => {
  if (modelSearch) modelSearch.value = ''
  if (modelStatusFilter) modelStatusFilter.value = ''
  if (fileSearch) fileSearch.value = ''
  applyModelFilter()
  renderFiles()
})

function addField(form, labelText, name, { value = '', type = 'text', options, wide = false } = {}, container = form) {
  const label = document.createElement('label')
  if (wide) label.className = 'field-wide'
  const caption = document.createElement('span')
  caption.textContent = labelText
  label.append(caption)

  let control
  if (options) {
    control = document.createElement('select')
    for (const [optionValue, optionLabel] of options) {
      const option = document.createElement('option')
      option.value = optionValue
      option.textContent = optionLabel
      control.append(option)
    }
  } else if (type === 'textarea') {
    control = document.createElement('textarea')
    control.rows = 2
    control.maxLength = 2000
  } else {
    control = document.createElement('input')
    control.type = type
    control.maxLength = name === 'title' ? 200 : 80
    control.required = name === 'title' || name === 'project'
  }
  control.name = name
  control.value = value
  label.append(control)
  container.append(label)
  return control
}

function makeButton(text, className, action) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.dataset.action = action
  button.textContent = text
  return button
}

function createEditForm(task) {
  const form = document.createElement('form')
  form.className = 'task-edit-form'
  addField(form, 'Task', 'title', { value: task.title })
  addField(form, 'Project', 'project', { value: task.project })
  addField(form, 'Type', 'task_type', {
    value: task.task_type,
    options: taskTypes.map((type) => [type, type[0].toUpperCase() + type.slice(1)])
  })
  addField(form, 'Priority', 'priority', {
    value: task.priority,
    options: priorities.map((priority) => [priority, priority[0].toUpperCase() + priority.slice(1)])
  })
  addField(form, 'Description', 'description', { value: task.description, type: 'textarea', wide: true })
  addField(form, 'Acceptance criteria', 'acceptance_criteria', {
    value: task.acceptance_criteria,
    type: 'textarea',
    wide: true
  })
  const planning = document.createElement('details')
  planning.className = 'task-planning field-wide'
  const planningSummary = document.createElement('summary')
  planningSummary.textContent = 'Objectives, requirements & context'
  const planningFields = document.createElement('div')
  planningFields.className = 'task-planning-fields'
  planning.append(planningSummary, planningFields)
  form.append(planning)
  for (const [labelText, name] of [
    ['Objectives', 'objectives'],
    ['Requirements', 'requirements'],
    ['Decisions', 'decisions'],
    ['Relevant files', 'relevant_files'],
    ['Important context', 'important_context']
  ]) {
    addField(form, labelText, name, {
      value: task[name] ?? '',
      type: 'textarea',
      wide: true
    }, planningFields)
  }

  const workState = document.createElement('details')
  workState.className = 'task-planning field-wide'
  const workStateSummary = document.createElement('summary')
  workStateSummary.textContent = 'Work state'
  const workStateFields = document.createElement('div')
  workStateFields.className = 'task-planning-fields'
  workState.append(workStateSummary, workStateFields)
  form.append(workState)
  for (const [labelText, name] of [
    ['Work completed', 'work_completed'],
    ['Active work', 'work_active'],
    ['Blocked work', 'work_blocked'],
    ['Next move', 'next_move']
  ]) {
    addField(form, labelText, name, {
      value: task[name] ?? '',
      type: 'textarea',
      wide: true
    }, workStateFields)
  }

  const actions = document.createElement('div')
  actions.className = 'task-actions field-wide'
  const save = document.createElement('button')
  save.type = 'submit'
  save.textContent = 'Save changes'
  actions.append(
    makeButton('Draft with AI', 'secondary-button', 'draft-edit'),
    save,
    makeButton('Cancel', 'secondary-button', 'cancel-edit')
  )
  form.append(actions)
  return form
}

const TASK_CARD_SECTIONS = [
  ['objectives', 'Objectives'],
  ['requirements', 'Requirements'],
  ['decisions', 'Decisions'],
  ['relevant_files', 'Relevant files'],
  ['important_context', 'Important context'],
  ['work_completed', 'Work completed'],
  ['work_active', 'Active work'],
  ['work_blocked', 'Blocked work'],
  ['next_move', 'Next move'],
  ['acceptance_criteria', 'Acceptance criteria']
]

function appendTaskSection(item, label, value) {
  const details = document.createElement('details')
  details.className = 'task-notes'
  const summary = document.createElement('summary')
  summary.textContent = label
  const text = document.createElement('p')
  text.textContent = value
  details.append(summary, text)
  item.append(details)
}

function createTaskItem(task) {
  const item = document.createElement('li')
  item.className = `task-item status-${task.status}`
  item.dataset.taskId = task.id

  const heading = document.createElement('div')
  heading.className = 'task-heading'
  const content = document.createElement('div')
  content.className = 'task-content'
  const title = document.createElement('strong')
  title.textContent = task.title
  if (task.status === 'done') title.className = 'is-completed'
  content.append(title)
  if (task.description) {
    const description = document.createElement('p')
    description.textContent = task.description
    content.append(description)
  }

  const controls = document.createElement('div')
  controls.className = 'task-controls'
  const statusSelect = document.createElement('select')
  statusSelect.className = 'task-status-select'
  statusSelect.setAttribute('aria-label', `Status for ${task.title}`)
  for (const [value, label] of statuses) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    statusSelect.append(option)
  }
  statusSelect.value = task.status
  controls.append(statusSelect)

  const meta = document.createElement('div')
  meta.className = 'task-meta'
  for (const [value, className] of [
    [task.project, 'project-tag'],
    [task.task_type, 'type-tag'],
    [task.priority, `priority-tag priority-${task.priority}`]
  ]) {
    const tag = document.createElement('span')
    tag.className = className
    tag.textContent = value.replace('_', ' ')
    meta.append(tag)
  }

  const timestamps = document.createElement('div')
  timestamps.className = 'task-timestamps'
  if (task.created_at) {
    const created = document.createElement('time')
    created.dateTime = task.created_at
    created.title = task.created_at
    created.textContent = `Created ${formatRelativeTime(task.created_at)}`
    timestamps.append(created)
  }
  if (task.updated_at) {
    const updated = document.createElement('time')
    updated.dateTime = task.updated_at
    updated.title = task.updated_at
    updated.textContent = `Updated ${formatRelativeTime(task.updated_at)}`
    timestamps.append(updated)
  }

  const actions = document.createElement('div')
  actions.className = 'task-actions'
  actions.append(
    makeButton('Inspect history', 'history-task', 'history'),
    makeButton('Edit', 'edit-task', 'edit'),
    makeButton('Delete', 'delete-task', 'delete')
  )

  heading.append(content, controls)
  item.append(heading, meta)
  if (timestamps.childElementCount > 0) item.append(timestamps)
  for (const [field, label] of TASK_CARD_SECTIONS) {
    if (task[field]) appendTaskSection(item, label, task[field])
  }
  item.append(actions)
  return item
}

function renderTaskActivity(task) {
  const details = document.createElement('details')
  details.className = 'task-activity'
  details.open = true

  const summary = document.createElement('summary')
  const count = task.activity?.length ?? 0
  summary.textContent = `History (${count})`
  details.append(summary)

  if (count === 0) {
    const empty = document.createElement('p')
    empty.className = 'activity-empty'
    empty.textContent = 'No recorded activity yet.'
    details.append(empty)
    return details
  }

  const list = document.createElement('ol')
  list.className = 'activity-list'
  for (const event of task.activity) {
    const entry = document.createElement('li')
    const message = document.createElement('span')
    message.className = 'activity-message'
    message.textContent = formatTaskActivity(event)
    const time = document.createElement('time')
    time.dateTime = event.createdAt
    time.title = event.createdAt
    time.textContent = formatRelativeTime(event.createdAt)
    entry.append(message, time)
    list.append(entry)
  }
  details.append(list)
  return details
}

function renderTaskAiRuns(runs) {
  const details = document.createElement('details')
  details.className = 'task-ai-runs'
  details.open = true

  const summary = document.createElement('summary')
  summary.textContent = `AI runs (${runs.length})`
  details.append(summary)

  if (runs.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'ai-run-empty'
    empty.textContent = 'No AI runs linked to this task yet.'
    details.append(empty)
    return details
  }

  const list = document.createElement('ol')
  list.className = 'ai-run-list'
  for (const run of runs) {
    const entry = document.createElement('li')
    entry.className = `ai-run ai-run-${run.state}`
    const message = document.createElement('span')
    message.className = 'ai-run-message'
    message.textContent = formatAiRun(run)
    const time = document.createElement('time')
    if (run.createdAt) {
      const createdAt = new Date(run.createdAt)
      if (!Number.isNaN(createdAt.valueOf())) {
        time.dateTime = createdAt.toISOString()
        time.title = time.dateTime
        time.textContent = formatRelativeTime(run.createdAt)
      }
    }
    entry.append(message, time)
    list.append(entry)
  }
  details.append(list)
  return details
}

function renderTaskHistory(task) {
  const wrapper = document.createElement('div')
  wrapper.className = 'task-history'
  wrapper.append(renderTaskActivity(task))
  wrapper.append(renderTaskAiRuns(task.aiRuns ?? []))
  return wrapper
}

async function refreshTaskHistory(taskId) {
  try {
    const detail = await request(`/api/tasks/${taskId}`)
    if (drawerEl && !drawerEl.hidden && drawerEl.dataset.mode === 'history' && Number(drawerEl.dataset.taskId) === taskId) {
      const task = tasks.find((candidate) => candidate.id === taskId)
      if (task) openTaskHistoryDrawer(task, detail)
      return
    }
    const item = taskList.querySelector(`.task-item[data-task-id="${taskId}"]`)
    if (!item) return
    item.querySelector('.task-history')?.remove()
    item.append(renderTaskHistory(detail))
  } catch {
    // A deleted task or a transient read failure should not replace the
    // draft status with an unrelated history error.
  }
}

function renderTasks() {
  taskList.replaceChildren()
  taskCount.textContent = `${tasks.length} shown`

  if (tasks.length === 0) {
    const emptyState = document.createElement('li')
    emptyState.className = 'empty-state'
    emptyState.textContent = 'No matching tasks. Add development work above or clear the filters.'
    taskList.append(emptyState)
    return
  }

  for (const task of tasks) taskList.append(createTaskItem(task))
}

async function loadProjects() {
  try {
    const projects = await request('/api/projects')
    projectOptions.replaceChildren()
    const filter = filterForm.elements.project
    const selectedProject = filter.value
    filter.replaceChildren(new Option('All projects', ''))

    for (const project of projects) {
      projectOptions.append(new Option(project, project))
      filter.append(new Option(project, project))
    }
    filter.value = selectedProject
  } catch (error) {
    showStatus(`Could not load projects: ${error.message}`, true)
  }
}

async function loadTasks() {
  try {
    const query = buildTaskQuery(new FormData(filterForm))
    tasks = await request(`/api/tasks?${query}`)
    renderTasks()
  } catch (error) {
    showStatus(`Could not load tasks: ${error.message}`, true)
  }
}

function renderFiles() {
  const query = (fileSearch?.value || '').trim().toLowerCase()
  const visible = query
    ? files.filter((file) => [file.path, file.objective].filter(Boolean).join(' ').toLowerCase().includes(query))
    : files
  fileList.replaceChildren()
  fileCount.textContent = `${files.length} tracked`
  if (visible.length === 0) {
    const empty = document.createElement('li')
    empty.className = 'empty-state'
    empty.textContent = files.length === 0
      ? 'No tracked user files yet. Run Scan user files.'
      : 'No user files match the current filter.'
    fileList.append(empty)
    return
  }
  for (const file of visible) {
    const item = document.createElement('li')
    item.className = 'file-item'
    item.dataset.fileId = file.id

    const path = document.createElement('span')
    path.className = 'file-path'
    path.textContent = file.path
    item.append(path)

    const edit = document.createElement('button')
    edit.type = 'button'
    edit.className = 'secondary-button'
    edit.dataset.action = 'edit-file'
    edit.textContent = 'Edit'
    item.append(edit)

    if (file.objective) {
      const objective = document.createElement('p')
      objective.className = 'file-objective'
      objective.textContent = file.objective
      item.append(objective)
    }

    fileList.append(item)
  }
}

async function loadFiles() {
  try {
    files = await request('/api/files')
    renderFiles()
  } catch (error) {
    fileStatus.textContent = `Could not load user files: ${error.message}`
    fileStatus.classList.add('is-error')
  }
}

async function loadFolders() {
  try {
    folders = await request('/api/folders')
    folderList.replaceChildren()
    folderCount.textContent = `${folders.length} tracked`
    if (folders.length === 0) {
      const empty = document.createElement('li')
      empty.className = 'empty-state'
      empty.textContent = 'No tracked folders yet. Run Scan folders.'
      folderList.append(empty)
      return
    }
    for (const folder of folders) {
      const item = document.createElement('li')
      item.className = 'folder-item'
      item.dataset.folderId = folder.id

      const path = document.createElement('span')
      path.className = 'folder-path'
      path.textContent = folder.path
      item.append(path)

      const edit = document.createElement('button')
      edit.type = 'button'
      edit.className = 'secondary-button'
      edit.dataset.action = 'edit-folder'
      edit.textContent = 'Edit'
      item.append(edit)

      if (folder.objective) {
        const objective = document.createElement('p')
        objective.className = 'folder-objective'
        objective.textContent = folder.objective
        item.append(objective)
      }

      folderList.append(item)
    }
  } catch (error) {
    folderStatus.textContent = `Could not load folders: ${error.message}`
    folderStatus.classList.add('is-error')
  }
}

async function loadSatelliteSummary() {
  const status = document.querySelector('#satellite-status')
  const summary = document.querySelector('#satellite-summary')

  try {
    const data = await request('/satellite/summary')
    status.textContent = 'Connected'
    status.classList.remove('is-error')
    summary.textContent = `${data.total} total · ${data.open} open · ${data.completed} completed`
  } catch (error) {
    status.textContent = `Unavailable: ${error.message}`
    status.classList.add('is-error')
    summary.textContent = 'Start the workspace with ./workspace dev to connect the Python service.'
  }
}

taskForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const values = Object.fromEntries(new FormData(taskForm))

  try {
    await request('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    })
    taskForm.reset()
    taskForm.elements.project.value = 'workspace'
    showStatus('Development task added.')
    await Promise.all([loadTasks(), loadProjects(), loadSatelliteSummary()])
    taskForm.elements.title.focus()
  } catch (error) {
    showStatus(`Could not add task: ${error.message}`, true)
  }
})

async function cancelJob(jobId) {
  try {
    await request(`/api/local-ai/jobs/${jobId}`, { method: 'DELETE' })
    return true
  } catch {
    return false
  }
}

async function waitForJob(jobId, signal) {
  let delay = 2000
  while (true) {
    const job = await request(`/api/local-ai/jobs/${jobId}`, { signal })
    if (job.state === 'done') return job.result
    if (job.state === 'cancelled') {
      activeJobId = null
      throw new DOMException('The batch job was cancelled.', 'AbortError')
    }
    if (job.state === 'error') {
      const error = new Error(job.error || 'The batch job failed.')
      error.status = job.status
      error.retryAfter = job.retryAfter
      throw error
    }
    showStatus(formatJobProgress(job))
    await waitForRetry(delay, signal)
    delay = Math.min(10000, Math.round(delay * 1.5))
  }
}

async function draftTaskIntoForm({ form, taskId, button }) {
  if (draftController) {
    draftController.abort()
    return
  }

  const title = form.elements.title.value.trim()
  if (!title) {
    form.elements.title.focus()
    showStatus('Enter a task title before asking the model to draft it.')
    return
  }

  const controller = new AbortController()
  const defaultLabel = button.dataset.defaultLabel ?? button.textContent
  button.dataset.defaultLabel = defaultLabel
  draftController = controller
  button.textContent = 'Cancel draft'
  button.setAttribute('aria-label', 'Cancel the waiting task draft')
  const signal = controller.signal

  try {
    let draft
    while (!signal.aborted) {
      const status = await request('/api/local-ai/status', { signal })
      if (status.models) {
        renderModelRoster(status.models)
        modelRosterStatus.textContent = status.state
        modelRosterStatus.classList.toggle('is-error', status.state === 'unavailable')
      }

      const selectedId = draftModel.value
      const selected = selectedId
        ? status.models?.find((model) => model.id === selectedId)
        : undefined
      if (selectedId && !selected) {
        throw new Error(`The selected model (${selectedId}) is not registered.`)
      }
      const targetState = selected ? selected.state : status.state
      if (targetState === 'unavailable') {
        throw new Error(
          selected?.error || status.error || 'The selected model is unavailable.'
        )
      }

      if (targetState === 'busy') {
        const retryAfter = (selected ? selected.retryAfter : status.retryAfter) ?? 5
        const reasons = selected ? selected.busyReasons : status.busyReasons
        showStatus(formatBusyMessage(reasons, retryAfter))
        await waitForRetry(retryAfter * 1000, signal)
        continue
      }

      const body = buildDraftInput(new FormData(form))
      if (taskId !== undefined) body.task_id = taskId
      if (selectedId) body.model = selectedId
      showStatus(selected ? `Drafting with ${selected.label}…` : 'Local model is idle. Drafting a task brief…')

      try {
        if (selected?.execution === 'batch') {
          const job = await request('/api/local-ai/jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          })
          activeJobId = job.id
          if (signal.aborted) {
            await cancelJob(job.id)
            throw new DOMException('Draft cancelled.', 'AbortError')
          }
          showStatus(`Submitted batch job ${job.id}. Waiting for ${job.model}…`)
          draft = await waitForJob(job.id, signal)
        } else {
          draft = await request('/api/local-ai/refine-task', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal
          })
        }
        break
      } catch (error) {
        if (error.state !== 'busy') throw error
        const retryAfter = error.retryAfter ?? 5
        showStatus(formatBusyMessage(error.busyReasons, retryAfter))
        await waitForRetry(retryAfter * 1000, signal)
      }
    }

    if (draft) {
      form.elements.description.value = draft.description
      form.elements.acceptance_criteria.value = draft.acceptance_criteria
      showStatus(
        taskId === undefined
          ? 'Draft ready. Review it and edit as needed before adding the task.'
          : 'Draft ready. Review it and save the task to keep your edits.'
      )
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      if (activeJobId) {
        const cancelled = await cancelJob(activeJobId)
        showStatus(
          cancelled
            ? `Cancelled batch job ${activeJobId}.`
            : 'Draft cancelled, but the remote job may still finish.'
        )
      } else {
        showStatus('AI draft cancelled.')
      }
    } else {
      showStatus(`Could not draft task: ${error.message}`, true)
    }
  } finally {
    activeJobId = null
    if (taskId !== undefined) await refreshTaskHistory(taskId)
    if (draftController === controller) {
      draftController = null
      button.textContent = defaultLabel
      button.removeAttribute('aria-label')
    }
  }
}

draftTaskButton.addEventListener('click', () => {
  draftTaskIntoForm({ form: taskForm, button: draftTaskButton })
})

filterForm.addEventListener('submit', (event) => {
  event.preventDefault()
  loadTasks()
})

filterForm.addEventListener('change', (event) => {
  if (event.target.name !== 'search') loadTasks()
})

filterForm.elements.search.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    loadTasks()
  }
})

document.querySelector('#clear-filters').addEventListener('click', () => {
  filterForm.reset()
  loadTasks()
})

taskList.addEventListener('change', async (event) => {
  if (!event.target.matches('.task-status-select')) return
  const item = event.target.closest('.task-item')
  const id = Number(item.dataset.taskId)

  try {
    await request(`/api/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: event.target.value })
    })
    showStatus('Task status updated.')
    await Promise.all([loadTasks(), loadSatelliteSummary()])
  } catch (error) {
    showStatus(`Could not update task: ${error.message}`, true)
    await loadTasks()
  }
})

const drawerEl = document.querySelector('#task-detail-drawer')
const drawerBackdrop = document.querySelector('#drawer-backdrop')
const drawerFormRoot = document.querySelector('#drawer-form-root')
const drawerHistoryRoot = document.querySelector('#drawer-history-root')
const drawerMeta = document.querySelector('#drawer-task-meta')
const drawerTitle = document.querySelector('#drawer-task-title')
const drawerProject = document.querySelector('#drawer-task-project')
const drawerStatus = document.querySelector('#drawer-task-status')
const drawerPriority = document.querySelector('#drawer-task-priority')
const closeDrawerBtn = document.querySelector('#close-drawer-btn')

function setDrawerHeader(task) {
  drawerEl.dataset.taskId = String(task.id)
  drawerTitle.textContent = task.title || ''
  drawerProject.textContent = task.project || 'workspace'
  drawerStatus.textContent = String(task.status || 'todo').replace('_', ' ')
  if (drawerPriority) drawerPriority.textContent = task.priority || '—'
}

function openTaskDrawer(task) {
  setDrawerHeader(task)
  drawerEl.dataset.mode = 'edit'
  drawerMeta.hidden = true
  drawerHistoryRoot.hidden = true
  drawerHistoryRoot.replaceChildren()
  drawerFormRoot.hidden = false
  drawerFormRoot.replaceChildren(createEditForm(task))
  drawerEl.hidden = false
  drawerFormRoot.querySelector('.task-edit-form [name="title"]')?.focus()
}

function closeTaskDrawer() {
  drawerEl.hidden = true
  drawerFormRoot.replaceChildren()
  drawerHistoryRoot.replaceChildren()
  delete drawerEl.dataset.taskId
  delete drawerEl.dataset.mode
}

let gitWorktreesCache = null
async function loadGitWorktreeFor(task) {
  if (!task.worktree_path) return null
  try {
    gitWorktreesCache ??= await request('/api/git-worktrees')
    const list = Array.isArray(gitWorktreesCache) ? gitWorktreesCache : []
    return list.find((wt) => (wt.worktreePath || wt.worktree_path) === task.worktree_path) || null
  } catch {
    return null
  }
}

function buildDrawerLogLines(detail) {
  const lines = []
  for (const entry of detail.activity || []) {
    const parts = [entry.createdAt || entry.created_at || '', entry.action || 'activity']
    if (entry.field) parts.push(entry.field)
    if (entry.oldValue !== undefined || entry.newValue !== undefined) parts.push(`${entry.oldValue ?? ''} → ${entry.newValue ?? ''}`)
    lines.push(parts.filter(Boolean).join(' '))
  }
  for (const run of detail.aiRuns || []) {
    const ts = run.startedAt || run.started_at || run.createdAt || run.created_at || ''
    lines.push([ts, `run ${run.id || ''}`, run.state || run.status || '', run.model || run.modelId || ''].filter(Boolean).join(' '))
  }
  return lines
}

function renderTintedDiff(diffText) {
  const pre = document.createElement('pre')
  pre.className = 'worktree-log'
  let additions = 0
  let deletions = 0
  for (const line of String(diffText || '').split('\n')) {
    const span = document.createElement('span')
    if (line.startsWith('+') && !line.startsWith('+++')) { span.className = 'diff-add'; additions++ }
    else if (line.startsWith('-') && !line.startsWith('---')) { span.className = 'diff-del'; deletions++ }
    else if (line.startsWith('@@')) span.className = 'diff-hunk'
    span.textContent = `${line}\n`
    pre.append(span)
  }
  return { pre, additions, deletions }
}

function openTaskHistoryDrawer(task, detail) {
  setDrawerHeader(task)
  drawerEl.dataset.mode = 'history'
  drawerFormRoot.hidden = true
  drawerFormRoot.replaceChildren()
  drawerHistoryRoot.hidden = false
  drawerHistoryRoot.replaceChildren()

  if (task.worktree_path) {
    drawerMeta.textContent = task.worktree_path
    drawerMeta.hidden = false
    loadGitWorktreeFor(task).then((wt) => {
      if (drawerEl.hidden || Number(drawerEl.dataset.taskId) !== task.id) return
      const branch = wt?.branch || '—'
      const sha = String(wt?.headCommit || wt?.head_commit || '').slice(0, 12) || '—'
      drawerMeta.textContent = `${branch} · ${sha} · ${task.worktree_path}`
    })
  } else {
    drawerMeta.hidden = true
  }

  const logLines = buildDrawerLogLines(detail)

  // Tabs: History & Criteria | Diffs | Worktree Logs
  const tabBar = document.createElement('div')
  tabBar.className = 'drawer-tabs'
  tabBar.setAttribute('role', 'tablist')
  tabBar.setAttribute('aria-label', 'Task history sections')
  const panels = {}
  const tabDefs = [
    ['history', 'History & Criteria'],
    ['diffs', 'Diffs'],
    ['logs', 'Worktree Logs']
  ]
  for (const [name, label] of tabDefs) {
    const tab = document.createElement('button')
    tab.type = 'button'
    tab.role = 'tab'
    tab.dataset.dtab = name
    tab.className = name === 'history' ? 'is-selected' : ''
    tab.setAttribute('aria-selected', String(name === 'history'))
    tab.textContent = label
    tabBar.append(tab)
    const panel = document.createElement('div')
    panel.dataset.dpanel = name
    panel.hidden = name !== 'history'
    panels[name] = panel
  }

  // History & Criteria panel: existing history renderer + criteria sections.
  panels.history.append(renderTaskHistory(detail))
  const criteriaWrap = document.createElement('div')
  for (const [key, label] of TASK_CARD_SECTIONS) {
    if (detail[key]) appendTaskSection(criteriaWrap, label, detail[key])
  }
  if (criteriaWrap.children.length > 0) panels.history.append(criteriaWrap)

  // Diffs panel from aiRuns worktreeDiffs.
  let totalAdd = 0
  let totalDel = 0
  const diffEntries = []
  for (const run of detail.aiRuns || []) {
    for (const entry of run.worktreeDiffs || []) {
      diffEntries.push({ run, entry })
    }
  }
  if (diffEntries.length === 0) {
    panels.diffs.append(Object.assign(document.createElement('p'), { className: 'empty-state', textContent: 'No diffs recorded for this task yet.' }))
  }
  for (const { run, entry } of diffEntries) {
    const { pre, additions, deletions } = renderTintedDiff(entry.diff || '')
    totalAdd += additions
    totalDel += deletions
    const summary = document.createElement('div')
    summary.className = 'mono drawer-diff-summary'
    summary.textContent = `run ${run.id || ''} · ${entry.agent || entry.branch || 'diff'} (+${additions} -${deletions})`
    const block = document.createElement('div')
    block.className = 'page-section'
    block.append(summary, pre)
    panels.diffs.append(block)
  }
  tabBar.querySelector('[data-dtab="diffs"]').textContent = `Diffs (+${totalAdd} -${totalDel})`

  // Worktree Logs panel: filterable + copyable live log stream.
  const logSearch = document.createElement('input')
  logSearch.type = 'search'
  logSearch.id = 'drawer-log-search'
  logSearch.placeholder = 'Filter logs…'
  logSearch.setAttribute('aria-label', 'Filter worktree logs')
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'secondary-button'
  copyBtn.textContent = 'Copy logs'
  const logFilterBar = document.createElement('div')
  logFilterBar.className = 'filter-bar'
  logFilterBar.append(logSearch, copyBtn)
  const logPre = document.createElement('pre')
  logPre.className = 'worktree-log'
  panels.logs.append(logFilterBar, logPre)

  function visibleLogLines() {
    const query = logSearch.value.trim().toLowerCase()
    return query ? logLines.filter((line) => line.toLowerCase().includes(query)) : logLines
  }
  function renderLogs() {
    const visible = visibleLogLines()
    logPre.textContent = visible.length > 0 ? visible.join('\n') : 'No log lines match the current filter.'
  }
  function appendLog(line) {
    logLines.push(`${new Date().toISOString()} ${line}`)
    renderLogs()
  }
  logSearch.addEventListener('input', renderLogs)
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(visibleLogLines().join('\n'))
      copyBtn.textContent = 'Copied'
    } catch {
      copyBtn.textContent = 'Copy failed'
    }
    setTimeout(() => { copyBtn.textContent = 'Copy logs' }, 1500)
  }

  function selectDtab(name) {
    tabBar.querySelectorAll('[data-dtab]').forEach((tab) => {
      const on = tab.dataset.dtab === name
      tab.setAttribute('aria-selected', String(on))
      tab.classList.toggle('is-selected', on)
    })
    for (const [panelName, panel] of Object.entries(panels)) {
      panel.hidden = panelName !== name
    }
  }
  tabBar.querySelectorAll('[data-dtab]').forEach((tab) => {
    tab.addEventListener('click', () => selectDtab(tab.dataset.dtab))
  })

  // Sticky retry & recovery footer.
  const footer = document.createElement('div')
  footer.className = 'drawer-footer'
  const overrideLabel = document.createElement('label')
  overrideLabel.textContent = 'Pool override '
  const overrideSelect = document.createElement('select')
  overrideSelect.id = 'drawer-pool-override'
  overrideSelect.setAttribute('aria-label', 'Pool override')
  const defaultOption = document.createElement('option')
  defaultOption.value = ''
  defaultOption.textContent = 'Task default'
  overrideSelect.append(defaultOption)
  for (const model of allModels) {
    const option = document.createElement('option')
    option.value = model.id || ''
    option.textContent = model.label || model.id || ''
    overrideSelect.append(option)
  }
  overrideLabel.append(overrideSelect)
  const overrideName = () => overrideSelect.selectedOptions?.[0]?.textContent || 'Task default'

  const resetBreakerBtn = document.createElement('button')
  resetBreakerBtn.type = 'button'
  resetBreakerBtn.className = 'secondary-button'
  resetBreakerBtn.textContent = 'Reset breaker'
  resetBreakerBtn.onclick = async () => {
    selectDtab('logs')
    const modelId = overrideSelect.value
    if (!modelId) {
      appendLog('reset-breaker: select a pool override first')
      return
    }
    try {
      const result = await request(`/api/models/${encodeURIComponent(modelId)}/reset-breaker`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })
      appendLog(`reset-breaker: cleared ${result.cleared?.length ?? 0} cooldown(s) for ${modelId}`)
    } catch (error) {
      appendLog(`reset-breaker failed: ${error.message}`)
    }
  }

  const preflightBtn = document.createElement('button')
  preflightBtn.type = 'button'
  preflightBtn.className = 'secondary-button'
  preflightBtn.textContent = 'Re-run preflight'
  preflightBtn.onclick = async () => {
    selectDtab('logs')
    try {
      const report = await request('/api/swarm/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: detail.title || task.title || '' })
      })
      const codeCount = report.existingCodeMatches?.length ?? 0
      const historyCount = report.promptHistory?.matches?.length ?? 0
      appendLog(`preflight: ${report.recommendation || 'unknown'} — ${codeCount} code matches, ${historyCount} history matches ($0 tokens)`)
    } catch (error) {
      appendLog(`preflight failed: ${error.message}`)
    }
  }

  const retryBtn = document.createElement('button')
  retryBtn.type = 'button'
  retryBtn.textContent = 'Retry task'
  retryBtn.onclick = async () => {
    selectDtab('logs')
    appendLog(`retry requested (pool override: ${overrideName()})`)
    try {
      await request(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'todo' })
      })
      drawerStatus.textContent = 'todo'
      appendLog(`retry: status reset to todo (was ${detail.status || 'unknown'})`)
      await loadTasks()
    } catch (error) {
      appendLog(`retry failed: ${error.message}`)
    }
  }

  footer.append(overrideLabel, resetBreakerBtn, preflightBtn, retryBtn)
  drawerHistoryRoot.append(tabBar, panels.history, panels.diffs, panels.logs, footer)
  renderLogs()
  drawerEl.hidden = false
}

drawerBackdrop?.addEventListener('click', closeTaskDrawer)
closeDrawerBtn?.addEventListener('click', closeTaskDrawer)
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && drawerEl && !drawerEl.hidden) closeTaskDrawer()
})

// Delegation root is #app so both the task list and the drawer share handlers.
app.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]')
  if (!button) return
  const item = button.closest('.task-item')
  const id = Number(item?.dataset.taskId || drawerEl?.dataset.taskId)
  const task = tasks.find((candidate) => candidate.id === id)

  if (button.dataset.action === 'history') {
    try {
      const detail = await request(`/api/tasks/${id}`)
      if (task) openTaskHistoryDrawer(task, detail)
    } catch (error) {
      showStatus(`Could not load task history: ${error.message}`, true)
    }
    return
  }
  if (button.dataset.action === 'edit') {
    if (task) openTaskDrawer(task)
    return
  }
  if (button.dataset.action === 'draft-edit') {
    const form = button.closest('.task-edit-form')
    if (!form) return
    await draftTaskIntoForm({ form, taskId: id, button })
    return
  }
  if (button.dataset.action === 'cancel-edit') {
    closeTaskDrawer()
    item?.querySelector('.task-edit-form')?.remove()
    return
  }
  if (button.dataset.action !== 'delete') return

  try {
    await request(`/api/tasks/${id}`, { method: 'DELETE' })
    showStatus('Task deleted.')
    await Promise.all([loadTasks(), loadProjects(), loadSatelliteSummary()])
  } catch (error) {
    showStatus(`Could not delete task: ${error.message}`, true)
  }
})

app.addEventListener('submit', async (event) => {
  if (!event.target.matches('.task-edit-form')) return
  event.preventDefault()
  const item = event.target.closest('.task-item')
  const id = Number(item?.dataset.taskId || drawerEl?.dataset.taskId)
  const values = Object.fromEntries(new FormData(event.target))

  try {
    await request(`/api/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    })
    showStatus('Task details saved.')
    closeTaskDrawer()
    await Promise.all([loadTasks(), loadProjects()])
  } catch (error) {
    showStatus(`Could not save task: ${error.message}`, true)
  }
})

loadTasks()
loadProjects()
loadSatelliteSummary()
loadFiles()
loadFolders()
loadModels()

scanFilesButton.addEventListener('click', async () => {
  try {
    const result = await request('/api/files/scan', { method: 'POST' })
    fileStatus.textContent = `Scanned ${result.paths.length} user files (${result.inserted} new, ${result.synced} synced).`
    fileStatus.classList.remove('is-error')
    await loadFiles()
  } catch (error) {
    fileStatus.textContent = `Could not scan user files: ${error.message}`
    fileStatus.classList.add('is-error')
  }
})

function createFileEditForm(file) {
  const form = document.createElement('form')
  form.className = 'file-edit-form'
  for (const [labelText, name] of [
    ['Objective', 'objective'],
    ['Requirements', 'requirements'],
    ['Decisions', 'decisions'],
    ['Relevant files', 'relevant_files'],
    ['Important context', 'important_context']
  ]) {
    addField(form, labelText, name, { value: file[name] ?? '', type: 'textarea', wide: true })
  }
  const actions = document.createElement('div')
  actions.className = 'task-actions field-wide'
  const save = document.createElement('button')
  save.type = 'submit'
  save.textContent = 'Save metadata'
  actions.append(save, makeButton('Cancel', 'secondary-button', 'cancel-file-edit'))
  form.append(actions)
  return form
}

function createFolderEditForm(folder) {
  const form = document.createElement('form')
  form.className = 'folder-edit-form'
  addField(form, 'Objective', 'objective', { value: folder.objective ?? '', type: 'textarea', wide: true })
  const actions = document.createElement('div')
  actions.className = 'task-actions field-wide'
  const save = document.createElement('button')
  save.type = 'submit'
  save.textContent = 'Save objective'
  actions.append(save, makeButton('Cancel', 'secondary-button', 'cancel-folder-edit'))
  form.append(actions)
  return form
}

scanFoldersButton.addEventListener('click', async () => {
  try {
    const result = await request('/api/folders/scan', { method: 'POST' })
    folderStatus.textContent = `Scanned ${result.paths.length} folders (${result.inserted} new).`
    folderStatus.classList.remove('is-error')
    await loadFolders()
  } catch (error) {
    folderStatus.textContent = `Could not scan folders: ${error.message}`
    folderStatus.classList.add('is-error')
  }
})

fileList.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action="edit-file"]')
  if (!button) return
  const item = button.closest('.file-item')
  const id = Number(item.dataset.fileId)
  const file = files.find((candidate) => candidate.id === id)
  item.querySelector('.file-edit-form')?.remove()
  item.append(createFileEditForm(file))
})

fileList.addEventListener('submit', async (event) => {
  if (!event.target.matches('.file-edit-form')) return
  event.preventDefault()
  const item = event.target.closest('.file-item')
  const id = Number(item.dataset.fileId)
  const values = Object.fromEntries(new FormData(event.target))
  try {
    await request(`/api/files/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    })
    fileStatus.textContent = 'File metadata saved.'
    fileStatus.classList.remove('is-error')
    await loadFiles()
  } catch (error) {
    fileStatus.textContent = `Could not save file metadata: ${error.message}`
    fileStatus.classList.add('is-error')
  }
})

fileList.addEventListener('click', (event) => {
  if (!event.target.matches('button[data-action="cancel-file-edit"]')) return
  event.target.closest('.file-edit-form')?.remove()
})

folderList.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action="edit-folder"]')
  if (!button) return
  const item = button.closest('.folder-item')
  const id = Number(item.dataset.folderId)
  const folder = folders.find((candidate) => candidate.id === id)
  item.querySelector('.folder-edit-form')?.remove()
  item.append(createFolderEditForm(folder))
})

folderList.addEventListener('submit', async (event) => {
  if (!event.target.matches('.folder-edit-form')) return
  event.preventDefault()
  const item = event.target.closest('.folder-item')
  const id = Number(item.dataset.folderId)
  const values = Object.fromEntries(new FormData(event.target))
  try {
    await request(`/api/folders/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    })
    folderStatus.textContent = 'Folder objective saved.'
    folderStatus.classList.remove('is-error')
    await loadFolders()
  } catch (error) {
    folderStatus.textContent = `Could not save folder objective: ${error.message}`
    folderStatus.classList.add('is-error')
  }
})

folderList.addEventListener('click', (event) => {
  if (!event.target.matches('button[data-action="cancel-folder-edit"]')) return
  event.target.closest('.folder-edit-form')?.remove()
})

const swarmGuiRoot = document.getElementById('swarm-gui-root')
if (swarmGuiRoot) {
  import('./swarm-panel.js')
    .then(({ mountSwarmPanel }) => mountSwarmPanel(swarmGuiRoot))
    .catch(() => {})
}

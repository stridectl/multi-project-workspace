// Logs page (#460): redacted tick/journal tails from swarm-api.
// Server-side redaction happens in packages/swarm-sdk/src/logs.mjs;
// this page only filters/copies what it receives. Auto-refresh polls
// every 5s but only while the Logs view is visible.

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

const JOURNAL_UNITS = ['swarm-api', 'swarm-overnight', 'mpw-api', 'mpw-python-satellite']

export async function mountLogsPage(container, { fetchImpl = globalThis.fetch } = {}) {
  container.replaceChildren()
  const heading = el('h2', 'page-title', 'Runtime Logs')
  const intro = el('p', 'kpi-sub', 'Server-redacted tails: credentials are masked before they reach this page. Auto-refresh polls every 5s while this view is open.')
  const status = el('p', 'task-status', 'Loading…')

  const sourceSelect = el('select')
  sourceSelect.id = 'logs-source'
  sourceSelect.setAttribute('aria-label', 'Log source')
  const tickOption = el('option', null, 'Tick log (cron.log)')
  tickOption.value = 'tick'
  sourceSelect.append(tickOption)
  for (const unit of JOURNAL_UNITS) {
    const option = el('option', null, `journal · ${unit}`)
    option.value = `journal:${unit}`
    sourceSelect.append(option)
  }

  const linesSelect = el('select')
  linesSelect.id = 'logs-lines'
  linesSelect.setAttribute('aria-label', 'Number of lines')
  for (const n of [50, 100, 250, 500]) {
    const option = el('option', null, `${n} lines`)
    option.value = String(n)
    if (n === 100) option.selected = true
    linesSelect.append(option)
  }

  const search = el('input')
  search.type = 'search'
  search.id = 'logs-search'
  search.placeholder = 'Filter lines…'
  search.setAttribute('aria-label', 'Filter log lines')

  const refreshBtn = el('button', 'secondary-button', 'Refresh')
  refreshBtn.type = 'button'
  const copyBtn = el('button', 'secondary-button', 'Copy logs')
  copyBtn.type = 'button'
  const autoCheckbox = el('input')
  autoCheckbox.type = 'checkbox'
  autoCheckbox.id = 'logs-auto-refresh'
  const autoLabel = el('label', 'checkbox-field', 'Auto-refresh')
  autoLabel.prepend(autoCheckbox)

  const controls = el('div', 'filter-bar')
  controls.append(sourceSelect, linesSelect, search, refreshBtn, copyBtn, autoLabel)

  const pre = el('pre', 'worktree-log')
  pre.id = 'logs-output'
  pre.textContent = 'Loading…'
  container.append(heading, intro, status, controls, pre)

  let allLines = []

  function renderVisible() {
    const query = search.value.trim().toLowerCase()
    const visible = query ? allLines.filter((line) => line.toLowerCase().includes(query)) : allLines
    pre.textContent = visible.length > 0 ? visible.join('\n') : 'No log lines match the current filter.'
    return visible
  }

  async function load() {
    const source = sourceSelect.value
    const lines = linesSelect.value
    const path = source === 'tick'
      ? `/api/swarm/logs/tick?lines=${encodeURIComponent(lines)}`
      : `/api/swarm/logs/journal?unit=${encodeURIComponent(source.slice('journal:'.length))}&lines=${encodeURIComponent(lines)}`
    try {
      const res = await fetchImpl(path)
      const payload = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(payload?.error?.message || payload?.error || `HTTP ${res.status}`)
      const data = payload?.data ?? payload
      allLines = Array.isArray(data.lines) ? data.lines : []
      status.classList.remove('is-error')
      status.textContent = `${allLines.length} lines · ${source === 'tick' ? 'tick log' : source.slice('journal:'.length)}`
      renderVisible()
    } catch (e) {
      status.textContent = `Could not load logs: ${e.message}`
      status.classList.add('is-error')
      pre.textContent = 'Log source unavailable.'
      allLines = []
    }
  }

  refreshBtn.addEventListener('click', load)
  sourceSelect.addEventListener('change', load)
  linesSelect.addEventListener('change', load)
  search.addEventListener('input', renderVisible)
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(renderVisible().join('\n'))
      copyBtn.textContent = 'Copied'
    } catch {
      copyBtn.textContent = 'Copy failed'
    }
    setTimeout(() => { copyBtn.textContent = 'Copy logs' }, 1500)
  }

  setInterval(() => {
    if (autoCheckbox.checked && !container.hidden) void load()
  }, 5000)

  await load()
}

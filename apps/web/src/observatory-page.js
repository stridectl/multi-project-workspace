// Observatory page (#455/#456): fleet observability aggregation from
// /api/swarm/dashboard/state (port of entry dashboard /api/state).
// LEGACY pool badges stay visible per workspace dashboard invariant.
// Filters: alert severity, pool search, cooldown-only; global reset via
// 'swarm:reset-filters' (panel bar).

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function badge(text, kind) {
  return el('span', `badge badge-${kind}`, text)
}

function kpiCard(label, value, sub) {
  const card = el('div', 'kpi-card')
  card.append(
    el('div', 'kpi-label', label),
    el('div', 'kpi-value', value),
    ...(sub ? [el('div', 'kpi-sub', sub)] : [])
  )
  return card
}

export async function mountObservatoryPage(container, { fetchImpl = globalThis.fetch } = {}) {
  container.replaceChildren()
  const heading = el('h2', 'page-title', 'Observatory — fleet state')
  const status = el('p', 'task-status', 'Loading…')
  const body = el('div')
  container.append(heading, status, body)

  let data
  try {
    const res = await fetchImpl('/api/swarm/dashboard/state')
    const payload = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(payload?.error?.message || payload?.error || `HTTP ${res.status}`)
    data = payload?.data ?? payload
  } catch (e) {
    status.textContent = `Could not load observatory: ${e.message}`
    status.classList.add('is-error')
    const retry = el('button', 'secondary-button', 'Retry')
    retry.type = 'button'
    retry.onclick = () => { mountObservatoryPage(container, { fetchImpl }) }
    body.append(retry)
    return
  }

  const pools = Array.isArray(data.pools) ? data.pools : []
  const legacyPools = pools.filter((p) => p.legacy === true)
  const alerts = Array.isArray(data.alerts) ? data.alerts : []
  const registries = data.registries && typeof data.registries === 'object' ? data.registries : {}
  const registryTotal = Object.values(registries).reduce((n, v) => n + (typeof v === 'number' ? v : 0), 0)
  const queueByState = data.queue?.byState && typeof data.queue.byState === 'object' ? data.queue.byState : {}
  const rotation = data.sessionRotation || {}
  const preflight = data.preflightRejections5h || {}

  status.textContent = [
    data.killSwitch ? 'Kill switch: ARMED' : 'Kill switch: clear',
    data.run ? `Run ticks: ${data.run.ticks ?? '—'} · ${data.run.ok ? 'ok' : 'not ok'}` : 'No run report',
    data.lastTick ? `Last tick: ${data.lastTick}` : null
  ].filter(Boolean).join(' · ')

  const kpis = el('div', 'kpi-grid')
  kpis.append(
    kpiCard('Queue by state', Object.entries(queueByState).map(([k, v]) => `${k}: ${v}`).join(' · ') || '—'),
    kpiCard('Pools', `${pools.length}`, legacyPools.length ? `${legacyPools.length} LEGACY (non-canonical)` : 'all canonical'),
    kpiCard('Registries', `${registryTotal}`, Object.entries(registries).slice(0, 4).map(([k, v]) => `${k} ${v}`).join(' · ')),
    kpiCard('Wishlists / Todos', `${(data.wishlists || []).length} / ${(data.todos || []).length}`),
    kpiCard('Preflight rejections (5h)', `${preflight.total ?? 0}`, Object.entries(preflight.byReason || {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || undefined),
    kpiCard('Session rotation', rotation.rotateRecommended ? 'ROTATE' : 'ok', rotation.reasons?.length ? rotation.reasons.join(', ') : undefined),
    kpiCard('Alerts', `${alerts.length}`, alerts.length ? alerts[0].text : 'none')
  )
  body.append(kpis)

  // --- Alert severity filter ---
  const severity = el('select')
  severity.id = 'obs-severity-filter'
  severity.setAttribute('aria-label', 'Filter alerts by severity')
  for (const [value, label] of [['', 'All severities'], ['critical', 'critical'], ['warn', 'warn'], ['info', 'info']]) {
    const option = el('option', null, label)
    option.value = value
    severity.append(option)
  }
  const alertSection = el('div', 'page-section')
  alertSection.append(el('h3', null, 'Alerts'))
  const alertFilterBar = el('div', 'filter-bar')
  alertFilterBar.append(severity)
  const alertList = el('ul', 'model-list')
  const alertEmpty = el('p', 'empty-state', 'No alerts match the current filters.')
  alertEmpty.hidden = true
  alertSection.append(alertFilterBar, alertList, alertEmpty)

  function renderAlerts() {
    const level = severity.value
    const visible = alerts.filter((a) => !level || a.level === level)
    alertList.replaceChildren()
    for (const a of visible) {
      const item = el('li', 'model-item')
      const kind = a.level === 'critical' ? 'error' : a.level === 'warn' ? 'warn' : 'dim'
      item.append(badge(a.level || 'info', kind), el('span', null, a.text || ''))
      alertList.append(item)
    }
    alertEmpty.hidden = visible.length > 0
    alertSection.hidden = alerts.length === 0
  }
  severity.addEventListener('change', renderAlerts)

  // --- Pool search + cooldown-only filter ---
  const poolSearch = el('input')
  poolSearch.type = 'search'
  poolSearch.id = 'obs-pool-search'
  poolSearch.placeholder = 'Search pools…'
  poolSearch.setAttribute('aria-label', 'Search pools')
  const cooldownOnly = el('input')
  cooldownOnly.type = 'checkbox'
  cooldownOnly.id = 'obs-cooldown-only'
  const cooldownLabel = el('label', 'checkbox-field', 'Cooldown only')
  cooldownLabel.prepend(cooldownOnly)
  const poolFilterBar = el('div', 'filter-bar')
  poolFilterBar.append(poolSearch, cooldownLabel)

  const poolSection = el('div', 'page-section')
  poolSection.append(el('h3', null, `Pools (${pools.length})`))
  const poolWrap = el('div', 'table-wrap')
  const table = el('table', 'data-table')
  const thead = el('thead')
  const headRow = el('tr')
  for (const label of ['Pool', 'Outcomes ok/fail/timeout', 'Quota remaining', 'Cooldowns', 'Updated']) {
    headRow.append(el('th', null, label))
  }
  thead.append(headRow)
  const tbody = el('tbody')
  const poolEmpty = el('p', 'empty-state', 'No pools match the current filters.')
  poolEmpty.hidden = true
  table.append(thead, tbody)
  poolWrap.append(table)
  poolSection.append(poolFilterBar, poolWrap, poolEmpty)

  function renderPools() {
    const query = poolSearch.value.trim().toLowerCase()
    const visible = pools.filter((pool) => {
      if (cooldownOnly.checked && (pool.cooldowns || []).length === 0) return false
      if (!query) return true
      return String(pool.pool || '').toLowerCase().includes(query)
    })
    tbody.replaceChildren()
    for (const pool of visible) {
      const row = el('tr')
      const nameCell = el('td', 'mono', pool.pool || '—')
      if (pool.legacy === true) nameCell.append(' ', badge('LEGACY', 'legacy'))
      row.append(nameCell)
      row.append(el('td', 'mono', `${pool.ok ?? 0}/${pool.fail ?? 0}/${pool.timeouts ?? 0}`))
      const quota = pool.quota?.remaining_pct
      row.append(el('td', 'mono', typeof quota === 'number' ? `${Math.round(quota)}%` : '—'))
      row.append(el('td', 'mono', (pool.cooldowns || []).map((c) => `${c.key} → ${c.until}`).join(', ') || '—'))
      row.append(el('td', 'mono', pool.updatedAt || '—'))
      tbody.append(row)
    }
    poolEmpty.hidden = visible.length > 0
  }
  poolSearch.addEventListener('input', renderPools)
  cooldownOnly.addEventListener('change', renderPools)

  if (alerts.length > 0) body.append(alertSection)
  if (pools.length > 0) body.append(poolSection)

  const registryEntries = Object.entries(registries)
  if (registryEntries.length > 0) {
    const regSection = el('div', 'page-section')
    regSection.append(el('h3', null, 'Registries'))
    const list = el('ul', 'model-list')
    for (const [name, count] of registryEntries) {
      const item = el('li', 'model-item')
      item.append(el('strong', null, name), el('small', 'mono', `${count} files`))
      list.append(item)
    }
    regSection.append(list)
    body.append(regSection)
  }

  window.addEventListener('swarm:reset-filters', () => {
    if (!container.isConnected) return
    severity.value = ''
    poolSearch.value = ''
    cooldownOnly.checked = false
    renderAlerts()
    renderPools()
  })

  renderAlerts()
  renderPools()
}

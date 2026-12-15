// Agents page (#455/#456): co-cli dispatch-scored pool status via the
// swarm-api read-only /co-cli proxy. Filters: pool search/state/Hide LEGACY,
// tick keyword/action; global reset via 'swarm:reset-filters' (panel bar).

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function badge(text, kind) {
  return el('span', `badge badge-${kind}`, text)
}

function pct(ratio) {
  if (typeof ratio !== 'number' || Number.isNaN(ratio)) return '—'
  return `${Math.round(ratio * 100)}%`
}

function poolStateMatches(pool, state) {
  if (!state) return true
  if (state === 'dispatchable') return pool.dispatchable === true
  if (state === 'available') return pool.available === true && pool.dispatchable !== true
  if (state === 'unavailable') return pool.available !== true && pool.dispatchable !== true
  if (state === 'stale_quota') return pool.quota_observation === 'stale_quota'
  return true
}

export async function mountAgentsPage(container, { fetchImpl = globalThis.fetch } = {}) {
  container.replaceChildren()
  const heading = el('h2', 'page-title', 'Agents — co-cli pool status')
  const status = el('p', 'task-status', 'Loading…')
  const body = el('div')
  container.append(heading, status, body)

  let data
  try {
    const res = await fetchImpl('/co-cli/api/agents/status')
    data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  } catch (e) {
    status.textContent = `Could not load agents: ${e.message}`
    status.classList.add('is-error')
    const retry = el('button', 'secondary-button', 'Retry')
    retry.type = 'button'
    retry.onclick = () => { mountAgentsPage(container, { fetchImpl }) }
    body.append(retry)
    return
  }

  const pools = Array.isArray(data?.pools?.pools) ? data.pools.pools : []
  const meta = data?.pools || {}
  status.textContent = [
    meta.kill_switch_active ? 'Kill switch: ARMED' : 'Kill switch: clear',
    typeof meta.hours_until_midnight === 'number' ? `${meta.hours_until_midnight.toFixed(2)}h to midnight` : null,
    typeof meta.ledger_ticks === 'number' ? `${meta.ledger_ticks} ledger ticks` : null,
    `${pools.length} pools`
  ].filter(Boolean).join(' · ')

  if (pools.length === 0) {
    body.append(el('p', 'empty-state', 'No pools reported by co-cli.'))
    return
  }

  // --- Pool filters + card grid ---
  const poolSearch = el('input')
  poolSearch.type = 'search'
  poolSearch.id = 'pool-search'
  poolSearch.placeholder = 'Search pools…'
  poolSearch.setAttribute('aria-label', 'Search pools')

  const poolState = el('select')
  poolState.id = 'pool-state-filter'
  poolState.setAttribute('aria-label', 'Filter pools by state')
  for (const [value, label] of [['', 'All states'], ['dispatchable', 'dispatchable'], ['available', 'available'], ['stale_quota', 'stale_quota'], ['unavailable', 'unavailable']]) {
    const option = el('option', null, label)
    option.value = value
    poolState.append(option)
  }

  const hideLegacy = el('input')
  hideLegacy.type = 'checkbox'
  hideLegacy.id = 'pool-hide-legacy'
  const hideLegacyLabel = el('label', 'checkbox-field', 'Hide LEGACY')
  hideLegacyLabel.prepend(hideLegacy)

  const poolFilterBar = el('div', 'filter-bar')
  poolFilterBar.append(poolSearch, poolState, hideLegacyLabel)

  const poolGrid = el('div', 'pool-grid')
  const poolEmpty = el('p', 'empty-state', 'No pools match the current filters.')
  poolEmpty.hidden = true

  function renderPools() {
    const query = poolSearch.value.trim().toLowerCase()
    const state = poolState.value
    const visible = [...pools]
      .filter((pool) => poolStateMatches(pool, state))
      .filter((pool) => !hideLegacy.checked || pool.legacy !== true)
      .filter((pool) => !query || [pool.pool, pool.tier, pool.agent].filter(Boolean).join(' ').toLowerCase().includes(query))
      .sort((a, b) =>
        Number(b.dispatchable === true) - Number(a.dispatchable === true) ||
        String(a.pool).localeCompare(String(b.pool)))
    poolGrid.replaceChildren()
    for (const pool of visible) {
      const card = el('div', 'pool-card')
      const head = el('div', 'pool-card-head')
      const title = el('strong', null, pool.pool || '—')
      if (pool.legacy === true) title.append(' ', badge('LEGACY', 'legacy'))
      if (Array.isArray(pool.aliases) && pool.aliases.length > 0) {
        title.append(' ', badge(`alias ${pool.aliases.join(', ')}`, 'dim'))
      }
      head.append(title)
      if (pool.dispatchable === true) head.append(badge('dispatchable', 'ok'))
      else if (pool.available === true) head.append(badge('available', 'warn'))
      else head.append(badge('unavailable', 'error'))
      const cardMeta = el('div', 'pool-card-meta mono')
      const metaParts = [
        pool.tier,
        typeof pool.reliability === 'number' ? `rel ${pool.reliability.toFixed(2)}` : null,
        `remaining ${pct(pool.remaining_ratio)}`,
        typeof pool.burn_deficit === 'number' ? `burn ${pool.burn_deficit.toFixed(2)}` : null,
        typeof pool.effective_perf_per_quota === 'number' ? `perf ${Math.round(pool.effective_perf_per_quota)}` : null,
        typeof pool.reset_in_hours === 'number' ? `reset ${pool.reset_in_hours.toFixed(1)}h` : null,
        typeof pool.used_5h === 'number' ? `used5h ${pool.used_5h}` : null
      ].filter(Boolean)
      for (const part of metaParts) cardMeta.append(el('span', null, part))
      card.append(head, cardMeta)
      if (pool.availability_reason) card.append(el('div', 'kpi-sub', pool.availability_reason))
      poolGrid.append(card)
    }
    poolEmpty.hidden = visible.length > 0
  }
  poolSearch.addEventListener('input', renderPools)
  poolState.addEventListener('change', renderPools)
  hideLegacy.addEventListener('change', renderPools)

  // --- Recent ticks filters ---
  const ticks = Array.isArray(data?.recent_ticks) ? data.recent_ticks : []
  const tickSection = el('div', 'page-section')
  tickSection.append(el('h3', null, `Recent Ticks (${ticks.length})`))
  const tickSearch = el('input')
  tickSearch.type = 'search'
  tickSearch.id = 'tick-search'
  tickSearch.placeholder = 'Filter ticks…'
  tickSearch.setAttribute('aria-label', 'Filter ticks by keyword')
  const tickOutcome = el('select')
  tickOutcome.id = 'tick-outcome-filter'
  tickOutcome.setAttribute('aria-label', 'Filter ticks by action')
  const allOption = el('option', null, 'All actions')
  allOption.value = ''
  tickOutcome.append(allOption)
  for (const job of [...new Set(ticks.map((t) => t.job).filter(Boolean))].sort()) {
    const option = el('option', null, job)
    option.value = job
    tickOutcome.append(option)
  }
  const tickFilterBar = el('div', 'filter-bar')
  tickFilterBar.append(tickSearch, tickOutcome)
  const tickList = el('ul', 'model-list')
  const tickEmpty = el('p', 'empty-state', 'No ticks match the current filters.')
  tickEmpty.hidden = true
  tickSection.append(tickFilterBar, tickList, tickEmpty)

  function renderTicks() {
    const query = tickSearch.value.trim().toLowerCase()
    const action = tickOutcome.value
    const visible = ticks.filter((t) => {
      if (action && t.job !== action) return false
      if (!query) return true
      return [t.pool, t.model, t.job, t.agent, t.role, t.tier].filter(Boolean).join(' ').toLowerCase().includes(query)
    })
    tickList.replaceChildren()
    for (const t of visible.slice(0, 10)) {
      const parts = [t.pool, t.model, t.job, t.tier].filter(Boolean)
      const item = el('li', 'model-item')
      item.append(el('strong', null, parts.join(' · ') || 'tick'), el('small', 'mono', t.timestamp || ''))
      tickList.append(item)
    }
    tickEmpty.hidden = visible.length > 0
  }
  tickSearch.addEventListener('input', renderTicks)
  tickOutcome.addEventListener('change', renderTicks)

  body.append(poolFilterBar, poolGrid, poolEmpty)
  if (ticks.length > 0) body.append(tickSection)

  const rings = Array.isArray(data?.rings) ? data.rings : []
  if (rings.length > 0) {
    const ringSection = el('div', 'page-section')
    ringSection.append(el('h3', null, 'Rings'))
    const list = el('ul', 'model-list')
    for (const r of rings) {
      const item = el('li', 'model-item')
      const title = [r.ring_id, r.active ? 'active' : 'inactive'].filter(Boolean).join(' · ')
      item.append(el('strong', null, title), el('small', null, (r.agents || []).join(', ')))
      list.append(item)
    }
    ringSection.append(list)
    body.append(ringSection)
  }

  window.addEventListener('swarm:reset-filters', () => {
    if (!container.isConnected) return
    poolSearch.value = ''
    poolState.value = ''
    hideLegacy.checked = false
    tickSearch.value = ''
    tickOutcome.value = ''
    renderPools()
    renderTicks()
  })

  renderPools()
  renderTicks()
}

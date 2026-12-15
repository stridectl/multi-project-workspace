// Agents page (#455): co-cli dispatch-scored pool status via the
// swarm-api read-only /co-cli proxy (see packages/swarm-sdk server).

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

  const sorted = [...pools].sort((a, b) =>
    Number(b.dispatchable === true) - Number(a.dispatchable === true) ||
    String(a.pool).localeCompare(String(b.pool)))

  const wrap = el('div', 'table-wrap')
  const table = el('table', 'data-table')
  const thead = el('thead')
  const headRow = el('tr')
  for (const label of ['Pool', 'Tier', 'State', 'Reliability', 'Remaining', 'Burn deficit', 'Perf/quota', 'Reset', 'Used 5h']) {
    headRow.append(el('th', null, label))
  }
  thead.append(headRow)
  const tbody = el('tbody')
  for (const pool of sorted) {
    const row = el('tr')
    const nameCell = el('td', 'mono', pool.pool || '—')
    if (pool.legacy === true) nameCell.append(' ', badge('LEGACY', 'legacy'))
    row.append(nameCell)
    row.append(el('td', null, pool.tier || '—'))
    const stateCell = el('td')
    if (pool.dispatchable === true) stateCell.append(badge('dispatchable', 'ok'))
    else if (pool.available === true) stateCell.append(badge('available', 'warn'))
    else stateCell.append(badge('unavailable', 'error'))
    if (pool.availability_reason) stateCell.append(el('div', 'kpi-sub', pool.availability_reason))
    row.append(stateCell)
    row.append(el('td', 'mono', typeof pool.reliability === 'number' ? pool.reliability.toFixed(2) : '—'))
    row.append(el('td', 'mono', pct(pool.remaining_ratio)))
    row.append(el('td', 'mono', typeof pool.burn_deficit === 'number' ? pool.burn_deficit.toFixed(2) : '—'))
    row.append(el('td', 'mono', typeof pool.effective_perf_per_quota === 'number' ? String(Math.round(pool.effective_perf_per_quota)) : '—'))
    row.append(el('td', 'mono', typeof pool.reset_in_hours === 'number' ? `${pool.reset_in_hours.toFixed(1)}h` : '—'))
    row.append(el('td', 'mono', typeof pool.used_5h === 'number' ? String(pool.used_5h) : '—'))
    tbody.append(row)
  }
  table.append(thead, tbody)
  wrap.append(table)
  body.append(wrap)

  const ticks = Array.isArray(data?.recent_ticks) ? data.recent_ticks : []
  if (ticks.length > 0) {
    const tickSection = el('div', 'page-section')
    tickSection.append(el('h3', null, `Recent ticks (${ticks.length})`))
    const list = el('ul', 'model-list')
    for (const t of ticks.slice(0, 10)) {
      const parts = [t.pool, t.model, t.job, t.tier].filter(Boolean)
      const item = el('li', 'model-item')
      item.append(el('strong', null, parts.join(' · ') || 'tick'), el('small', 'mono', t.timestamp || ''))
      list.append(item)
    }
    tickSection.append(list)
    body.append(tickSection)
  }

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
}

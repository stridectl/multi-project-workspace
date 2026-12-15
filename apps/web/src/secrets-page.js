// Secrets page (#459): governed .env inventory/import/export preview.
// Values are NEVER fetched or rendered: the backend returns key names,
// lengths, and short fingerprints only. Import writes go through the
// swarm-api atomic merge (backup + audit, values never echoed).

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

export async function mountSecretsPage(container, { fetchImpl = globalThis.fetch } = {}) {
  container.replaceChildren()
  const heading = el('h2', 'page-title', 'Environment & Secrets')
  const intro = el('p', 'kpi-sub', 'Masked inventory only — secret values are never sent to this page. Imports merge atomically with a timestamped backup and an audit line (key names only).')
  const status = el('p', 'task-status', 'Loading…')
  const body = el('div')
  container.append(heading, intro, status, body)

  async function api(path, options) {
    const res = await fetchImpl(path, options)
    const payload = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(payload?.error?.message || payload?.error || `HTTP ${res.status}`)
    return payload?.data ?? payload
  }

  let scopes
  try {
    scopes = await api('/api/swarm/env-files')
    if (!Array.isArray(scopes) || scopes.length === 0) throw new Error('no env scopes reported')
  } catch (e) {
    status.textContent = `Could not load env scopes: ${e.message}`
    status.classList.add('is-error')
    const retry = el('button', 'secondary-button', 'Retry')
    retry.type = 'button'
    retry.onclick = () => { mountSecretsPage(container, { fetchImpl }) }
    body.append(retry)
    return
  }

  const scopeSelect = el('select')
  scopeSelect.id = 'env-scope-select'
  scopeSelect.setAttribute('aria-label', 'Env file scope')
  for (const entry of scopes) {
    const option = el('option', null, entry.scope)
    option.value = entry.scope
    scopeSelect.append(option)
  }
  const scopeBar = el('div', 'filter-bar')
  scopeBar.append(el('label', null, 'Scope '), scopeSelect)
  body.append(scopeBar)

  const keysWrap = el('div', 'table-wrap')
  const exportArea = el('textarea')
  exportArea.className = 'env-textarea'
  exportArea.id = 'env-export-output'
  exportArea.readOnly = true
  exportArea.setAttribute('aria-label', 'Masked export preview')

  async function loadScope() {
    const scope = scopeSelect.value
    status.textContent = 'Loading…'
    status.classList.remove('is-error')
    try {
      const file = await api(`/api/swarm/env-files/${encodeURIComponent(scope)}`)
      keysWrap.replaceChildren()
      if (!file.exists || file.keys.length === 0) {
        keysWrap.append(el('p', 'empty-state', file.exists ? 'No keys in this file yet.' : 'No .env file for this scope yet — import creates it.'))
        exportArea.value = ''
        status.textContent = file.exists ? `${scope}: 0 keys` : `${scope}: file does not exist yet`
        return
      }
      const table = el('table', 'data-table')
      const thead = el('thead')
      const headRow = el('tr')
      for (const label of ['Key', 'Value', 'Length', 'Fingerprint']) headRow.append(el('th', null, label))
      thead.append(headRow)
      const tbody = el('tbody')
      for (const entry of file.keys) {
        const row = el('tr')
        row.append(
          el('td', 'mono', entry.key),
          el('td', 'mono', entry.masked),
          el('td', 'mono', String(entry.length)),
          el('td', 'mono', entry.fingerprint)
        )
        tbody.append(row)
      }
      table.append(thead, tbody)
      keysWrap.append(table)
      exportArea.value = file.keys.map((entry) => `${entry.key}=${entry.masked}`).join('\n')
      status.textContent = `${scope}: ${file.keys.length} keys (masked)`
    } catch (e) {
      status.textContent = `Could not load ${scope}: ${e.message}`
      status.classList.add('is-error')
    }
  }
  scopeSelect.addEventListener('change', loadScope)

  // Import panel.
  const importSection = el('div', 'page-section')
  importSection.append(el('h3', null, 'Import'))
  const importArea = el('textarea')
  importArea.className = 'env-textarea'
  importArea.id = 'env-import-textarea'
  importArea.placeholder = 'Paste KEY=VALUE lines…'
  importArea.setAttribute('aria-label', 'Import KEY=VALUE content')
  const maskCheckbox = el('input')
  maskCheckbox.type = 'checkbox'
  maskCheckbox.id = 'env-import-mask'
  const maskLabel = el('label', 'checkbox-field', 'Mask pasted secrets')
  maskLabel.prepend(maskCheckbox)
  maskCheckbox.addEventListener('change', () => {
    importArea.style.setProperty('-webkit-text-security', maskCheckbox.checked ? 'discard' : 'none')
  })
  const importBtn = el('button', null, 'Import')
  importBtn.type = 'button'
  importBtn.id = 'env-import-submit-btn'
  const importStatus = el('p', 'task-status')
  importBtn.onclick = async () => {
    const content = importArea.value
    if (!content.trim()) {
      importStatus.textContent = 'Nothing to import — paste KEY=VALUE lines first.'
      importStatus.classList.add('is-error')
      return
    }
    importBtn.disabled = true
    try {
      const result = await api(`/api/swarm/env-files/${encodeURIComponent(scopeSelect.value)}/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
      })
      importArea.value = ''
      importStatus.textContent = `Imported ${result.written.length} keys (${result.replaced.length} replaced, ${result.added.length} added)${result.backup ? `; backup ${result.backup}` : ''}.`
      importStatus.classList.remove('is-error')
      await loadScope()
    } catch (e) {
      importStatus.textContent = `Import failed: ${e.message}`
      importStatus.classList.add('is-error')
    } finally {
      importBtn.disabled = false
    }
  }
  const importBar = el('div', 'filter-bar')
  importBar.append(maskLabel, importBtn)
  importSection.append(importArea, importBar, importStatus)

  // Export preview panel (masked template; copy copies the mask, never values).
  const exportSection = el('div', 'page-section')
  exportSection.append(el('h3', null, 'Export preview (masked)'))
  const copyBtn = el('button', 'secondary-button', 'Copy masked template')
  copyBtn.type = 'button'
  copyBtn.id = 'env-export-copy-btn'
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(exportArea.value)
      copyBtn.textContent = 'Copied'
    } catch {
      copyBtn.textContent = 'Copy failed'
    }
    setTimeout(() => { copyBtn.textContent = 'Copy masked template' }, 1500)
  }
  const exportBar = el('div', 'filter-bar')
  exportBar.append(copyBtn)
  exportSection.append(exportArea, exportBar)

  body.append(keysWrap, importSection, exportSection)
  await loadScope()
}

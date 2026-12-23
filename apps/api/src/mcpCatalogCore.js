// Objective: Pure MCP catalog normalization - server and resource entries from opencode API bodies.
// Requirements: Zero host I/O. API response bodies are values; the adapter owns the subprocess calls.
// Relevant Files: apps/api/src/mcpDiscovery.js (adapter), apps/api/src/mcpCatalogCore.js
// Important Context: Extracted from the user file mcpDiscovery.js without behavior change.

function normalizeServer(entry) {
  if (!entry || typeof entry !== 'object') return null
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!name) return null
  const status = entry.status ?? {}
  return {
    name,
    title: typeof entry.title === 'string' ? entry.title : '',
    integrationId: typeof entry.integrationID === 'string' ? entry.integrationID : '',
    status: typeof status.status === 'string' ? status.status : '',
    ...(typeof status.error === 'string' && status.error ? { statusError: status.error } : {})
  }
}

function normalizeResource(entry, { isTemplate }) {
  if (!entry || typeof entry !== 'object') return null
  const server = typeof entry.server === 'string' ? entry.server.trim() : ''
  const rawUri = isTemplate ? entry.uriTemplate : entry.uri
  const uri = typeof rawUri === 'string' ? rawUri.trim() : ''
  if (!server || !uri) return null
  return {
    server,
    uri,
    name: typeof entry.name === 'string' ? entry.name : '',
    description: typeof entry.description === 'string' ? entry.description : '',
    mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : '',
    isTemplate
  }
}

/**
 * List the MCP servers and resources the local opencode CLI can see. Both
 * API reads run concurrently in bounded subprocesses and the result always
 * resolves: a missing or failing CLI reports ok:false instead of taking the
 * API down with it. cwd matters - the CLI scopes its answer to that
 * directory, so callers pass the repository root to see project-configured
 * servers.
 */


/**
 * Normalize the two API bodies into catalog entries. Servers without a name
 * and resources without a server/uri are dropped; templates map onto the
 * resource shape with isTemplate set.
 */
export function normalizeMcpCatalog(serversBody, catalogBody) {
  const rawServers = Array.isArray(serversBody?.data) ? serversBody.data : []
  const catalog = catalogBody?.data ?? {}
  const rawResources = Array.isArray(catalog.resources) ? catalog.resources : []
  const rawTemplates = Array.isArray(catalog.templates) ? catalog.templates : []
  const servers = rawServers.map(normalizeServer).filter(Boolean)
  const resources = [
    ...rawResources.map((entry) => normalizeResource(entry, { isTemplate: false })),
    ...rawTemplates.map((entry) => normalizeResource(entry, { isTemplate: true }))
  ].filter(Boolean)
  return { servers, resources }
}

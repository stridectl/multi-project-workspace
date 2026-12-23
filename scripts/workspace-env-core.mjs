// Objective: Pure workspace-env algebra - secret classification, python version compatibility and status formatting.
// Requirements: Zero host I/O. Version strings and snapshots are values; the adapter owns files, probes and the environment.
// Relevant Files: scripts/workspace-env.mjs (adapter), scripts/workspace-env-core.mjs
// Important Context: Extracted from the user file workspace-env.mjs without behavior change.

export function isPythonVersionCompatible(versionText) {
  const match = String(versionText || '').match(/Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 3 || (major === 3 && minor >= 12)
}

export function formatEnvStatus(snapshot) {
  const lines = []
  lines.push(`Active profile: ${snapshot.activeProfile}${snapshot.description ? ` — ${snapshot.description}` : ''}`)
  const enabledPlugins = snapshot.agy.plugins.filter((p) => p.enabled).map((p) => p.name)
  lines.push(`AGY plugins (${snapshot.agy.pluginSource}): ${enabledPlugins.length ? enabledPlugins.join(', ') : 'none'}`)
  lines.push(`AGY pools: ${snapshot.agy.preferredPools.join(', ')} | [CONSERVE]: ${snapshot.agy.conserveModels.join(', ')}`)
  lines.push(`Python satellite venv: ${snapshot.python.exists ? `${snapshot.python.version || 'found'} (${snapshot.python.path})` : `missing (${snapshot.python.path})`}`)
  lines.push(`Readiness: execution=${snapshot.executionReady ? 'ready' : 'blocked'}, tooling=${snapshot.toolingReady ? 'ready' : 'incomplete'}`)
  lines.push(`Local inference: ${snapshot.localInference.status}`)
  if (snapshot.env.required.length > 0) {
    lines.push(`Required env: ${snapshot.env.required.map((e) => `${e.key}=${e.present ? 'set' : 'MISSING'}`).join(', ')}`)
  }
  if (snapshot.issues.length > 0) {
    lines.push(`Issues: ${snapshot.issues.join('; ')}`)
  }
  return lines.join('\n')
}

export function isSecretKey(key) {
  return /(KEY|TOKEN|SECRET|PASSWORD)/.test(key)
}

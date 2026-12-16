import { existsSync } from 'node:fs'
import { homeDirFor, pathModuleFor } from '../shared.js'
import { createCliManifest, createEmptyLocations, inspectLocation } from './shared.js'

export function discoverCodexLocations({
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  version = null,
  observedAt = new Date().toISOString(),
  fileExists,
  canRead,
  canWrite
} = {}) {
  const p = pathModuleFor(platform)
  const home = homeDirFor(env, platform)
  const codexRoot = env.CODEX_HOME || p.join(home, '.codex')
  const check = (spec) => inspectLocation({ ...spec, fileExists, canRead, canWrite })

  const locations = createEmptyLocations()
  locations.config.push(check({ path: codexRoot, kind: 'config', scope: 'user' }))
  // Honesty (D3): a workspace `.codex` dir without `config.toml` is a docs
  // profile dir (the Codex binary reads only CODEX_HOME), not a config
  // location — reporting it as kind 'config' produced false "verified".
  // The manifest schema has no 'docs' kind, so it lands in artifacts.
  const workspaceCodex = p.join(cwd, '.codex')
  let workspaceHasConfig = false
  try {
    const probe = p.join(workspaceCodex, 'config.toml')
    workspaceHasConfig = typeof fileExists === 'function' ? Boolean(fileExists(probe)) : existsSync(probe)
  } catch { workspaceHasConfig = false }
  if (workspaceHasConfig) {
    locations.config.push(check({ path: workspaceCodex, kind: 'config', scope: 'workspace' }))
  } else {
    locations.artifacts.push(check({ path: workspaceCodex, kind: 'artifacts', scope: 'workspace' }))
  }
  locations.skills.push(check({ path: p.join(codexRoot, 'skills'), kind: 'skills', scope: 'user' }))
  locations.sessions.push(check({ path: p.join(codexRoot, 'sessions'), kind: 'sessions', scope: 'user' }))

  return createCliManifest({ cli: 'codex', version, platform, locations, observedAt })
}

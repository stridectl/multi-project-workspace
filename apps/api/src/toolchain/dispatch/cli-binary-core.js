/**
 * Pure CLI binary resolution and availability (MPW-CLI-BINARY-CORE-001).
 *
 * Zero host I/O: the spec table, platform, home directory, executability
 * predicate, and PATH locator are injected. The adapter in cli-commands.js
 * supplies the real fs/spawn probes.
 */
import { isAbsolute, join } from 'node:path'

export function resolveCliBinaryCore(cli, env, { specs, isExecutable, platform, homeDir }) {
  const spec = specs[cli]
  if (!spec) return null
  if (cli !== 'opencode') return spec.bin
  const candidates = [
    env.OPENCODE_BIN,
    join(env.HOME || homeDir, '.opencode', 'bin', platform === 'win32' ? 'opencode.exe' : 'opencode')
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    if (isExecutable(candidate)) return candidate
  }
  return spec.bin
}

export function isCliBinaryAvailableCore(cli, env, ports) {
  const bin = resolveCliBinaryCore(cli, env, ports)
  if (!bin) return false
  if (isAbsolute(bin)) return ports.isExecutable(bin)
  return ports.locateOnPath(bin, env)
}

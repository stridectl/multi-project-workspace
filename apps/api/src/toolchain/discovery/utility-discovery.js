import { lstatSync } from 'node:fs'
import {
  createToolRecord,
  defaultFileExists,
  defaultIsBrokenSymlink,
  defaultRunCommand,
  isWindowsPlatform,
  probeOnPath,
  probeVersion
} from './shared.js'

const CORE_UTILITIES = [
  { name: 'git', cmd: 'git', args: ['--version'] },
  { name: 'gh', cmd: 'gh', args: ['--version'] },
  { name: 'curl', cmd: 'curl', args: ['--version'] },
  { name: 'jq', cmd: 'jq', args: ['--version'] },
  { name: 'rg', cmd: 'rg', args: ['--version'] },
  { name: 'sqlite3', cmd: 'sqlite3', args: ['--version'] },
  { name: 'docker', cmd: 'docker', args: ['--version'] },
  { name: 'lightning', cmd: 'lightning', args: ['--version'] }
]

function defaultIsStandaloneFile(targetPath) {
  try {
    const stat = lstatSync(targetPath)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

export function discoverUtilities({
  env = process.env,
  platform = process.platform,
  fileExists = defaultFileExists,
  isBrokenSymlink = defaultIsBrokenSymlink,
  isStandaloneFile = defaultIsStandaloneFile,
  runCommand = defaultRunCommand
} = {}) {
  const win = isWindowsPlatform(platform)
  return CORE_UTILITIES.map((spec) => {
    const cmd = win ? `${spec.cmd}.exe` : spec.cmd
    const { path: resolved, brokenSymlinkPath } = probeOnPath(cmd, { env, platform, fileExists, isBrokenSymlink })
    const probe = resolved ? probeVersion(resolved, spec.args, { runCommand, env }) : { version: null, usable: false }
    // The lightning-sdk uv tool only installs a shim at this path; the
    // standalone CLI is a regular file. Only the latter owns `lightning update`.
    const extra = spec.name === 'lightning' && resolved
      ? { standalone: isStandaloneFile(resolved) }
      : {}
    return createToolRecord({
      name: spec.name,
      executablePath: resolved,
      version: probe.version,
      discoverySource: resolved ? 'PATH' : 'not-found',
      active: Boolean(resolved),
      availableInCurrentShell: Boolean(resolved),
      usableByChildProcess: probe.usable,
      brokenSymlinkPath,
      platform,
      extra
    })
  })
}

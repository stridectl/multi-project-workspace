import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  runToolchainDoctor,
  checkCliEnvironment
} from '../apps/api/src/toolchain/diagnostics/toolchain-doctor.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CLI_PATH = resolve(repoRoot, 'scripts/toolchain-doctor.mjs')

function baseInventory(overrides = {}) {
  return {
    shells: { detected: [{ name: 'bash', available: true, path: '/bin/bash' }] },
    node: {
      active: {
        name: 'node',
        available: true,
        version: '22.11.0',
        path: '/usr/bin/node',
        installMethod: 'system'
      },
      npm: {
        name: 'npm',
        available: true,
        availableInCurrentShell: true,
        path: '/usr/bin/npm',
        globalBin: '/usr/bin'
      }
    },
    python: {
      active: {
        name: 'python3',
        available: true,
        version: '3.12.4',
        path: '/usr/bin/python3',
        pythonKind: 'system'
      },
      uv: {
        name: 'uv',
        available: true,
        availableInCurrentShell: true,
        version: '0.5.11',
        path: '/usr/local/bin/uv'
      },
      projectVenv: null
    },
    packageManagers: {
      pip: { name: 'pip', available: true, path: '/usr/bin/pip' }
    },
    utilities: [{ name: 'git', available: true, path: '/usr/bin/git' }],
    aiClis: [],
    ...overrides
  }
}

function counts(report) {
  return {
    ok: report.checks.filter((c) => c.level === 'ok').length,
    warn: report.checks.filter((c) => c.level === 'warn').length,
    error: report.checks.filter((c) => c.level === 'error').length
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })
}

let cliJsonReport
function getCliJsonReport() {
  if (!cliJsonReport) {
    const r = runCli(['--json', '--no-fail'])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(r.stdout.startsWith('{'), `expected pure JSON on stdout, got: ${r.stdout.slice(0, 80)}`)
    cliJsonReport = JSON.parse(r.stdout)
  }
  return cliJsonReport
}

describe('toolchain-doctor.mjs / runToolchainDoctor', () => {
  test('healthy inventory yields a read-only report with no errors or warnings', () => {
    const report = runToolchainDoctor(baseInventory())

    assert.equal(report.schemaVersion, 'toolchain-doctor/v1.0')
    assert.equal(report.mode, 'doctor')
    assert.equal(report.readOnly, true)
    assert.equal(report.healthy, true)
    assert.equal(report.summary.error, 0)
    assert.equal(report.summary.warn, 0)
    assert.deepEqual(report.summary, counts(report))
    assert.equal(report.summary.ok, report.checks.length)
    assert.ok(report.checks.some((c) => c.area === 'node' && c.message.includes('22.11.0')))
    assert.ok(report.checks.some((c) => c.area === 'python' && c.message.includes('3.12.4')))
    assert.ok(report.checks.every((c) => c.recommendation === null))
  })

  test('broken symlinks in shells and package managers become symlink errors', () => {
    const report = runToolchainDoctor(baseInventory({
      shells: {
        detected: [{
          name: 'jq',
          available: true,
          path: '/opt/bin/jq',
          brokenSymlink: true,
          brokenSymlinkPath: '/opt/bin/jq'
        }]
      },
      packageManagers: {
        pip: {
          name: 'pip',
          available: true,
          brokenSymlink: true,
          brokenSymlinkPath: '/home/dev/.local/bin/pip'
        }
      }
    }))

    assert.equal(report.healthy, false)
    assert.equal(report.summary.error, 2)

    const symlinkChecks = report.checks.filter((c) => c.area === 'symlink')
    assert.equal(symlinkChecks.length, 2)
    for (const check of symlinkChecks) {
      assert.equal(check.level, 'error')
      assert.match(check.message, /broken symlink/)
      assert.match(check.recommendation, /Remove or repair the broken symlink/)
    }
    assert.ok(symlinkChecks.some((c) => c.message.includes('jq points to a broken symlink: /opt/bin/jq')))
    assert.ok(symlinkChecks.some((c) => c.message.includes('/home/dev/.local/bin/pip')))
  })

  test('missing node/git, off-PATH tools, and an inactive .venv each surface the right level', () => {
    const report = runToolchainDoctor(baseInventory({
      node: {
        npm: { globalBin: '/opt/npm/bin', availableInCurrentShell: false }
      },
      python: {
        uv: { name: 'uv', available: true, availableInCurrentShell: false, path: '/opt/uv/uv' },
        projectVenv: { detected: true, root: '/proj/.venv' }
      },
      utilities: []
    }))

    assert.equal(report.healthy, false)
    assert.deepEqual(report.summary, { ok: 0, warn: 4, error: 2 })
    assert.deepEqual(counts(report), { ok: 0, warn: 4, error: 2 })
    assert.ok(report.checks.some((c) => c.area === 'node' && c.level === 'error' && c.message.includes('not available on PATH')))
    assert.ok(report.checks.some((c) => c.area === 'utilities' && c.level === 'error' && c.message.includes('git is not available on PATH')))

    const npm = report.checks.find((c) => c.area === 'npm')
    assert.equal(npm.level, 'warn')
    assert.match(npm.message, /\/opt\/npm\/bin/)

    const python = report.checks.filter((c) => c.area === 'python')
    assert.equal(python.length, 2)
    assert.ok(python.some((c) => c.level === 'warn' && c.message.includes('/opt/uv/uv')))
    assert.ok(python.some((c) => c.level === 'warn' && c.message.includes('No active Python interpreter')))

    const venv = report.checks.find((c) => c.area === 'venv')
    assert.equal(venv.level, 'warn')
    assert.match(venv.message, /\/proj\/\.venv/)

    assert.ok(report.checks.every((c) => c.recommendation !== null))
  })

  test('warns (never errors) when the CLI environment has problems', () => {
    const cliEnvironmentInventory = {
      cliLocations: {
        clis: [
          {
            cli: 'agy',
            locations: {
              brain: [{ path: '/home/dev/.gemini/brain', status: 'inaccessible' }]
            }
          }
        ]
      },
      sessionCorrelations: {
        correlations: [
          {
            compositeKey: 'claude:s2',
            cli: 'claude',
            cliMatched: false,
            warnings: ['cache_state_unverified']
          }
        ]
      }
    }

    const report = runToolchainDoctor(baseInventory(), { cliEnvironmentInventory })

    assert.equal(report.healthy, true)
    assert.equal(report.summary.error, 0)
    assert.equal(report.summary.warn, 3)

    assert.ok(report.checks.some((c) =>
      c.area === 'cli-location' &&
      c.level === 'warn' &&
      c.message.includes('agy brain location is inaccessible: /home/dev/.gemini/brain')
    ))
    assert.ok(report.checks.some((c) =>
      c.area === 'cli-session' &&
      c.message.includes('Session claude:s2 does not match any discovered CLI (claude).')
    ))
    const cache = report.checks.find((c) => c.area === 'cli-cache')
    assert.deepEqual([cache.level, cache.recommendation], ['warn', null])
  })
})

describe('toolchain-doctor.mjs / checkCliEnvironment', () => {
  test('returns no checks for a null or empty CLI environment inventory', () => {
    assert.deepEqual(checkCliEnvironment(null), [])
    assert.deepEqual(checkCliEnvironment({}), [])
    assert.deepEqual(checkCliEnvironment({ cliLocations: {}, sessionCorrelations: {} }), [])
  })

  test('ignores healthy locations, matched sessions, and non-array location lists', () => {
    const cliEnvironmentInventory = {
      cliLocations: {
        clis: [
          { cli: 'agy', locations: { bin: [{ path: '/usr/bin/agy', status: 'ok' }], brain: 'not-a-list' } },
          { cli: 'claude', locations: {} }
        ]
      },
      sessionCorrelations: {
        correlations: [
          { compositeKey: 'agy:s1', cli: 'agy', cliMatched: true, warnings: [] }
        ]
      }
    }

    assert.deepEqual(checkCliEnvironment(cliEnvironmentInventory), [])
  })
})

describe('toolchain-doctor.mjs / CLI', () => {
  test('--json --no-fail prints a single JSON document and exits 0', () => {
    const report = getCliJsonReport()

    assert.equal(report.schemaVersion, 'toolchain-doctor/v1.0')
    assert.equal(report.mode, 'doctor')
    assert.equal(report.readOnly, true)
    assert.equal(report.healthy, report.summary.error === 0)
    assert.deepEqual(report.summary, counts(report))
    assert.ok(Array.isArray(report.checks) && report.checks.length > 0)
    assert.ok(report.checks.every((c) =>
      ['ok', 'warn', 'error'].includes(c.level) &&
      typeof c.area === 'string' && c.area.length > 0 &&
      typeof c.message === 'string' && c.message.length > 0
    ))
  })

  test('plain output has one bracketed line per check, counts matching the header, and follows the exit code', () => {
    const report = getCliJsonReport()
    const r = runCli([])

    assert.equal(r.status, report.healthy ? 0 : 1, r.stderr)
    const lines = r.stdout.trimEnd().split('\n')
    assert.equal(lines.length, report.checks.length + 1)

    const header = lines[0]
    assert.match(header, /^Toolchain Doctor \(toolchain-doctor\/v1\.0, read-only\) — healthy=(true|false) \(ok=(\d+), warn=(\d+), error=(\d+)\)$/)
    const headerCounts = {
      ok: Number(header.match(/ok=(\d+)/)[1]),
      warn: Number(header.match(/warn=(\d+)/)[1]),
      error: Number(header.match(/error=(\d+)/)[1])
    }
    assert.deepEqual(headerCounts, counts(report))

    const rendered = lines.slice(1).map((line) => {
      const match = /^\[([A-Z]+)\] \(([^)]+)\) (.*)$/.exec(line)
      assert.ok(match, `unexpected check line: ${line}`)
      const rest = match[3]
      const arrow = rest.indexOf(' -> ')
      return {
        level: match[1].toLowerCase(),
        area: match[2],
        message: arrow === -1 ? rest : rest.slice(0, arrow)
      }
    })

    assert.deepEqual(
      rendered.map((c) => `${c.level}:${c.area}:${c.message}`),
      report.checks.map((c) => `${c.level}:${c.area}:${c.message}`)
    )
  })
})
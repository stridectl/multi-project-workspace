import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// scripts/swarm-notify.mjs is a side-effecting CLI: argv parsing, notification
// emission and remote-state handling all run at module top level and it exports
// nothing, so the tests below execute the real file in a child process with
// SWARM_STATE_DIR pointed at a temp directory. Kaggle/Colab/GitHub and
// notify-send are stubbed on a private PATH so no real service or desktop
// notification is touched and the spawned binaries are fully deterministic.
const SCRIPT = fileURLToPath(new URL('../scripts/swarm-notify.mjs', import.meta.url))
const NODE = process.execPath
const EVENTS_FILE = 'notifications/events.jsonl'
const REMOTE_STATE_FILE = 'notifications/remote-state.json'

const STUBS = {
  kaggle: `const [, , cmd, , slug = ''] = process.argv
if (cmd === 'kernels') {
  const value = slug.includes('tpu') ? process.env.STUB_KAGGLE_TPU : process.env.STUB_KAGGLE_GPU
  process.stdout.write(value ?? '')
}
`,
  colab: `const [, , cmd] = process.argv
if (cmd === 'sessions') process.stdout.write(process.env.STUB_COLAB_SESSIONS ?? '')
else if (cmd === 'usage') process.stdout.write(process.env.STUB_COLAB_USAGE ?? '')
`,
  gh: `process.stdout.write(process.env.STUB_GH ?? '')
`,
  'notify-send': `const fs = require('node:fs')
const log = process.env.STUB_NOTIFY_LOG
if (log) fs.appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n')
process.exit(process.env.STUB_NOTIFY_FAIL === '1' ? 1 : 0)
`
}

function tmpDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeExecutable(file, body) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `#!${NODE}\n${body}`)
  chmodSync(file, 0o755)
}

function makeHarness(t, { stubs = true } = {}) {
  const root = tmpDir(t, 'swarm-notify-')
  const stateDir = join(root, 'state')
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  if (stubs) {
    for (const [name, body] of Object.entries(STUBS)) writeExecutable(join(binDir, name), body)
  }
  return {
    root,
    stateDir,
    binDir,
    run(args, env = {}) {
      return spawnSync(NODE, [SCRIPT, ...args], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: binDir, SWARM_STATE_DIR: stateDir, ...env }
      })
    }
  }
}

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function events(stateDir) {
  return readJsonl(join(stateDir, EVENTS_FILE))
}

function remoteState(stateDir) {
  return JSON.parse(readFileSync(join(stateDir, REMOTE_STATE_FILE), 'utf8'))
}

function notifyCalls(h) {
  const file = join(h.root, 'notify.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
}

const BASE_ENV = {
  STUB_KAGGLE_GPU: 'KernelWorkerStatus.RUNNING\n',
  STUB_KAGGLE_TPU: 'KernelWorkerStatus.READY\n',
  STUB_COLAB_SESSIONS: 'No active sessions\n',
  STUB_COLAB_USAGE: '',
  STUB_GH: '[]'
}

describe('swarm-notify CLI: manual notifications', () => {
  test('prints usage for --help and -h without touching the state directory', (t) => {
    const h = makeHarness(t)
    for (const flag of ['--help', '-h']) {
      const res = h.run([flag])
      assert.equal(res.status, 0, res.stderr)
      assert.match(res.stdout, /Usage: node scripts\/swarm-notify\.mjs/)
      assert.match(res.stdout, /--check-remote/)
      assert.match(res.stdout, /--dry-run/)
      assert.equal(existsSync(h.stateDir), false)
    }
  })

  test('writes a default info notification to the JSONL log', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--no-desktop'])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, 'notified: [swarm] Swarm Notification\n')

    const rows = events(h.stateDir)
    assert.equal(rows.length, 1)
    const row = rows[0]
    assert.match(row.id, /^[0-9a-f]{8}$/)
    assert.equal(row.title, 'Swarm Notification')
    assert.equal(row.body, '')
    assert.equal(row.severity, 'info')
    assert.equal(row.source, 'swarm')
    assert.ok(!Number.isNaN(Date.parse(row.at)))
    assert.ok(Date.parse(row.at) <= Date.now())
  })

  test('honors --title, --body, --severity and --source', (t) => {
    const h = makeHarness(t)
    const res = h.run([
      '--no-desktop',
      '--title', 'GPU OOM',
      '--body', 'kernel died 🚨',
      '--severity', 'critical',
      '--source', 'kaggle'
    ])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, 'notified: [kaggle] GPU OOM\n')

    const row = events(h.stateDir)[0]
    assert.equal(row.title, 'GPU OOM')
    assert.equal(row.body, 'kernel died 🚨')
    assert.equal(row.severity, 'critical')
    assert.equal(row.source, 'kaggle')
  })

  test('--json prints a single JSON object describing the write', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--json', '--no-desktop', '--title', 'T', '--body', 'B'])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trimStart().startsWith('{'), true)

    const payload = JSON.parse(res.stdout)
    assert.deepEqual(Object.keys(payload).sort(), ['desktopSent', 'dryRun', 'ok', 'record'])
    assert.equal(payload.ok, true)
    assert.equal(payload.dryRun, false)
    assert.equal(payload.desktopSent, false)
    assert.equal(payload.record.title, 'T')
    assert.equal(payload.record.body, 'B')
    assert.equal(payload.record.severity, 'info')
    assert.equal(payload.record.source, 'swarm')
    assert.equal(events(h.stateDir).length, 1)
  })

  test('--dry-run writes nothing and still reports the notification', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--no-desktop', '--dry-run', '--json', '--title', 'X'])
    assert.equal(res.status, 0, res.stderr)

    const payload = JSON.parse(res.stdout)
    assert.equal(payload.ok, true)
    assert.equal(payload.dryRun, true)
    assert.equal(payload.record.title, 'X')
    assert.equal(existsSync(h.stateDir), false)
  })

  test('falls back to the default title when --title is absent, dangling or empty', (t) => {
    for (const args of [['--no-desktop'], ['--no-desktop', '--title'], ['--no-desktop', '--title', '']]) {
      const h = makeHarness(t)
      const res = h.run(args)
      assert.equal(res.status, 0, res.stderr)
      assert.equal(res.stdout, 'notified: [swarm] Swarm Notification\n')
      assert.equal(events(h.stateDir)[0].title, 'Swarm Notification')
    }
  })

  test('falls back to defaults when --severity or --source has no value', (t) => {
    const severity = makeHarness(t)
    assert.equal(severity.run(['--no-desktop', '--title', 'T', '--severity']).status, 0)
    assert.equal(events(severity.stateDir)[0].severity, 'info')

    const source = makeHarness(t)
    assert.equal(source.run(['--no-desktop', '--title', 'T', '--source']).status, 0)
    const row = events(source.stateDir)[0]
    assert.equal(row.source, 'swarm')
    assert.equal(row.severity, 'info')
  })

  test('appends to the events log instead of truncating it', (t) => {
    const h = makeHarness(t)
    h.run(['--no-desktop', '--title', 'first'])
    h.run(['--no-desktop', '--title', 'second'])
    const rows = events(h.stateDir)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0].title, 'first')
    assert.equal(rows[1].title, 'second')
    assert.notEqual(rows[0].id, rows[1].id)
  })

  test('creates the notifications directory and log with owner-only permissions', (t) => {
    const h = makeHarness(t)
    h.run(['--no-desktop'])
    const dir = join(h.stateDir, 'notifications')
    const log = join(dir, 'events.jsonl')
    assert.equal(statSync(dir).mode & 0o077, 0)
    assert.equal(statSync(log).mode & 0o077, 0)
    assert.equal(statSync(dir).mode & 0o700, 0o700)
    assert.equal(statSync(log).mode & 0o600, 0o600)
  })

  test('--no-desktop never invokes notify-send', (t) => {
    const h = makeHarness(t)
    const log = join(h.root, 'notify.log')
    const res = h.run(['--no-desktop', '--title', 'x'], { STUB_NOTIFY_LOG: log })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(existsSync(log), false)
  })

  test('invokes notify-send with the severity urgency and a [source] prefixed title', (t) => {
    const h = makeHarness(t)
    const log = join(h.root, 'notify.log')
    for (const severity of ['info', 'warn', 'critical']) {
      const res = h.run(
        ['--title', 'Build failed', '--body', 'details', '--severity', severity, '--source', 'swarm'],
        { STUB_NOTIFY_LOG: log }
      )
      assert.equal(res.status, 0, res.stderr)
    }
    assert.deepEqual(notifyCalls(h), [
      ['-u', 'low', '[swarm] Build failed', 'details'],
      ['-u', 'normal', '[swarm] Build failed', 'details'],
      ['-u', 'critical', '[swarm] Build failed', 'details']
    ])
  })

  test('reports desktopSent true when notify-send succeeds', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--json', '--title', 'ok'], { STUB_NOTIFY_LOG: join(h.root, 'notify.log') })
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.desktopSent, true)
    assert.equal(events(h.stateDir).length, 1)
  })

  test('reports desktopSent false and still records the event when notify-send fails', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--json', '--title', 'x', '--body', 'y'], {
      STUB_NOTIFY_LOG: join(h.root, 'notify.log'),
      STUB_NOTIFY_FAIL: '1'
    })
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.desktopSent, false)
    assert.equal(payload.ok, true)
    const rows = events(h.stateDir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].title, 'x')
  })

  test('reports desktopSent false when notify-send is not installed', (t) => {
    const h = makeHarness(t, { stubs: false })
    const res = h.run(['--json', '--title', 'x'])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(JSON.parse(res.stdout).desktopSent, false)
  })

  test('ignores unknown flags', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--no-desktop', '--bogus', '--title', 'Still notified'])
    assert.equal(res.status, 0, res.stderr)
    assert.equal(events(h.stateDir)[0].title, 'Still notified')
  })

  test('does not validate --severity; unknown values fall back to the low urgency', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--title', 'T', '--severity', 'urgent'], { STUB_NOTIFY_LOG: join(h.root, 'notify.log') })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(events(h.stateDir)[0].severity, 'urgent')
    assert.deepEqual(notifyCalls(h), [['-u', 'low', '[swarm] T', '']])
  })
})

describe('swarm-notify CLI: --check-remote', () => {
  test('reports every key as a transition and saves the snapshot on the first run', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--check-remote'], BASE_ENV)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trim(), 'remote-check: 5 transition(s)')

    assert.deepEqual(remoteState(h.stateDir), {
      kaggleGpu: 'KernelWorkerStatus.RUNNING',
      kaggleTpu: 'KernelWorkerStatus.READY',
      colabSessions: 'none',
      colabBurnRate: '0.00/hr',
      githubCi: '[]'
    })

    const rows = events(h.stateDir)
    assert.equal(rows.length, 5)
    assert.deepEqual(rows.map((row) => row.source).sort(), ['colab', 'colab', 'github', 'kaggle', 'kaggle'])
    assert.ok(rows.every((row) => row.title.endsWith(' changed')))
    assert.ok(rows.every((row) => row.severity === 'info'))
  })

  test('emits nothing when the snapshot is unchanged', (t) => {
    const h = makeHarness(t)
    const first = h.run(['--check-remote', '--json', '--no-desktop'], BASE_ENV)
    assert.equal(first.status, 0, first.stderr)
    assert.equal(JSON.parse(first.stdout).notifiedCount, 5)
    const saved = remoteState(h.stateDir)

    const second = h.run(['--check-remote', '--json', '--no-desktop'], BASE_ENV)
    assert.equal(second.status, 0, second.stderr)
    const payload = JSON.parse(second.stdout)
    assert.deepEqual(payload.transitions, [])
    assert.equal(payload.notifiedCount, 0)
    assert.deepEqual(remoteState(h.stateDir), saved)
    assert.equal(events(h.stateDir).length, 5)
  })

  test('reports only the keys whose value changed', (t) => {
    const h = makeHarness(t)
    h.run(['--check-remote', '--json', '--no-desktop'], BASE_ENV)

    const res = h.run(['--check-remote', '--json', '--no-desktop'], {
      ...BASE_ENV,
      STUB_KAGGLE_GPU: 'KernelWorkerStatus.ERROR\n'
    })
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.transitions.length, 1)
    assert.deepEqual(payload.transitions[0], {
      key: 'kaggleGpu',
      before: 'KernelWorkerStatus.RUNNING',
      after: 'KernelWorkerStatus.ERROR'
    })

    const rows = events(h.stateDir)
    assert.equal(rows.length, 6)
    assert.equal(rows[5].title, 'kaggleGpu changed')
    assert.equal(rows[5].body, 'KernelWorkerStatus.RUNNING -> KernelWorkerStatus.ERROR')
  })

  test('classifies severity and source from the changed value', (t) => {
    const h = makeHarness(t)
    let env = { ...BASE_ENV }

    const check = (patch = {}) => {
      env = { ...env, ...patch }
      const res = h.run(['--check-remote', '--json', '--no-desktop'], env)
      assert.equal(res.status, 0, res.stderr)
      return JSON.parse(res.stdout)
    }
    const eventFor = (key) => {
      const rows = events(h.stateDir).filter((row) => row.title === `${key} changed`)
      return rows[rows.length - 1]
    }

    const first = check()
    assert.equal(first.transitions.length, 5)
    for (const tr of first.transitions) {
      const row = eventFor(tr.key)
      assert.equal(row.severity, 'info')
      assert.equal(row.source, tr.key.startsWith('kaggle') ? 'kaggle' : tr.key.startsWith('colab') ? 'colab' : 'github')
    }

    const steps = [
      [{ STUB_KAGGLE_GPU: 'KernelWorkerStatus.ERROR\n' }, 'kaggleGpu', 'critical', 'kaggle', 'KernelWorkerStatus.ERROR'],
      [{ STUB_COLAB_SESSIONS: 'Hardware: T4\n' }, 'colabSessions', 'info', 'colab', 'Hardware: T4'],
      [{ STUB_COLAB_USAGE: 'Usage rate: 1.5/hr\n' }, 'colabBurnRate', 'critical', 'colab', 'BURNING:1.5/hr'],
      [{ STUB_GH: '[{"conclusion":"failure"}]\n' }, 'githubCi', 'critical', 'github', '[{"conclusion":"failure"}]'],
      [{ STUB_KAGGLE_TPU: 'KernelWorkerStatus.STARTING\n' }, 'kaggleTpu', 'info', 'kaggle', 'KernelWorkerStatus.STARTING']
    ]
    for (const [patch, key, severity, source, after] of steps) {
      const payload = check(patch)
      assert.equal(payload.transitions.length, 1, `expected one transition, got ${payload.transitions.length}`)
      assert.equal(payload.transitions[0].key, key)
      assert.equal(payload.transitions[0].after, after)
      assert.equal(payload.notifiedCount, 1)

      const row = eventFor(key)
      assert.equal(row.severity, severity)
      assert.equal(row.source, source)
      assert.equal(row.body, `${payload.transitions[0].before} -> ${after}`)
    }
  })

  test('treats a corrupt remote-state file as an empty snapshot', (t) => {
    const h = makeHarness(t)
    mkdirSync(join(h.stateDir, 'notifications'), { recursive: true })
    writeFileSync(join(h.stateDir, REMOTE_STATE_FILE), '{not json')

    const res = h.run(['--check-remote', '--json', '--no-desktop'], BASE_ENV)
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.transitions.length, 5)
    assert.ok(payload.transitions.every((tr) => tr.before === null))
  })

  test('--dry-run reports transitions without saving state or logging', (t) => {
    const h = makeHarness(t)
    const res = h.run(['--check-remote', '--json', '--no-desktop', '--dry-run'], BASE_ENV)
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.transitions.length, 5)
    assert.equal(payload.notifiedCount, 5)
    assert.equal(existsSync(join(h.stateDir, REMOTE_STATE_FILE)), false)
    assert.equal(existsSync(join(h.stateDir, EVENTS_FILE)), false)

    const followUp = h.run(['--check-remote', '--json', '--no-desktop'], BASE_ENV)
    assert.equal(JSON.parse(followUp.stdout).transitions.length, 5)
  })

  test('falls back to UNKNOWN/active/0.00/hr and an empty GitHub payload when no tools exist', (t) => {
    const h = makeHarness(t, { stubs: false })
    const res = h.run(['--check-remote', '--json', '--no-desktop'])
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.deepEqual(payload.current, {
      kaggleGpu: 'UNKNOWN',
      kaggleTpu: 'UNKNOWN',
      colabSessions: 'active',
      colabBurnRate: '0.00/hr',
      githubCi: ''
    })
    assert.equal(payload.transitions.length, 5)
    assert.ok(payload.transitions.every((tr) => tr.before === null))
  })

  test('parses Colab, Kaggle and GitHub output into the documented shape', (t) => {
    const cases = [
      ['No active sessions\n', '', 'none', '0.00/hr'],
      ['Hardware: Tesla T4\nCPU: 8\n', '', 'Hardware: Tesla T4', '0.00/hr'],
      ['something else\n', '', 'active', '0.00/hr'],
      ['No active sessions\n', 'Usage rate: 0/hr\n', 'none', '0.00/hr'],
      ['No active sessions\n', 'usage rate: 2.5/HR\n', 'none', 'BURNING:2.5/hr']
    ]
    for (const [sessions, usage, colabSessions, colabBurnRate] of cases) {
      const h = makeHarness(t)
      const res = h.run(['--check-remote', '--json', '--no-desktop'], {
        ...BASE_ENV,
        STUB_COLAB_SESSIONS: sessions,
        STUB_COLAB_USAGE: usage
      })
      assert.equal(res.status, 0, res.stderr)
      assert.deepEqual(JSON.parse(res.stdout).current, {
        kaggleGpu: 'KernelWorkerStatus.RUNNING',
        kaggleTpu: 'KernelWorkerStatus.READY',
        colabSessions,
        colabBurnRate,
        githubCi: '[]'
      })
    }
  })

  test('falls back to UNKNOWN when Kaggle has no KernelWorkerStatus and truncates GitHub to 140 chars', (t) => {
    const h = makeHarness(t)
    const gh = `[${'a'.repeat(500)}]`
    const res = h.run(['--check-remote', '--json', '--no-desktop'], {
      STUB_KAGGLE_GPU: 'some noise\n',
      STUB_KAGGLE_TPU: 'KernelWorkerStatus.FAILED\n',
      STUB_GH: gh
    })
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.current.kaggleGpu, 'UNKNOWN')
    assert.equal(payload.current.kaggleTpu, 'KernelWorkerStatus.FAILED')
    assert.equal(payload.current.githubCi.length, 140)
    assert.equal(payload.current.githubCi, gh.slice(0, 140))
    assert.equal(payload.transitions.length, 5)
  })

  test('invokes notify-send once per transition unless --no-desktop is passed', (t) => {
    const h = makeHarness(t)
    const log = join(h.root, 'notify.log')
    const res = h.run(['--check-remote'], { ...BASE_ENV, STUB_NOTIFY_LOG: log })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trim(), 'remote-check: 5 transition(s)')

    const calls = notifyCalls(h)
    assert.equal(calls.length, 5)
    assert.deepEqual(calls[0], ['-u', 'low', '[kaggle] kaggleGpu changed', 'initial -> KernelWorkerStatus.RUNNING'])
    for (const call of calls) {
      assert.equal(call.length, 4)
      assert.equal(call[0], '-u')
      assert.equal(call[1], 'low')
      assert.match(call[2], /^\[(kaggle|colab|github)\] \w+ changed$/)
    }

    const quiet = makeHarness(t)
    const quietLog = join(quiet.root, 'notify.log')
    const quietRes = quiet.run(['--check-remote', '--no-desktop'], { ...BASE_ENV, STUB_NOTIFY_LOG: quietLog })
    assert.equal(quietRes.status, 0, quietRes.stderr)
    assert.equal(existsSync(quietLog), false)
  })
})
/**
 * Unit tests for scripts/swarm-gemini-api.mjs.
 *
 * The worker has no network/fetch boundary: its external calls are the injected
 * `exec` (default execFileSync) and the Dropbox SwarmTracking files. These tests
 * use temporary Dropbox dirs, explicit `env` values, and a fake `exec`, so nothing
 * touches the network, a real gemini-api CLI, or ~/Dropbox.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ALLOWED_ROLES, runGeminiApiWorker } from '../scripts/swarm-gemini-api.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-gemini-api.mjs', import.meta.url))
const ROOT = mkdtempSync(join(tmpdir(), 'swarm-gemini-api-test-'))

const cleanup = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
}

const syncNotes = (dir) => readdirSync(dir).filter((file) => /-sync-.*\.md$/i.test(file))

/**
 * Seed a Dropbox SwarmTracking directory.
 * status.json omits handoff_revision unless handed one; the inbox can omit the
 * Selected Slice line (selectedSlice: null) or be absent entirely (inboxFile: false).
 */
const seedDropbox = ({
  revision = 5,
  handoffRevision,
  inboxRevision,
  status = 'open',
  selectedSlice = 'slice-a',
  statusState,
  statusFile = true,
  inboxFile = true
} = {}) => {
  const dir = mkdtempSync(join(ROOT, 'dropbox-'))
  if (statusFile) {
    const statusJson = { revision }
    if (handoffRevision !== undefined) statusJson.handoff_revision = handoffRevision
    if (statusState !== undefined) statusJson.state = statusState
    writeFileSync(join(dir, 'status.json'), `${JSON.stringify(statusJson, null, 2)}\n`)
  }
  if (inboxFile) {
    const lines = [
      `**Based-On-Revision:** \`${inboxRevision ?? revision ?? 'unknown'}\``,
      `**Status:** \`${status}\``
    ]
    if (selectedSlice !== null) lines.push(`**Selected Slice:** \`${selectedSlice}\``)
    writeFileSync(join(dir, 'inbox-for-agent.md'), `${lines.join('\n')}\n`)
  }
  return dir
}

/** Run a test body against a seeded Dropbox dir and clean it up afterwards. */
const withDropbox = (t, options, body) => {
  const dir = seedDropbox(options)
  t.after(() => cleanup(dir))
  return body(dir)
}

/** Fake execFileSync: records calls and returns/creates the configured result. */
const fakeExec = (impl = () => 'ok') => {
  const calls = []
  const exec = (command, args, options) => {
    calls.push({ command, args, options })
    return impl(calls.length - 1, { command, args, options })
  }
  exec.calls = calls
  return exec
}

const runWorker = (dropbox, { execImpl, ...options } = {}) => {
  const exec = fakeExec(execImpl ?? (() => 'ok'))
  const res = runGeminiApiWorker({ dropboxDir: dropbox, exec, ...options })
  return { res, exec }
}

const expectedPrompt = ({
  role = 'reviewer',
  revision = 5,
  selectedSlice = 'slice-a',
  pack = null,
  task = null
} = {}) => {
  const parts = [
    `Role: ${role} (read-only j1/j2)`,
    `Based-On-Revision: ${revision}`,
    `Selected-Slice: ${selectedSlice}`
  ]
  if (pack) parts.push(`\n--- Context Pack ---\n${pack}`)
  if (task) parts.push(`\n--- Task ---\n${task}`)
  return parts.join('\n')
}

const runCli = (args, env = {}) => {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8'
    })
    return { code: 0, ok: true, stdout }
  } catch (err) {
    return { code: err.status ?? 1, ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

describe('ALLOWED_ROLES', () => {
  test('is a Set of exactly the three read-only j1/j2 roles', () => {
    assert.ok(ALLOWED_ROLES instanceof Set)
    assert.deepEqual([...ALLOWED_ROLES], ['planner', 'reviewer', 'discoverer'])
  })
})

describe('runGeminiApiWorker: role validation', () => {
  test('rejects a disallowed role before reading Dropbox or invoking gemini-api', () => {
    const exec = fakeExec(() => { throw new Error('must not run') })
    const res = runGeminiApiWorker({
      role: 'admin',
      dropboxDir: join(ROOT, 'missing-dropbox'),
      exec
    })
    assert.deepEqual(res, {
      ok: false,
      reason: 'disallowed_role:admin',
      allowedRoles: ['planner', 'reviewer', 'discoverer']
    })
    assert.equal(exec.calls.length, 0)
  })

  test('roles are case-sensitive: REVIEWER is disallowed', () => {
    const res = runGeminiApiWorker({
      role: 'REVIEWER',
      dropboxDir: join(ROOT, 'missing-dropbox'),
      exec: fakeExec()
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'disallowed_role:REVIEWER')
  })

  test('defaults the role to reviewer and reports it in result and prompt', (t) => {
    withDropbox(t, { revision: 4 }, (dir) => {
      const { res, exec } = runWorker(dir)
      assert.equal(res.role, 'reviewer')
      assert.match(exec.calls[0].args[2], /^Role: reviewer \(read-only j1\/j2\)\nBased-On-Revision: 4\nSelected-Slice: slice-a$/)
    })
  })

  test('accepts every allowed role and echoes it in the prompt', (t) => {
    for (const role of ['planner', 'reviewer', 'discoverer']) {
      withDropbox(t, { revision: 2 }, (dir) => {
        const { res, exec } = runWorker(dir, { role, execImpl: () => role })
        assert.equal(res.ok, true, role)
        assert.equal(res.role, role, role)
        assert.match(exec.calls[0].args[2], new RegExp(`^Role: ${role} \\(read-only j1/j2\\)`), role)
      })
    }
  })
})

describe('runGeminiApiWorker: Dropbox state', () => {
  test('missing Dropbox dir returns dropbox_dir_missing without invoking the CLI', (t) => {
    const missing = join(ROOT, 'missing-dropbox')
    const exec = fakeExec(() => 'ok')
    const res = runGeminiApiWorker({ dropboxDir: missing, exec })
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'dropbox_dir_missing')
    assert.equal(res.dir, missing)
    assert.equal(res.revision, null)
    assert.equal(res.inbox, null)
    assert.deepEqual(res.recentNotes, [])
    assert.equal(exec.calls.length, 0)
  })

  test('IDLE inbox skips without API calls unless forced, even with sync', (t) => {
    withDropbox(t, { revision: 7, status: 'IDLE' }, (dir) => {
      const exec = fakeExec(() => 'should not run')
      const res = runGeminiApiWorker({ dropboxDir: dir, exec, sync: true })
      assert.deepEqual(res, {
        ok: true,
        skipped: true,
        disposition: 'NO_UPDATE',
        reason: 'inbox_idle',
        revision: 7
      })
      assert.equal(exec.calls.length, 0)
      assert.deepEqual(syncNotes(dir), [])
    })
  })

  test('IDLE detection is case-insensitive and ignores backticks', (t) => {
    for (const status of ['idle', 'IdLe', 'IDLE']) {
      withDropbox(t, { revision: 3, status }, (dir) => {
        const exec = fakeExec(() => 'x')
        const res = runGeminiApiWorker({ dropboxDir: dir, exec })
        assert.equal(res.skipped, true, status)
        assert.equal(exec.calls.length, 0, status)
      })
    }
  })

  test('force runs even when the inbox is IDLE', (t) => {
    withDropbox(t, { revision: 6, status: 'IDLE' }, (dir) => {
      const { res, exec } = runWorker(dir, { force: true, execImpl: () => 'forced output' })
      assert.equal(res.ok, true)
      assert.equal(res.skipped, false)
      assert.equal(exec.calls.length, 1)
      assert.equal(res.output, 'forced output')
    })
  })

  test('runs for every non-IDLE inbox status', (t) => {
    for (const status of ['open', 'WORKING', 'blocked', 'needs_review']) {
      withDropbox(t, { revision: 2, status }, (dir) => {
        const { res, exec } = runWorker(dir, { execImpl: () => 'ok' })
        assert.equal(res.ok, true, status)
        assert.equal(exec.calls.length, 1, status)
      })
    }
  })

  test('inbox status is authoritative: status.json state=idle does not skip', (t) => {
    withDropbox(t, { revision: 4, status: 'open', statusState: 'idle' }, (dir) => {
      const { res, exec } = runWorker(dir)
      assert.equal(res.ok, true)
      assert.equal(exec.calls.length, 1)
    })
  })

  test('missing inbox runs and reports Selected-Slice NONE', (t) => {
    withDropbox(t, { revision: 6, inboxFile: false }, (dir) => {
      const { res, exec } = runWorker(dir)
      assert.equal(res.ok, true)
      assert.equal(res.revision, 6)
      assert.equal(res.selectedSlice, 'NONE')
      assert.match(exec.calls[0].args[2], /Selected-Slice: NONE/)
    })
  })

  test('missing status.json and inbox runs with revision unknown and Selected-Slice NONE', (t) => {
    withDropbox(t, { revision: 0, statusFile: false, inboxFile: false }, (dir) => {
      const { res, exec } = runWorker(dir, { prompt: 'ping' })
      assert.equal(res.ok, true)
      assert.equal(res.revision, null)
      assert.equal(res.selectedSlice, 'NONE')
      assert.match(exec.calls[0].args[2], /Based-On-Revision: unknown/)
      assert.match(exec.calls[0].args[2], /Selected-Slice: NONE/)
    })
  })

  test('malformed status.json falls back to the inbox revision without throwing', (t) => {
    withDropbox(t, { revision: 2, inboxRevision: 2 }, (dir) => {
      writeFileSync(join(dir, 'status.json'), '{ not json')
      const { res, exec } = runWorker(dir)
      assert.equal(res.ok, true)
      assert.equal(res.revision, 2)
      assert.equal(exec.calls.length, 1)
    })
  })

  test('revision prefers handoff_revision, then status.revision, then the inbox', (t) => {
    withDropbox(t, { revision: 4, handoffRevision: 10, inboxRevision: 2 }, (dir) => {
      const { res, exec } = runWorker(dir)
      assert.equal(res.revision, 10)
      assert.match(exec.calls[0].args[2], /Based-On-Revision: 10/)
    })
    withDropbox(t, { revision: 7, inboxRevision: 3 }, (dir) => {
      const { res } = runWorker(dir)
      assert.equal(res.revision, 7)
    })
    withDropbox(t, { statusFile: false, inboxRevision: 2 }, (dir) => {
      const { res } = runWorker(dir)
      assert.equal(res.revision, 2)
    })
  })

  test('invalid handoff_revision falls back to status.revision', (t) => {
    withDropbox(t, { revision: 4, handoffRevision: 'not-a-number' }, (dir) => {
      const { res } = runWorker(dir)
      assert.equal(res.revision, 4)
    })
  })

  test('SWARM_DROPBOX_DIR env is used when dropboxDir is omitted', (t) => {
    withDropbox(t, { revision: 8 }, (dir) => {
      const exec = fakeExec(() => 'env output')
      const res = runGeminiApiWorker({ env: { SWARM_DROPBOX_DIR: dir }, exec })
      assert.equal(res.ok, true)
      assert.equal(res.revision, 8)
      assert.equal(exec.calls.length, 1)
    })
  })

  test('explicit dropboxDir takes precedence over SWARM_DROPBOX_DIR', (t) => {
    withDropbox(t, { revision: 11 }, (explicit) => {
      withDropbox(t, { revision: 99 }, (fromEnv) => {
        const exec = fakeExec(() => 'ok')
        const res = runGeminiApiWorker({
          dropboxDir: explicit,
          env: { SWARM_DROPBOX_DIR: fromEnv },
          exec
        })
        assert.equal(res.revision, 11)
        assert.match(exec.calls[0].args[2], /Based-On-Revision: 11/)
      })
    })
  })
})

describe('runGeminiApiWorker: prompt and CLI arguments', () => {
  test('builds the minimal prompt from role, revision, selected slice and task', (t) => {
    withDropbox(t, { revision: 5, selectedSlice: 'slice-a' }, (dir) => {
      const { exec } = runWorker(dir, { prompt: 'Review the diff.' })
      assert.equal(
        exec.calls[0].args[2],
        expectedPrompt({ revision: 5, selectedSlice: 'slice-a', task: 'Review the diff.' })
      )
    })
  })

  test('embeds a context pack between Selected-Slice and the task', (t) => {
    withDropbox(t, { revision: 3 }, (dir) => {
      const packFile = join(dir, 'pack.txt')
      writeFileSync(packFile, 'PACK CONTEXT')
      const { exec } = runWorker(dir, { packFile, prompt: 'Do it.' })
      assert.equal(
        exec.calls[0].args[2],
        expectedPrompt({ revision: 3, selectedSlice: 'slice-a', pack: 'PACK CONTEXT', task: 'Do it.' })
      )
    })
  })

  test('truncates the context pack to 8000 characters', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const packFile = join(dir, 'big-pack.txt')
      writeFileSync(packFile, 'a'.repeat(9000))
      const { exec } = runWorker(dir, { packFile, prompt: 'go' })
      const prompt = exec.calls[0].args[2]
      assert.match(prompt, /--- Context Pack ---/)
      assert.ok(prompt.includes('a'.repeat(8000)))
      assert.ok(!prompt.includes('a'.repeat(8001)))
    })
  })

  test('a missing pack file is ignored without error', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { exec } = runWorker(dir, { packFile: join(dir, 'absent.txt'), prompt: 'go' })
      assert.equal(exec.calls.length, 1)
      assert.ok(!exec.calls[0].args[2].includes('--- Context Pack ---'))
      assert.match(exec.calls[0].args[2], /--- Task ---\ngo$/)
    })
  })

  test('an empty pack file adds no context section', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const packFile = join(dir, 'empty-pack.txt')
      writeFileSync(packFile, '')
      const { exec } = runWorker(dir, { packFile, prompt: 'go' })
      assert.ok(!exec.calls[0].args[2].includes('--- Context Pack ---'))
    })
  })

  test('omits the task section when the prompt is empty', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { exec } = runWorker(dir)
      assert.equal(
        exec.calls[0].args[2],
        expectedPrompt({ revision: 5, selectedSlice: 'slice-a', task: null, pack: null })
      )
    })
  })

  test('invokes gemini-api generate with the prompt as one argument and bounded options', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { exec } = runWorker(dir, { prompt: 'hello world' })
      assert.equal(exec.calls.length, 1)
      const { command, args, options } = exec.calls[0]
      assert.equal(command, 'gemini-api')
      assert.equal(args.length, 3)
      assert.equal(args[0], 'generate')
      assert.equal(args[1], '--prompt')
      assert.equal(args[2], expectedPrompt({ revision: 5, selectedSlice: 'slice-a', task: 'hello world' }))
      assert.deepEqual(options, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000
      })
    })
  })

  test('appends the --model override after the prompt when provided', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { exec } = runWorker(dir, { prompt: 'p', model: 'gemini-2.0-flash' })
      assert.deepEqual(exec.calls[0].args, [
        'generate',
        '--prompt',
        expectedPrompt({ revision: 5, selectedSlice: 'slice-a', task: 'p' }),
        '--model',
        'gemini-2.0-flash'
      ])
    })
  })

  test('trims CLI output and returns it as a string', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { res } = runWorker(dir, { execImpl: () => '\n\n  answer here  \n\n' })
      assert.equal(typeof res.output, 'string')
      assert.equal(res.output, 'answer here')
    })
  })

  test('coerces Buffer output from the CLI to a string', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { res } = runWorker(dir, { execImpl: () => Buffer.from('buffered\n') })
      assert.equal(res.output, 'buffered')
    })
  })

  test('maps a CLI crash to gemini_api_exec_failed with the error detail', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const exec = fakeExec(() => { throw new Error('spawn boom') })
      const res = runGeminiApiWorker({ dropboxDir: dir, exec, sync: true })
      assert.equal(res.ok, false)
      assert.equal(res.reason, 'gemini_api_exec_failed')
      assert.equal(res.detail, 'spawn boom')
      assert.equal(exec.calls.length, 1)
      assert.deepEqual(syncNotes(dir), [])
    })
  })

  test('a normal run leaves the Dropbox dir untouched and no lease behind', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      runWorker(dir, { prompt: 'p' })
      assert.deepEqual(readdirSync(dir).sort(), ['inbox-for-agent.md', 'status.json'])
      assert.equal(existsSync(join(dir, '.swarm-write-lease.json')), false)
    })
  })
})

describe('runGeminiApiWorker: sync notes', () => {
  test('sync publishes a lease-fenced note containing output, role and revision', (t) => {
    withDropbox(t, { revision: 9 }, (dir) => {
      const { res } = runWorker(dir, { prompt: 'p', sync: true, execImpl: () => 'RESULT: clean' })
      assert.equal(res.ok, true)
      assert.equal(res.sync.ok, true)
      assert.equal(res.sync.revision, 9)
      assert.match(res.sync.filename, /^gemini-api-sync-.*-IST\.md$/)
      const notes = syncNotes(dir)
      assert.equal(notes.length, 1)
      const content = readFileSync(join(dir, notes[0]), 'utf8')
      assert.match(content, /Based-On-Revision:\*\* `9`/)
      assert.match(content, /\*\*Role:\*\* `reviewer`/)
      assert.match(content, /\*\*Disposition:\*\* `UPDATE`/)
      assert.match(content, /RESULT: clean/)
      assert.equal(existsSync(join(dir, '.swarm-write-lease.json')), false)
    })
  })

  test('truncates the sync note body to 4000 characters but keeps the full output', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const output = 'x'.repeat(5000)
      const { res } = runWorker(dir, { sync: true, execImpl: () => output })
      assert.equal(res.output.length, 5000)
      const [note] = syncNotes(dir)
      const content = readFileSync(join(dir, note), 'utf8')
      assert.ok(content.includes('x'.repeat(4000)))
      assert.ok(!content.includes('x'.repeat(4001)))
    })
  })

  test('sync is skipped (no note) when the CLI returns only whitespace', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { res } = runWorker(dir, { sync: true, execImpl: () => '   \n\t\n' })
      assert.equal(res.ok, true)
      assert.equal(res.output, '')
      assert.equal(res.sync, null)
      assert.deepEqual(syncNotes(dir), [])
    })
  })

  test('does not write a sync note when sync is false', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { res } = runWorker(dir, { execImpl: () => 'output' })
      assert.equal(res.sync, null)
      assert.deepEqual(syncNotes(dir), [])
    })
  })

  test('a failed sync note does not fail the worker result', (t) => {
    withDropbox(t, { revision: 5 }, (dir) => {
      const { res } = runWorker(dir, {
        sync: true,
        execImpl: () => {
          cleanup(dir)
          return 'output after dir loss'
        }
      })
      assert.equal(res.ok, true)
      assert.equal(res.output, 'output after dir loss')
      assert.equal(res.sync.ok, false)
      assert.equal(res.sync.reason, 'dropbox_dir_missing')
    })
  })
})

describe('swarm-gemini-api.mjs CLI wiring', () => {
  test('--help exits 0 and documents the flags', () => {
    const res = runCli(['--help'])
    assert.equal(res.code, 0)
    assert.match(res.stdout, /Usage: node scripts\/swarm-gemini-api\.mjs \[options\]/)
    assert.match(res.stdout, /--role <planner\|reviewer\|discoverer>/)
    assert.match(res.stdout, /--json/)
  })

  test('exits 2 with an error line when the Dropbox dir is missing', () => {
    const res = runCli(['--dir', join(ROOT, 'missing-dropbox-cli')])
    assert.equal(res.code, 2)
    assert.match(res.stdout, /^error: dropbox_dir_missing\n$/)
  })

  test('--json emits a parseable error object and exits 2', () => {
    const missing = join(ROOT, 'missing-dropbox-json')
    const res = runCli(['--dir', missing, '--json'])
    assert.equal(res.code, 2)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.reason, 'dropbox_dir_missing')
    assert.equal(parsed.dir, missing)
  })

  test('exits 2 for a disallowed role without invoking gemini-api', (t) => {
    withDropbox(t, { revision: 3 }, (dir) => {
      const res = runCli(['--dir', dir, '--role', 'admin'])
      assert.equal(res.code, 2)
      assert.match(res.stdout, /^error: disallowed_role:admin\n$/)
    })
  })
})
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSession, runSession, validateSession } from '../scripts/swarm-session.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/swarm-session.mjs', import.meta.url))
const PET_KEYS = ['PET_EXECUTION_ID', 'PET_TASK_ID', 'PET_TOOL_RUN_ID', 'PET_AGENT_RUN_ID']
const NOW = '2026-12-09T00:00:00.000Z'

function tmpDir(t, prefix = 'swarm-session-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Deterministically control PET_* env (createSession reads it) and restore after.
function petEnv(t, vars = {}) {
  const saved = Object.fromEntries(PET_KEYS.map((k) => [k, process.env[k]]))
  for (const k of PET_KEYS) delete process.env[k]
  Object.assign(process.env, vars)
  t.after(() => {
    for (const k of PET_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
}

function baseInput(overrides = {}) {
  return {
    now: NOW,
    session_id: 'session-1',
    provider: 'opencode',
    cli: 'opencode',
    model: 'test-model',
    project_id: 'proj-1',
    task_id: '42',
    run_id: 'run-1',
    ...overrides
  }
}

function validSession(overrides = {}) {
  const s = createSession(baseInput())
  return { ...s, ...overrides }
}

function clone(s) {
  return JSON.parse(JSON.stringify(s))
}

function createArgs(extra = []) {
  return [
    'create', '--output', 'session.json',
    '--provider', 'opencode', '--cli', 'opencode', '--model', 'test-model',
    '--project', 'proj-1', '--task', '7', '--run', 'run-1',
    ...extra
  ]
}

describe('swarm-session.mjs / createSession + validateSession', () => {
  test('createSession builds a valid session with defaults and numeric task_id', (t) => {
    petEnv(t)
    const s = createSession(baseInput({ parent_session_id: 'parent-9' }))
    assert.equal(validateSession(s), true)
    assert.deepEqual(
      {
        schema_version: s.schema_version, session_id: s.session_id, provider: s.provider,
        cli: s.cli, model: s.model, project_id: s.project_id, task_id: s.task_id,
        run_id: s.run_id, created_at: s.created_at, updated_at: s.updated_at,
        lineage: s.lineage, capabilities: s.capabilities
      },
      {
        schema_version: '1.0.0', session_id: 'session-1', provider: 'opencode',
        cli: 'opencode', model: 'test-model', project_id: 'proj-1', task_id: 42,
        run_id: 'run-1', created_at: NOW, updated_at: NOW,
        lineage: { parent_session_id: 'parent-9' },
        capabilities: { resume: 'unknown', export: 'unknown', import: 'unknown' }
      }
    )
    assert.equal('execution_context' in s, false)
    // Parent defaults to null when omitted.
    assert.equal(createSession(baseInput()).lineage.parent_session_id, null)
  })

  test('createSession attaches execution_context only when PET_EXECUTION_ID is set', (t) => {
    petEnv(t, {
      PET_EXECUTION_ID: 'exec-1', PET_TASK_ID: '99',
      PET_TOOL_RUN_ID: 'tool-1', PET_AGENT_RUN_ID: 'agent-1'
    })
    const s = createSession(baseInput())
    assert.equal(validateSession(s), true)
    assert.deepEqual(s.execution_context, {
      task_id: 99, execution_id: 'exec-1', tool_run_id: 'tool-1',
      agent_run_id: 'agent-1', session_id: 'session-1'
    })
    // Fallbacks: task from input, optional run ids null.
    petEnv(t, { PET_EXECUTION_ID: 'exec-2' })
    assert.deepEqual(createSession(baseInput()).execution_context, {
      task_id: 42, execution_id: 'exec-2', tool_run_id: null,
      agent_run_id: null, session_id: 'session-1'
    })
  })

  test('validateSession rejects missing or extra top-level properties', (t) => {
    petEnv(t)
    assert.equal(validateSession(validSession()), true)
    assert.equal(validateSession(validSession({
      execution_context: { task_id: 42, execution_id: 'exec-1' }
    })), true)
    const missing = clone(validSession())
    delete missing.model
    assert.throws(() => validateSession(missing), /session_properties_invalid/)
    assert.throws(() => validateSession({ ...validSession(), extra: true }), /session_properties_invalid/)
    assert.throws(() => validateSession(null), /session_properties_invalid/)
    assert.throws(() => validateSession(undefined), /session_properties_invalid/)
  })

  test('validateSession rejects invalid identity, lineage, capabilities, and execution_context', (t) => {
    petEnv(t)
    const bad = (mutate) => { const s = clone(validSession()); mutate(s); return s }
    assert.throws(() => validateSession(bad((s) => { s.schema_version = '2.0.0' })), /session_identity_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.session_id = '' })), /session_identity_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.task_id = 1.5 })), /session_identity_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.task_id = '42' })), /session_identity_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.run_id = '' })), /session_identity_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.lineage = null })), /session_lineage_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.lineage.parent_session_id = 42 })), /session_lineage_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.capabilities.resume = 'yes' })), /session_capability_invalid/)
    assert.throws(() => validateSession(bad((s) => { delete s.capabilities.import })), /session_capability_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.execution_context = { task_id: '42', execution_id: 'e' } })), /session_execution_context_invalid/)
    assert.throws(() => validateSession(bad((s) => { s.execution_context = { task_id: 42, execution_id: 1 } })), /session_execution_context_invalid/)
  })
})

describe('swarm-session.mjs / runSession', () => {
  test('create writes a 0600 session file (creating dirs) and status round-trips it', (t) => {
    petEnv(t)
    const root = tmpDir(t)
    const res = runSession([
      'create', '--output', 'nested/deep/session.json',
      '--provider', 'opencode', '--cli', 'opencode', '--model', 'test-model',
      '--project', 'proj-1', '--task', '7', '--run', 'run-1'
    ], root)
    assert.deepEqual(res, {
      created: true,
      capabilities: { resume: 'unknown', export: 'unknown', import: 'unknown' },
      execution_context: null
    })
    const file = join(root, 'nested/deep/session.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(validateSession(stored), true)
    assert.equal(stored.task_id, 7)
    assert.deepEqual(runSession(['status', 'nested/deep/session.json'], root), {
      valid: true, session_id: stored.session_id,
      capabilities: stored.capabilities, execution_context: null
    })
  })

  test('create refuses an existing target without --overwrite and replaces it with it', (t) => {
    petEnv(t)
    const root = tmpDir(t)
    runSession(createArgs(), root)
    assert.throws(() => runSession(createArgs(), root), /session_target_exists/)
    // --overwrite as a trailing boolean flag enables replacement.
    const res = runSession([...createArgs(), '--overwrite'], root)
    assert.equal(res.created, true)
    assert.equal(existsSync(join(root, 'session.json')), true)
  })

  test('create names the first missing argument and unknown commands are unsupported', (t) => {
    petEnv(t)
    const root = tmpDir(t)
    assert.throws(() => runSession(['create', '--provider', 'p'], root), /session_argument_missing:output/)
    assert.throws(() => runSession(['create', '--output', 's.json'], root), /session_argument_missing:provider/)
    assert.throws(
      () => runSession(['create', '--output', 's.json', '--provider', 'p', '--cli', 'c', '--model', 'm', '--project', 'pr', '--task', '1'], root),
      /session_argument_missing:run/
    )
    assert.deepEqual(readdirSync(root), [])
    assert.throws(() => runSession(['bogus'], root), /session_command_unsupported/)
    assert.throws(() => runSession([], root), /session_command_unsupported/)
  })

  test('export/import copy metadata, require --output, and resume fails closed by capability', (t) => {
    petEnv(t)
    const root = tmpDir(t)
    runSession(createArgs(), root)
    const original = JSON.parse(readFileSync(join(root, 'session.json'), 'utf8'))

    assert.deepEqual(runSession(['export', 'session.json', '--output', 'exported.json'], root), { metadata_only: true, operation: 'export' })
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'exported.json'), 'utf8')), original)
    assert.deepEqual(runSession(['import', 'exported.json', '--output', 'reimported.json'], root), { metadata_only: true, operation: 'import' })
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'reimported.json'), 'utf8')), original)

    assert.throws(() => runSession(['export', 'session.json'], root), /session_output_required/)
    assert.throws(() => runSession(['resume', 'session.json'], root), /native_resume_capability_not_verified/)

    const verified = { ...clone(original), capabilities: { resume: 'verified', export: 'unsupported', import: 'unknown' } }
    writeFileSync(join(root, 'verified.json'), JSON.stringify(verified))
    assert.throws(() => runSession(['resume', 'verified.json'], root), /native_resume_adapter_not_implemented/)
  })

  test('runSession rejects traversal, absolute, backslash, dot-segment, and symlink paths', (t) => {
    petEnv(t)
    const root = tmpDir(t)
    for (const p of ['../evil.json', '/abs.json', 'a\\b.json', './s.json', 'a//b.json', 'a/../b.json']) {
      assert.throws(() => runSession(['status', p], root), /session_path_rejected/, p)
    }
    assert.throws(() => runSession(['status'], root), /session_path_rejected/)

    // Symlinked directory segment and symlinked file are both rejected.
    const realDir = join(root, 'real')
    mkdirSync(realDir, { recursive: true })
    writeFileSync(join(realDir, 's.json'), JSON.stringify(validSession()))
    symlinkSync(realDir, join(root, 'linkdir'), 'dir')
    symlinkSync(join(realDir, 's.json'), join(root, 'link.json'))
    assert.throws(() => runSession(['status', 'linkdir/s.json'], root), /session_symlink_rejected/)
    assert.throws(() => runSession(['status', 'link.json'], root), /session_symlink_rejected/)
    assert.throws(() => runSession([
      'create', '--output', 'linkdir/new.json',
      '--provider', 'opencode', '--cli', 'opencode', '--model', 'test-model',
      '--project', 'proj-1', '--task', '7', '--run', 'run-1'
    ], root), /session_symlink_rejected/)
  })
})

describe('swarm-session.mjs / CLI', () => {
  test('CLI exits 2 with the error on stderr for an unsupported command', (t) => {
    const root = tmpDir(t)
    const res = spawnSync(process.execPath, [SCRIPT, 'bogus'], { encoding: 'utf8', cwd: root })
    assert.equal(res.status, 2)
    assert.equal(res.stdout, '')
    assert.match(res.stderr, /session_command_unsupported/)
    assert.deepEqual(readdirSync(root), [])
  })
})

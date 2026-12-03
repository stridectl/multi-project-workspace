import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runGeminiApiWorker } from '../../../../scripts/swarm-gemini-api.mjs'

function setupDropbox(status = 'ACTIVE') {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-gemini-api-'))
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ revision: 71, state: 'idle' }), 'utf8')
  writeFileSync(join(dir, 'inbox-for-agent.md'), `- **Based-On-Revision:** \`71\`\n- **Status:** \`${status}\`\n- **Selected Slice:** \`disc-test-1\`\n`, 'utf8')
  return dir
}

test('runGeminiApiWorker skips API call when inbox is IDLE and refuses mutating roles', () => {
  const dir = setupDropbox('IDLE')
  let called = false
  try {
    const idleRes = runGeminiApiWorker({
      role: 'reviewer',
      dropboxDir: dir,
      exec: () => { called = true; return 'should-not-run' }
    })
    assert.equal(idleRes.ok, true)
    assert.equal(idleRes.skipped, true)
    assert.equal(idleRes.disposition, 'NO_UPDATE')
    assert.equal(called, false)

    const badRole = runGeminiApiWorker({ role: 'implementer', dropboxDir: dir })
    assert.equal(badRole.ok, false)
    assert.match(badRole.reason, /disallowed_role:implementer/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runGeminiApiWorker invokes gemini-api on ACTIVE slice and publishes lease-fenced Dropbox sync note', () => {
  const dir = setupDropbox('ACTIVE')
  try {
    const calls = []
    const res = runGeminiApiWorker({
      role: 'planner',
      prompt: 'Evaluate disc-test-1',
      dropboxDir: dir,
      sync: true,
      exec: (cmd, args) => {
        calls.push({ cmd, args })
        return 'Verified plan: promote disc-test-1 to task.'
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.skipped, false)
    assert.equal(res.agent, 'gemini-api')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, 'gemini-api')
    assert.equal(res.sync?.ok, true)
    assert.match(res.sync?.filename || '', /^gemini-api-sync-/)
    assert.match(readFileSync(res.sync.path, 'utf8'), /Verified plan: promote disc-test-1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverCandidates } from '../scripts/swarm-discover.mjs'

function makeWorkspace(coreSource) {
  const root = mkdtempSync('/tmp/swarm-core-quota-')
  const repo = join(root, 'agents')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'core.py'), coreSource)
  return root
}

test('swarm-discover flags quota parsers that route JSON arrays through CSV parsing', () => {
  const root = makeWorkspace(`def _parse_remaining_quota(raw_quota):\n    if raw_quota.startswith("{"):\n        return json.loads(raw_quota)\n`)
  try {
    const candidates = discoverCandidates({ repoDir: root, splitBrain: false, githubIssues: false })
    const finding = candidates.find((candidate) => candidate.taskId === 'disc-agents-quota-json-array-parser')
    assert.ok(finding)
    assert.equal(finding.source, 'core_quota_json_detector')
    assert.deepEqual(finding.options, [])
    assert.equal(finding.state, 'open_discovery')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('swarm-discover accepts quota parsers that recognize JSON arrays', () => {
  const root = makeWorkspace(`def _parse_remaining_quota(raw_quota):\n    if raw_quota.startswith(("{", "[")):\n        return json.loads(raw_quota)\n`)
  try {
    const candidates = discoverCandidates({ repoDir: root, splitBrain: false, githubIssues: false })
    assert.equal(candidates.some((candidate) => candidate.taskId === 'disc-agents-quota-json-array-parser'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

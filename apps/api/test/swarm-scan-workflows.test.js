import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanWorkspaceWorkflows } from '../../../scripts/swarm-scan-workflows.mjs'

test('swarm-scan-workflows: detects portable scripts, hardcoded paths, and cross-repo duplicates at $0 tokens', () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-scan-'))
  try {
    mkdirSync(join(root, 'repo-a/scripts'), { recursive: true })
    mkdirSync(join(root, 'repo-b/scripts'), { recursive: true })
    writeFileSync(
      join(root, 'repo-a/scripts/deploy.sh'),
      '#!/usr/bin/env bash\nset -e\necho "$SWARM_STATE_DIR" --json\n'
    )
    writeFileSync(
      join(root, 'repo-b/scripts/deploy.sh'),
      '#!/usr/bin/env bash\ncd /home/alice/repo-b\n'
    )

    const report = scanWorkspaceWorkflows({ rootDir: root })
    assert.equal(report.ok, true)
    assert.equal(report.summary.llmTokensUsed, 0)
    assert.equal(report.summary.reposScanned, 2)
    assert.equal(report.summary.totalCandidates, 2)
    assert.equal(report.summary.withHardcodedPaths, 1)
    assert.equal(report.summary.crossRepoDuplicateGroups, 1)
    assert.equal(report.duplicates[0].stem, 'deploy')
    assert.ok(report.criticalForAi.some((c) => c.repo === 'repo-b' && c.hardcodedPaths === 1))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

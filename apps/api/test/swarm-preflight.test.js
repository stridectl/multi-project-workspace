import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPreflight, redactSecrets } from '../../../scripts/swarm-preflight.mjs'

test('swarm-preflight translates canonical phrases, detects matches, redacts secrets, and allows new artifacts', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'swarm-preflight-test-'))
  try {
    // 1. Isolated workspace with one existing script
    const wsRoot = join(tmp, 'ws')
    mkdirSync(join(wsRoot, 'demo-repo', 'scripts'), { recursive: true })
    writeFileSync(
      join(wsRoot, 'demo-repo', 'scripts', 'swarm-lifecycle.mjs'),
      '#!/usr/bin/env node\nconsole.log("graceful stop drain --json")\n'
    )

    // 2. Isolated log dir with a prior prompt containing a fake secret
    const logDir = join(tmp, 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      join(logDir, 'session-1.jsonl'),
      JSON.stringify({
        role: 'user',
        text: 'Please enforce graceful stop drain mechanically, and ignore sk-secret1234567890abcd token'
      }) + '\n'
    )

    // Case A: extend-existing (matches glossary + codebase + prompt history, redacts secret)
    const hit = runPreflight('graceful stop mechanically', {
      rootDir: wsRoot,
      logDirs: [logDir]
    })
    assert.equal(hit.ok, true)
    assert.equal(hit.recommendation, 'extend-existing')
    assert.equal(hit.llmTokensUsed, 0)
    assert.ok(hit.translatedTerms.some((t) => t.id === 'mechanical-verification'))
    assert.ok(hit.translatedTerms.some((t) => t.id === 'graceful-stop-drain'))
    assert.ok(hit.existingCodeMatches.some((m) => m.path.includes('swarm-lifecycle.mjs')))
    assert.equal(hit.promptHistory.scannedFiles, 1)
    assert.equal(hit.promptHistory.matches.length, 1)
    assert.ok(!hit.promptHistory.matches[0].snippet.includes('sk-secret1234567890abcd'))
    assert.ok(hit.promptHistory.matches[0].snippet.includes('[REDACTED]'))

    // Case B: new-artifact-ok (no glossary, codebase, or log matches)
    const miss = runPreflight('quantum-flux-capacitor-xyz', {
      rootDir: wsRoot,
      logDirs: [logDir]
    })
    assert.equal(miss.ok, true)
    assert.equal(miss.recommendation, 'new-artifact-ok')
    assert.equal(miss.translatedTerms.length, 0)
    assert.equal(miss.existingCodeMatches.length, 0)
    assert.equal(miss.promptHistory.matches.length, 0)

    // Secret redaction helper check
    assert.equal(redactSecrets('token=ghp_1234567890abcdef123456'), 'token=[REDACTED]')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

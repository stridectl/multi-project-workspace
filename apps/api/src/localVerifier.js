// Objective: Run allowlisted deterministic checks in bounded subprocesses.
// Requirements: Only fixed commands from the allowlist run; every run has a timeout and captured output.
// Decisions: spawn without a shell so request bodies can never inject commands; checks run sequentially and resolve to structured pass, fail, timeout, or error states.
// Relevant Files: apps/api/src/localVerifier.js, apps/api/src/app.js, apps/api/test/verifier.test.js
// Important Context: User file. Deliberately separate from the model registry: verification is deterministic, not an LLM backend.
// Work State: Completed: Implemented; Active: None; Blocked: None; Next Move: Maintain as needed.
import { spawn } from 'node:child_process'

import {
  DEFAULT_CHECKS,
  VerificationError,
  appendBoundedOutput,
  classifyCheckState,
  listCheckDescriptors,
  selectRequestedChecks,
} from './localVerifierCore.js'

export { DEFAULT_CHECKS, MAX_OUTPUT_LENGTH, VerificationError } from './localVerifierCore.js'

export function createLocalVerifier({ rootDir, checks = DEFAULT_CHECKS } = {}) {
  if (!rootDir || typeof rootDir !== 'string') {
    throw new VerificationError('A local verifier requires a repository root directory.')
  }

  function listChecks() {
    return listCheckDescriptors(checks)
  }

  function runCheck(check) {
    return new Promise((resolve) => {
      const startedAt = Date.now()
      let output = ''
      let truncated = false
      const append = (chunk) => {
        const next = appendBoundedOutput(output, chunk)
        output = next.output
        truncated = truncated || next.truncated
      }
      let timedOut = false
      const child = spawn(check.command, check.args, {
        cwd: rootDir,
        env: { ...process.env, ...check.env },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, check.timeoutMs)
      child.stdout.on('data', append)
      child.stderr.on('data', append)
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({
          id: check.id,
          title: check.title,
          state: 'error',
          exitCode: null,
          signal: null,
          durationMs: Date.now() - startedAt,
          output,
          outputTruncated: truncated,
          error: error.message
        })
      })
      child.on('close', (exitCode, signal) => {
        clearTimeout(timer)
        resolve({
          id: check.id,
          title: check.title,
          state: classifyCheckState({ exitCode, timedOut }),
          exitCode,
          signal: signal ?? null,
          durationMs: Date.now() - startedAt,
          output,
          outputTruncated: truncated
        })
      })
    })
  }

  async function runChecks(requestedChecks) {
    const selected = selectRequestedChecks(checks, requestedChecks)
    const results = []
    for (const check of selected) {
      results.push(await runCheck(check))
    }
    return {
      passed: results.length > 0 && results.every((result) => result.state === 'pass'),
      results
    }
  }

  return { listChecks, runChecks }
}

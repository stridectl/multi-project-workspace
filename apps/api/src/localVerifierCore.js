// Objective: Pure local-verifier algebra - the fixed check allowlist, bounded output, selection and state classification.
// Requirements: Zero host I/O. Check ids, output chunks and exit facts are values; the adapter owns subprocesses and timers.
// Relevant Files: apps/api/src/localVerifier.js (adapter), apps/api/src/localVerifierCore.js
// Important Context: Extracted from the user file localVerifier.js without behavior change.

export const MAX_OUTPUT_LENGTH = 64 * 1024

/**
 * Fixed allowlist of deterministic checks. Request bodies select entries by
 * id and can never supply commands, arguments, or timeouts of their own.
 * There is no typecheck entry because the workspace has no typecheck step.
 */
export const DEFAULT_CHECKS = [
  {
    id: 'lint',
    title: 'Lint',
    command: 'npm',
    args: ['run', 'lint'],
    timeoutMs: 120000
  },
  {
    id: 'web-tests',
    title: 'Web tests',
    command: 'npm',
    args: ['test', '--workspace', 'apps/web'],
    timeoutMs: 300000
  },
  {
    id: 'api-tests',
    title: 'API tests',
    command: 'npm',
    args: ['test', '--workspace', 'apps/api'],
    timeoutMs: 300000
  },
  {
    id: 'python-tests',
    title: 'Python tests',
    command: 'uv',
    args: ['run', '--project', 'apps/python', 'python', '-m', 'unittest', 'discover', '-s', 'apps/python/tests'],
    timeoutMs: 300000,
    env: { PYTHONPATH: 'apps/python/src' }
  },
  {
    id: 'build',
    title: 'Web build',
    command: 'npm',
    args: ['run', 'build'],
    timeoutMs: 300000
  }
]

export class VerificationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'VerificationError'
  }
}


/**
 * Append one output chunk without exceeding the cap. Returns the next output
 * and whether this chunk was truncated.
 */
export function appendBoundedOutput(output, chunk, maxLength = MAX_OUTPUT_LENGTH) {
  if (output.length >= maxLength) return { output, truncated: true }
  const text = chunk.toString('utf8')
  if (output.length + text.length > maxLength) {
    return { output: output + text.slice(0, maxLength - output.length), truncated: true }
  }
  return { output: output + text, truncated: false }
}

/** Descriptor view of the allowlisted checks (no env or hidden fields). */
export function listCheckDescriptors(checks = DEFAULT_CHECKS) {
  return checks.map(({ id, title, command, args, timeoutMs }) => ({ id, title, command, args, timeoutMs }))
}

/**
 * Resolve requested check ids against the allowlist: undefined means all,
 * duplicates collapse, unknown ids fail with the historical message.
 */
export function selectRequestedChecks(checks, requestedChecks) {
  if (requestedChecks === undefined) return checks
  if (!Array.isArray(requestedChecks) || requestedChecks.some((id) => typeof id !== 'string')) {
    throw new VerificationError('checks must be an array of check ids.')
  }
  const known = new Map(checks.map((check) => [check.id, check]))
  const unknown = requestedChecks.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new VerificationError(
      `Unknown check: ${unknown.join(', ')}. Allowed checks: ${checks.map((check) => check.id).join(', ')}.`
    )
  }
  return [...new Set(requestedChecks)].map((id) => known.get(id))
}

/** Terminal state for a finished check. */
export function classifyCheckState({ exitCode, timedOut }) {
  if (timedOut) return 'timeout'
  return exitCode === 0 ? 'pass' : 'fail'
}

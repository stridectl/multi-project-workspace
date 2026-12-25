// Objective: Pure queue-run CLI grammar - boolean/value flags and argument parsing.
// Requirements: Zero host I/O. Unknown-option handling is an injected callback.
// Relevant Files: scripts/swarm-queue-run.mjs (adapter), scripts/swarm-queue-core.mjs
// Important Context: Extracted from the user file swarm-queue-run.mjs without behavior change.

const QUEUE_RUN_BOOL_FLAGS = new Set(['json', 'dry-run', 'allow-publish', 'once', 'execute', 'registry-sync', 'no-registry-sync'])
const QUEUE_RUN_VALUE_FLAGS = new Set([
  'state-dir', 'queue-dir', 'quota-ledger-dir', 'registry', 'wrapper',
  'verdict-file', 'verdict-inbox', 'repository', 'quota-pool', 'calls-in-window',
  'task-id', 'session', 'cli', 'provider', 'model', 'prompt',
  'workspace-root', 'dispatch-policy-file'
])

export function parseQueueRunArgs(args, { strict, onUnknown = () => {} } = {}) {
  const opts = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) continue // positional args unchanged
    const name = a.slice(2)
    if (QUEUE_RUN_BOOL_FLAGS.has(name)) opts[name] = true
    else if (QUEUE_RUN_VALUE_FLAGS.has(name)) opts[name] = args[++i]
    else if (strict) {
      onUnknown(a)
    } else {
      // Lenient for imports: unknown flags keep the old ignore-and-store behavior.
      opts[name] = args[++i]
    }
  }
  return opts
}

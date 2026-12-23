import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))
const BARREL = join(ROOT, 'apps', 'api', 'src', 'toolchain', 'dispatch', 'core', 'index.js')

const EXPECTED_EXPORTS = [
  'ACTION_CLASSES', 'ACTIVE_STATES', 'AUTHORITY_SCHEMA', 'CONTRACTS', 'DISCOVERY_ORIGINS', 'DISCOVERY_STATES', 'LEASE_SCHEMA',
  'NON_AUTHORITY_STAMP', 'PERMISSION_CLASSES', 'READINESS_SCHEMA', 'RESTING_STATES', 'TERMINAL_STATES',
  'VERIFICATION_VERDICTS', 'VERIFIER_KINDS', 'WORK_KINDS', 'WORK_STORES',
  'buildQueueDescriptor', 'canBootstrapProviderHealth', 'canonicalContentHash', 'classifyReadinessDeferral',
  'contractFingerprint', 'deriveIdempotencyKey', 'eligibleBoardTask',
  'evaluateAuthorizationDecision', 'evaluateInFlight', 'evaluateSwarmReadiness', 'filterActiveSupervisorSessions',
  'isActive', 'isReconcilable', 'isResting', 'isTerminal',
  'normalizeDiscoveryEvidence', 'normalizeExecutionRequest', 'normalizeExecutionResult', 'normalizeModelIdentity',
  'normalizePlanEnvelope', 'normalizePlannerExecutionRequest', 'normalizePriority',
  'normalizeReviewVerdict', 'normalizeWorkReference', 'parseAgyUsage', 'validateProjectSlug',
  'LATENCY_TARGET_MS', 'PERFORMANCE_COMPONENT_WEIGHTS', 'PERFORMANCE_PRIOR_SAMPLES',
  'PERFORMANCE_PRIOR_SCORE', 'PERFORMANCE_WINDOW_WEIGHTS', 'RESERVE_DURATION_MS',
  'ROUND_DURATION_MS', 'SEGMENT_COUNT', 'SEGMENT_DURATION_MS',
  'buildSegmentSchedule', 'scorePoolPerformance',
  'LEVEL_ORDER', 'PC_ORDER', 'VALID_LEVELS', 'VALID_PERMISSION_CLASSES', 'VALID_PROVENANCE', 'VALID_SOURCES',
  'evaluate', 'isValidLevel', 'isValidPermissionClass', 'isValidProvenance', 'isValidSource', 'normalizeReference',
  'AGENT_AGENT_STATES', 'AGENT_MESSAGE_KINDS', 'AGENT_MESSAGE_STATES', 'AGENT_ROLES', 'AGENT_RUN_STATES', 'AGENT_TASK_OP_KINDS',
  'createAdaptiveCpuLimit', 'createModelMetrics',
  'normalizeIntent', 'resolveScript', 'scoreScriptIntent', 'validateScriptInput',
  'COST_TIER_BONUS', 'PRIORITY_WEIGHTS', 'classifyOutcome', 'pinnedQuotaPoolOf', 'rankTasks', 'scoreTask', 'selectParallelBatch',
  'DEFAULT_FIVE_HOUR_CAPS', 'WINDOW_DURATION_MS', 'evaluateFiveHourCap', 'evaluatePoolPacing', 'rankPoolsByPacing',
  'CAPABILITY_MANIFEST_OWNER', 'CAPABILITY_MANIFEST_SCHEMA', 'CLI_COMMAND_SPECS', 'CLI_VERIFIED_AT', 'buildCapabilityManifest',
  'buildCliCommand',
  'isCliBinaryAvailableCore', 'resolveCliBinaryCore',
  'assertSwarmAgentAuthorization', 'createSwarmModelAuthorization',
  'buildWorkerHandoffPrefix', 'computeCacheFingerprint', 'detectCacheDrift', 'formatCompactHandoffPrefix', 'getLatestSessionHandoff',
  'BILLING_RANK', 'billingRank', 'compareRosterCandidates', 'modelProviderKey', 'quotaScopeForModel',
  'AGY_POOL_DEFAULT_MODELS', 'AGY_QUOTA_POOLS', 'EXTERNAL_MODEL_DEFINITIONS', 'GEMINI_API_FREE_TIER_MODELS', 'LOCAL_MODEL_DEFINITIONS', 'OPENCODE_PROVIDERS', 'SERVERLESS_MODEL_DEFINITION',
  'estimateGeminiPaidCostMicros', 'resolveQuotaProfiles', 'snapshotEnv',
  'DEFAULT_COMPACT_THRESHOLDS', 'applyCompactPrefix', 'compactTurns', 'contextBudget', 'isCanonicalEnvelope', 'parseJsonl', 'verifyCompactionIntegrity',
  'allowedAgentEdge', 'canonicalJson', 'describeFallback', 'fallbackAllowed', 'fallbackCandidates',
  'isFallbackEligible', 'isTerminalRunState', 'isValidAgentName', 'parseFallbackChain',
  'redactSecrets', 'validateAgentSpec', 'validateEnvelope', 'validateRunInput',
  'compositeKeyFor', 'normalizeCompositeKey', 'sessionIdOfCompositeKey',
  'DEFAULT_IMPROVE_THRESHOLDS', 'FAILURE_CLASS_REMEDIATION', 'PROGRESSIVE_LOOP_SCHEMA', 'evaluateProgressiveLoop'
]
const FORBIDDEN_SPECIFIERS = new Set([
  'node:fs', 'node:child_process', 'node:http', 'node:https', 'node:net', 'pg'
])

// Host-confined functions: the only places host imports or clocks may appear.
const HOST_CONFINED = new Map([
  ['apps/api/src/toolchain/dispatch/cas-state.js', ['export function assertCurrentLease']],
  ['apps/api/src/toolchain/dispatch/case-task-lifecycle.js', ['function nowIso']]
])

const FS_BINDINGS = [
  'mkdirSync', 'openSync', 'readFileSync', 'renameSync', 'rmSync', 'statSync',
  'unlinkSync', 'writeFileSync', 'closeSync', 'existsSync', 'lstatSync',
  'readdirSync', 'realpathSync', 'copyFileSync', 'appendFileSync'
]

function specifiersOf(source) {
  const specs = []
  const re = /(?:from\s+|import\s+)['"]([^'"]+)['"]/g
  let match
  while ((match = re.exec(source))) specs.push(match[1])
  return specs
}

function buildGraph(entry) {
  const graph = new Map()
  const hostImports = []
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop()
    if (graph.has(file)) continue
    const source = readFileSync(file, 'utf8')
    graph.set(file, source)
    for (const spec of specifiersOf(source)) {
      if (!spec.startsWith('.')) {
        if (FORBIDDEN_SPECIFIERS.has(spec)) hostImports.push({ file: relative(ROOT, file), spec })
        continue
      }
      const target = resolve(dirname(file), spec)
      assert.ok(target.startsWith(ROOT + sep), `${relative(ROOT, file)} imports ${spec}, escaping the repository`)
      assert.ok(existsSync(target), `${relative(ROOT, file)} imports ${spec}, which does not resolve`)
      queue.push(target)
    }
  }
  return { graph, hostImports }
}

/** [start, end) line range of a top-level function by brace matching. */
function rangeOf(lines, marker) {
  const start = lines.findIndex((line) => line.startsWith(marker))
  assert.ok(start >= 0, `marker not found: ${marker}`)
  let depth = 0
  let opened = false
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === '{') { depth++; opened = true } else if (ch === '}') depth--
    }
    if (opened && depth === 0) return [start, i + 1]
  }
  return [start, lines.length]
}

function importLineSet(lines) {
  const set = new Set()
  let inImport = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*import\b/.test(line)) inImport = true
    if (inImport) set.add(i)
    if (inImport && /from\s+['"][^'"]+['"]\s*;?\s*$/.test(line)) inImport = false
  }
  return set
}

const { graph, hostImports } = buildGraph(BARREL)
const linesOf = (file) => graph.get(join(ROOT, file)).split('\n')

test('core barrel exports exactly the audited pure surface', async () => {
  const mod = await import(pathToFileURL(BARREL).href)
  assert.deepEqual(Object.keys(mod).sort(), [...EXPECTED_EXPORTS].sort())
})

test('core graph is repo-contained and stays in the declared pure roots', () => {
  // Pure modules may live at the src root; anything host-shaped may not enter.
  const allowed = (rel) =>
    rel.startsWith('apps/api/src/toolchain/dispatch/') ||
    rel === 'apps/api/src/agentProtocol.js' ||
    rel === 'apps/api/src/modelFallback.js' ||
    rel === 'apps/api/src/adaptiveCpuLimit.js' ||
    rel === 'apps/api/src/modelMetrics.js' ||
    rel === 'apps/api/src/agentScripts.js' ||
    rel === 'apps/api/src/swarmAuthorization.js' ||
    rel === 'apps/api/src/sessionCache.js' ||
    rel === 'apps/api/src/modelBudget.js' ||
    rel === 'apps/api/src/providerQuota.js' ||
    rel === 'apps/api/src/providerQuotaCore.js'
  const outside = [...graph.keys()].map((file) => relative(ROOT, file)).filter((rel) => !allowed(rel))
  assert.deepEqual(outside, [])
})

test('host imports appear only in declared host-confined modules', () => {
  for (const { file, spec } of hostImports) {
    assert.ok(HOST_CONFINED.has(file), `${file} must not import ${spec}`)
  }
})

test('host uses stay inside the confined functions', () => {
  for (const [file, markers] of HOST_CONFINED) {
    const lines = linesOf(file)
    const imports = importLineSet(lines)
    const ranges = markers.map((marker) => rangeOf(lines, marker))
    const inside = (i) => ranges.some(([start, end]) => i >= start && i < end)
    const isComment = (line) => /^\s*(?:\/\/|\/\*|\*)/.test(line)
    lines.forEach((line, i) => {
      if (imports.has(i) || isComment(line)) return
      for (const binding of FS_BINDINGS) {
        if (line.includes(binding)) assert.ok(inside(i), `${file}:${i + 1} uses ${binding} outside confined functions`)
      }
      if (line.includes('new Date(')) assert.ok(inside(i), `${file}:${i + 1} reads the wall clock outside nowIso`)
      if (line.includes('Date.now')) assert.match(line, /nowMs\s*=\s*Date\.now\(\)/, `${file}:${i + 1} uninjected Date.now`)
    })
  }
})

test('no process.env, Math.random, or randomUUID in the core graph', () => {
  for (const [file, source] of graph) {
    const rel = relative(ROOT, file)
    assert.ok(!source.includes('process.env'), `${rel} reads process.env`)
    assert.ok(!source.includes('Math.random'), `${rel} uses Math.random`)
    assert.ok(!source.includes('randomUUID'), `${rel} uses randomUUID`)
  }
})

test('barrel holds no logic', () => {
  const source = graph.get(BARREL)
  assert.ok(source)
  assert.doesNotMatch(source, /\bfunction\b|\bclass\b|=>/)
})

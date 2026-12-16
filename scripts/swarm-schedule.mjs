#!/usr/bin/env node
/**
 * SCHED-C-321 increment 1: dry-run mutation scheduler.
 *
 * Projects the swarm's work queue (board tasks + open cases) through the live
 * SP-009 prioritizer and the pool quota state, printing the ordered plan a
 * relay/overnight run would execute — WITHOUT executing anything. This is the
 * deterministic "what would the swarm do next" answer, readable before any
 * mutation is admitted.
 *
 * Useful ideas reused (not ported): SP-009 rankTasks (live module, same logic
 * the overnight loop uses), POOL_POLICY cost/limit facts, the case registry's
 * decision-ready ladder. Nothing is copied from archived repos.
 *
 * Pure core: projectSchedule() takes plain data and returns the plan; the CLI
 * only gathers that data and renders it. Never throws per-item.
 */
import { rankTasks, scoreTask } from '../apps/api/src/toolchain/dispatch/task-prioritizer.js'
import { dirname, resolve } from 'node:path'
import { statePaths } from './swarm-state-paths.mjs'
import { fileURLToPath } from 'node:url'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))

const CASE_STATUS_BOOST = Object.freeze({
  decision_ready: 45, // ready to decide+promote — mutation-imminent
  discussing: 20,
  investigating: 10,
  open: 5
})

/** Convert a case-registry row into a prioritizer-shaped work item. */
export function caseToWorkItem(caseRow) {
  if (!caseRow || !caseRow.case_id) return null
  const status = String(caseRow.status || 'open')
  const boost = CASE_STATUS_BOOST[status] ?? 0
  return {
    kind: 'case',
    id: caseRow.case_id,
    title: caseRow.title || caseRow.case_id,
    status,
    // Cases score above same-tier tasks when they are decision-ready: they
    // already carry validated options and evidence, so mutation cost is lowest.
    priority: boost >= 45 ? 'P1' : 'P2',
    blocker: false,
    unblocksCount: 0,
    replanCount: 0,
    costTier: 'daily',
    pinned: { entityKind: 'case', entityId: String(caseRow.case_id) },
    _caseBoost: boost
  }
}

/** Convert a board task row into a prioritizer-shaped work item. */
export function taskToWorkItem(taskRow) {
  if (!taskRow || taskRow.id == null) return null
  // Board priority values: urgent/high/medium/low -> SP-009 P-tiers.
  const pMap = { urgent: 'P0', high: 'P1', medium: 'P2', low: 'P3', p0: 'P0', p1: 'P1', p2: 'P2', p3: 'P3' }
  return {
    kind: 'task',
    id: `#${taskRow.id}`,
    title: taskRow.title || `#${taskRow.id}`,
    status: taskRow.status || 'in_progress',
    priority: pMap[String(taskRow.priority || '').toLowerCase()] || 'P2',
    blocker: false,
    unblocksCount: 0,
    replanCount: Number(taskRow.replan_count || 0) || 0,
    costTier: 'daily',
    pinned: { entityKind: 'task', entityId: String(taskRow.id) }
  }
}

/**
 * Build the ordered execution plan. `tasks` and `cases` are raw rows;
 * `poolBudgets` is { pool: { weeklyRemainingPct, conserve } }; items whose
 * pinned pool is near its known limit get a bottleneck annotation (and a
 * demotion, since they cannot actually run next).
 */
export function projectSchedule({ tasks = [], cases = [], poolBudgets = {}, lastUsedByPool = {} } = {}) {
  const items = [
    ...(Array.isArray(tasks) ? tasks.map(taskToWorkItem) : []),
    ...(Array.isArray(cases) ? cases.map(caseToWorkItem) : [])
  ].filter(Boolean)

  const poolOf = (item) => {
    if (item.kind === 'case') return 'gemini-api-key' // case ladder runs through the case/solve pool
    return null
  }

  const annotated = items.map((item) => {
    const pool = poolOf(item)
    const budget = pool ? poolBudgets[pool] : null
    const bottleneck = Boolean(budget && budget.limitKnown && Number(budget.weeklyRemainingPct ?? 100) < 10)
    return { ...item, pool, bottleneck }
  })

  // Bottlenecked items cannot be admitted next — demote below the actionable set
  // while keeping their order among themselves (rankTasks is the base ordering).
  const ranked = rankTasks(annotated.map(({ bottleneck, ...rest }) => ({ ...rest, blocker: rest.blocker || bottleneck })), { lastUsedByPool })
  const byId = new Map(annotated.map((i) => [`${i.pinned.entityKind}:${i.pinned.entityId}`, i]))
  const plan = ranked.map((item, idx) => {
    const full = byId.get(`${item.pinned.entityKind}:${item.pinned.entityId}`) || item
    return {
      rank: idx + 1,
      kind: full.kind,
      id: full.id,
      title: full.title,
      status: full.status,
      score: Math.round(Number(scoreTask({ ...full, blocker: full.blocker || full.bottleneck })) * 100) / 100,
      pool: full.pool,
      bottleneck: full.bottleneck || false
    }
  })

  const bottlenecks = {}
  for (const [pool, b] of Object.entries(poolBudgets)) {
    if (b?.limitKnown && Number(b.weeklyRemainingPct ?? 100) < 10) bottlenecks[pool] = { weeklyRemainingPct: b.weeklyRemainingPct }
  }
  return {
    projected: plan,
    counts: { tasks: Array.isArray(tasks) ? tasks.length : 0, cases: Array.isArray(cases) ? cases.length : 0, bottlenecked: plan.filter((p) => p.bottleneck).length },
    bottlenecks,
    mode: 'simulate'
  }
}

function parseArgs(argv) {
  const opts = { json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') opts.json = true
    else if (a === '--simulate') opts.simulate = true
    else if (a === '--help' || a === '-h') opts.help = true
  }
  return opts
}

export async function readStateCases({ env = process.env } = {}) {
  const { existsSync } = await import('node:fs')
  const paths = statePaths(env)
  const stateCasesDb = resolve(paths.casesDir, 'cases.sqlite')
  if (!existsSync(stateCasesDb)) {
    if (paths.layout === 'canonical') throw new Error('canonical_cases_database_missing')
    return []
  }
  const { inspectSqliteReadOnly } = await import('./read-only-sqlite.mjs')
  const { DatabaseSync } = await import('node:sqlite')
  const db = inspectSqliteReadOnly(stateCasesDb, DatabaseSync)
  try {
    const rows = db.prepare('select payload_json from case_registry_records where json_extract(payload_json, ?) = ? or json_extract(payload_json, ?) in (?, ?, ?, ?)').all('$.state', 'open_case', '$.status', 'open', 'investigating', 'discussing', 'decision_ready')
    return rows.map((row) => JSON.parse(row.payload_json)).map((payload) => ({
      case_id: payload.case_id || payload.id,
      title: payload.title || payload.case_id || payload.id,
      status: payload.status || 'open'
    })).filter((item) => item.case_id)
  } finally {
    db.close()
  }
}

export async function gatherLiveWork({ env = process.env } = {}) {
  const { execFileSync } = await import('node:child_process')
  // Board tasks (in_progress = actionable queue for the next execution windows).
  // Read through the live board module so priority values survive (the CLI's
  // text list drops them); #323 made those values the scheduler's real input.
  let tasks = []
  try {
    const { createDatabase } = await import('../apps/api/src/database.js')
    const { resolveDatabasePath } = await import('./env.mjs')
    // Resolve explicitly from the caller's env: an implicit default would read a
    // different database than the one this run was configured with.
    const db = createDatabase(resolveDatabasePath({ env }))
    try {
      const active = [
        ...db.listTasks({ status: 'in_progress' }),
        ...db.listTasks({ status: 'todo' })
      ]
      tasks = active.map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority }))
    } finally {
      db.close()
    }
  } catch { /* board read failure -> empty; projection still valid for cases */ }
  // One canonical case source: the Generation-2 state registry. Records read
  // from state are authoritative, so the legacy board mirror can only fill case
  // IDs the state registry does not carry, and is not consulted at all once the
  // canonical layout is active.
  const layout = statePaths(env).layout
  const cases = []
  const seenCaseIds = new Set()
  const pushCase = (c) => {
    if (!c || typeof c !== 'object' || !c.case_id || seenCaseIds.has(c.case_id)) return
    if (['closed', 'rejected', 'deferred'].includes(c.status)) return
    seenCaseIds.add(c.case_id)
    cases.push(c)
  }
  try {
    for (const c of await readStateCases({ env })) pushCase(c)
  } catch (error) {
    if (layout === 'canonical') throw error
    // Legacy state cases.sqlite remains optional.
  }
  if (layout !== 'canonical') {
    try {
      const out = execFileSync(process.execPath, [resolve(SCRIPTS_DIR, 'case-registry.mjs'), 'list'], { env, encoding: 'utf8', timeout: 10000 })
      const rows = JSON.parse(out)
      for (const c of Array.isArray(rows) ? rows : []) pushCase(c)
    } catch { /* legacy board read failure -> empty */ }
  }
  return { tasks, cases }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.simulate) {
    process.stdout.write('Usage: swarm schedule --simulate [--json]\n\n  Dry-run projection: board tasks + open cases through the SP-009 prioritizer.\n  Prints the ordered plan the next execution windows would follow. No mutation.\n')
    process.exit(opts.help ? 0 : 1)
  }
  const { tasks, cases } = await gatherLiveWork()
  const plan = projectSchedule({ tasks, cases })
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
  } else {
    process.stdout.write(`swarm schedule (simulate): ${plan.counts.tasks} tasks + ${plan.counts.cases} cases, ${plan.counts.bottlenecked} bottlenecked\n`)
    for (const p of plan.projected) {
      process.stdout.write(`${String(p.rank).padStart(2)}. [${p.kind}] ${p.id} (${p.status}, score ${p.score})${p.pool ? ` pool=${p.pool}` : ''}${p.bottleneck ? ' BOTTLENECK' : ''} — ${p.title.slice(0, 80)}\n`)
    }
    if (Object.keys(plan.bottlenecks).length) {
      process.stdout.write(`bottlenecks: ${JSON.stringify(plan.bottlenecks)}\n`)
    }
  }
}

const isMain = process.argv[1] && process.argv[1].endsWith('swarm-schedule.mjs') && process.argv.includes('--simulate')
if (isMain) await main()

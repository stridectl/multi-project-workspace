#!/usr/bin/env node
/**
 * swarm trio — Discovery <-> Case <-> Task inspection, promotion, and demotion CLI ($0, dry-run default).
 *
 * Usage:
 *   swarm trio list [--kind discovery|case|task] [--json]
 *   swarm trio show <id> [--json]
 *   swarm trio promote <id> --to task|case [--option <label>]... [--option-id <id>] [--reason <text>] [--objective <text>] [--goal <text>] [--evidence-ref <ref>]... [--evidence-json <object>] [--acceptance-criterion <text>]... [--constraint <text>]... [--assumption <text>]... [--apply] [--json]
 *   swarm trio demote  <id> --to case|discovery [--option <label>]... [--reason <text>] [--objective <text>] [--goal <text>] [--evidence-ref <ref>]... [--evidence-json <object>] [--acceptance-criterion <text>]... [--constraint <text>]... [--assumption <text>]... [--apply] [--json]
 */
import {
  completeTodoAndRollup,
  decomposeTaskToTodos,
  disposeDiscovery,
  escalateTodoToTask,
  findTrioItem,
  listTrioItems,
  rollupParentTaskFromTodos,
  transitionTrioItem,
  verifyTask
} from '../apps/api/src/toolchain/dispatch/trio-workflow.js'

const PROMOTE_TARGETS = new Set(['discovery', 'case', 'task', 'todo'])
const DEMOTE_TARGETS = new Set(['wishlist', 'discovery', 'case', 'task'])

function parseArgs(argv) {
  const positionals = []
  const flags = { options: [], scope: [], evidence: [], evidenceRefs: [], acceptanceCriteria: [], constraints: [], assumptions: [], artifacts: [], todos: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') flags.json = true
    else if (arg === '--apply') flags.apply = true
    else if (arg === '--help' || arg === '-h') flags.help = true
    else if (arg === '--kind') flags.kind = argv[++i]
    else if (arg === '--to') flags.to = argv[++i]
    else if (arg === '--option') flags.options.push(argv[++i])
    else if (arg === '--option-id') flags.optionId = argv[++i]
    else if (arg === '--reason') flags.reason = argv[++i]
    else if (arg === '--objective') flags.objective = argv[++i]
    else if (arg === '--goal') flags.goal = argv[++i]
    else if (arg === '--evidence-ref') flags.evidenceRefs.push(argv[++i])
    else if (arg === '--evidence-json') flags.evidenceJson = argv[++i]
    else if (arg === '--acceptance-criterion') flags.acceptanceCriteria.push(argv[++i])
    else if (arg === '--constraint') flags.constraints.push(argv[++i])
    else if (arg === '--assumption') flags.assumptions.push(argv[++i])
    else if (arg === '--actor') flags.actor = argv[++i]
    else if (arg === '--disposition') flags.disposition = argv[++i]
    else if (arg === '--permission-class') flags.permissionClass = argv[++i]
    else if (arg === '--scope') flags.scope.push(argv[++i])
    else if (arg === '--verdict') flags.verdict = argv[++i]
    else if (arg === '--verifier') flags.verifier = argv[++i]
    else if (arg === '--evidence') flags.evidence.push(argv[++i])
    else if (arg === '--demote-to') flags.demoteTo = argv[++i]
    else if (arg === '--artifact') flags.artifacts.push(argv[++i])
    else if (arg === '--todo') flags.todos.push(argv[++i])
    else if (arg === '--wishlist-dir') flags.wishlistDir = argv[++i]
    else if (arg === '--discoveries-dir') flags.discoveriesDir = argv[++i]
    else if (arg === '--cases-dir') flags.casesDir = argv[++i]
    else if (arg === '--queue-dir') flags.queueActiveDir = argv[++i]
    else if (arg === '--todos-dir') flags.todosDir = argv[++i]
    else positionals.push(arg)
  }
  return { positionals, flags }
}

function usage() {
  console.log(`Usage: swarm trio <command> [args...]

Commands:
  list [--kind discovery|case|task] [--json]
      List items across discoveries.sqlite, cases.sqlite, and active/queue/active/
  show <id> [--json]
      Inspect a single item across all three trio stores
  promote <id> --to task|case [--option <label>]... [--option-id <id>] [--objective <text>] [--goal <text>] [--reason <text>] [--evidence-ref <ref>]... [--evidence-json <object>] [--acceptance-criterion <text>]... [--constraint <text>]... [--assumption <text>]... [--permission-class READ|PROPOSE|MUTATE] [--scope <path>]... [--apply] [--json]
      Promote discovery -> task|case or case -> task (dry-run by default; pass --apply to persist)
  demote <id> --to case|discovery [--option <label>]... [--reason <text>] [--apply] [--json]
      Demote task -> case|discovery or case -> discovery (dry-run by default; pass --apply to persist)
  defer <id> [--reason <text>] [--actor <name>] [--apply] [--json]
      Non-destructively defer an open discovery in discoveries.sqlite
  dismiss <id> [--disposition rejected|superseded] [--reason <text>] [--actor <name>] [--apply] [--json]
      Non-destructively reject or supersede a discovery (prevents re-filing by detectors)
  verify <id> --verdict passed|failed|inconclusive [--verifier operator|system] [--evidence <ref>]... [--demote-to case|discovery] [--option <label>]... [--reason <text>] [--apply] [--json]
      Record independent task verification; optionally chain demotion on failed/inconclusive`)
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const cmd = positionals[0]
  if (!cmd || flags.help || cmd === 'help') {
    usage()
    process.exit(0)
  }

  const dirs = {
    wishlistDir: flags.wishlistDir,
    discoveriesDir: flags.discoveriesDir,
    casesDir: flags.casesDir,
    queueActiveDir: flags.queueActiveDir,
    todosDir: flags.todosDir
  }

  if (cmd === 'list') {
    const res = listTrioItems({ ...dirs, kind: flags.kind })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio: wishlists=${res.counts.wishlists} discoveries=${res.counts.discoveries} cases=${res.counts.cases} tasks=${res.counts.tasks} todos=${res.counts.todos}`)
    for (const w of res.wishlists) console.log(`  [wishlist]  ${w.id} (${w.priority || 'P3'}, ${w.state}) — ${w.title || ''}`)
    for (const d of res.discoveries) console.log(`  [discovery] ${d.id} (${d.priority || 'P2'}, ${d.state}) — ${d.title || ''}`)
    for (const c of res.cases) console.log(`  [case]      ${c.id} (${c.priority || 'P2'}, ${c.state}, opts=${(c.options || []).length}) — ${c.title || ''}`)
    for (const t of res.tasks) console.log(`  [task]      ${t.id} (${t.priority || 'P2'}, ${t.state}) — ${t.title || ''}`)
    for (const td of res.todos) console.log(`  [todo]      ${td.id} (${td.state}, parent=${td.taskId || td.parentTaskId || 'none'}) — ${td.title || ''}`)
    return
  }

  if (cmd === 'show') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const found = findTrioItem(id, dirs)
    if (!found) {
      console.error(`trio_item_not_found:${id}`)
      process.exit(1)
    }
    if (flags.json) {
      console.log(JSON.stringify(found, null, 2))
      return
    }
    console.log(`[${found.kind}] ${found.record.id} (${found.record.state}) — ${found.record.title || ''}`)
    if (Array.isArray(found.record.options) && found.record.options.length > 0) {
      console.log(`  options: ${found.record.options.map((o) => `${o.id}:${o.label}`).join(', ')}`)
    }
    return
  }

  if (cmd === 'promote' || cmd === 'demote') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const toKind = String(flags.to || '').trim().toLowerCase()
    const allowed = cmd === 'promote' ? PROMOTE_TARGETS : DEMOTE_TARGETS
    if (!allowed.has(toKind)) {
      throw new Error(`invalid_${cmd}_target:${toKind || 'missing'}`)
    }
    const res = transitionTrioItem({
      id,
      toKind,
      option: flags.options.length === 1 ? flags.options[0] : null,
      options: flags.options,
      optionId: flags.optionId || null,
      reason: flags.reason || null,
      objective: flags.objective || null,
      goal: flags.goal || null,
      evidenceRefs: flags.evidenceRefs,
      evidence: flags.evidenceJson ? JSON.parse(flags.evidenceJson) : null,
      acceptanceCriteria: flags.acceptanceCriteria,
      constraints: flags.constraints,
      assumptions: flags.assumptions,
      artifacts: flags.artifacts,
      permissionClass: flags.permissionClass || null,
      scope: flags.scope.length > 0 ? flags.scope : null,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio ${cmd} [${res.mode}]: ${res.id} (${res.fromKind} -> ${res.toKind}, state=${res.after.state})`)
    return
  }

  if (cmd === 'defer' || cmd === 'dismiss') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const disposition = cmd === 'defer' ? 'deferred' : (flags.disposition || 'rejected')
    const res = disposeDiscovery({
      id,
      disposition,
      reason: flags.reason || null,
      actor: flags.actor || 'operator',
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio ${cmd} [${res.mode}]: ${res.id} -> ${res.disposition}`)
    return
  }

  if (cmd === 'verify') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const res = verifyTask({
      id,
      verdict: flags.verdict,
      verifierKind: flags.verifier || 'operator',
      evidenceRefs: flags.evidence,
      reason: flags.reason || null,
      demoteTo: flags.demoteTo || null,
      options: flags.options,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio verify [${res.mode}]: ${res.id} verdict=${res.verdict} state=${res.after.state}${res.demotedTo ? ` demotedTo=${res.demotedTo}` : ''}${res.recommendedDemotion ? ` recommendedDemotion=${res.recommendedDemotion}` : ''}`)
    return
  }

  if (cmd === 'decompose') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const res = decomposeTaskToTodos({
      id,
      todos: flags.todos,
      reason: flags.reason || null,
      artifacts: flags.artifacts,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio decompose [${res.mode}]: ${res.id} -> ${res.todos.map((t) => t.id).join(', ')}`)
    return
  }

  if (cmd === 'escalate') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const res = escalateTodoToTask({
      id,
      reason: flags.reason || null,
      artifacts: flags.artifacts,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio escalate [${res.mode}]: ${res.id} (todo -> task, state=${res.after.state})`)
    return
  }

  if (cmd === 'rollup') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const res = rollupParentTaskFromTodos({
      id,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    console.log(`trio rollup [${res.mode}]: ${res.id} (${res.summary.done}/${res.summary.total} done, state=${res.parent.state})`)
    return
  }

  if (cmd === 'complete-todo') {
    const id = positionals[1]
    if (!id) throw new Error('missing_trio_id')
    const res = completeTodoAndRollup({
      id,
      reason: flags.reason || null,
      artifacts: flags.artifacts,
      apply: Boolean(flags.apply),
      ...dirs
    })
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2))
      return
    }
    const rollupNote = res.parentRollup ? ` parent=${res.parentRollup.id}(${res.parentRollup.parent.state})` : ''
    console.log(`trio complete-todo [${res.mode}]: ${res.id} -> done${rollupNote}`)
    return
  }

  throw new Error(`unknown_trio_command:${cmd}`)
}

try {
  main()
} catch (err) {
  console.error(err?.message || String(err))
  process.exit(1)
}

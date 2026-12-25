/**
 * Workspace-wide dispatch policy for ~/Code.
 *
 * Discovery may span the workspace, but execution requires a repository pin
 * inside the configured root. HOLD is absolute; priority and schedule only
 * influence otherwise-active work. Writes remain confined by the existing
 * assigned-worktree execution contract.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

export const WORKSPACE_DISPATCH_POLICY_SCHEMA = 'workspace-dispatch-policy/v1'
export const DEFAULT_WORKSPACE_ROOT = resolve(process.env.SWARM_CODE_ROOT || process.env.SWARM_WORKSPACE_ROOT || join(homedir(), 'Code'))
export const DEFAULT_WORKSPACE_DISPATCH_POLICY_PATH = resolve(
  process.env.SWARM_DISPATCH_POLICY_FILE || join(homedir(), '.local/state/curl-ai-bridge/workspace-dispatch-policy.json')
)

function isWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function validPriority(value) {
  return ['P0', 'P1', 'P2', 'P3'].includes(String(value || '').toUpperCase())
}

function validTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return 'policy_not_object'
  if (policy.schemaVersion !== WORKSPACE_DISPATCH_POLICY_SCHEMA) return 'policy_schema_version_invalid'
  if (!['active', 'hold'].includes(policy.defaultMode)) return 'policy_default_mode_invalid'
  if (policy.workspaceRoot !== undefined && (typeof policy.workspaceRoot !== 'string' || !policy.workspaceRoot.trim())) return 'policy_workspace_root_invalid'
  if (!Array.isArray(policy.rules)) return 'policy_rules_invalid'
  for (let i = 0; i < policy.rules.length; i++) {
    const rule = policy.rules[i]
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return `policy_rule_invalid:${i}`
    if (!rule.match || typeof rule.match !== 'object' || Array.isArray(rule.match)) return `policy_rule_match_invalid:${i}`
    if (rule.mode !== undefined && !['active', 'hold'].includes(rule.mode)) return `policy_rule_mode_invalid:${i}`
    if (rule.priority !== undefined && !validPriority(rule.priority)) return `policy_rule_priority_invalid:${i}`
    for (const key of ['project', 'projectPrefix', 'repository', 'repositoryPrefix', 'workItem', 'workItemPrefix']) {
      if (rule.match[key] !== undefined && (typeof rule.match[key] !== 'string' || !rule.match[key].trim())) return `policy_rule_match_value_invalid:${i}:${key}`
    }
    for (const key of ['notBefore', 'notAfter']) {
      if (rule[key] !== undefined && (typeof rule[key] !== 'string' || !Number.isFinite(Date.parse(rule[key])))) return `policy_rule_${key}_invalid:${i}`
    }
    if (rule.schedule !== undefined) {
      const s = rule.schedule
      if (!s || typeof s !== 'object' || Array.isArray(s)) return `policy_rule_schedule_invalid:${i}`
      if (s.timezone !== undefined && (typeof s.timezone !== 'string' || !s.timezone.trim())) return `policy_rule_timezone_invalid:${i}`
      if (s.timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: s.timezone }) } catch { return `policy_rule_timezone_invalid:${i}` } }
      if (s.daysOfWeek !== undefined && (!Array.isArray(s.daysOfWeek) || s.daysOfWeek.length === 0 || s.daysOfWeek.some((d) => !Number.isInteger(d) || d < 1 || d > 7))) return `policy_rule_days_invalid:${i}`
      if (s.startTime !== undefined && !validTime(s.startTime)) return `policy_rule_start_time_invalid:${i}`
      if (s.endTime !== undefined && !validTime(s.endTime)) return `policy_rule_end_time_invalid:${i}`
      if ((s.startTime === undefined) !== (s.endTime === undefined)) return `policy_rule_time_window_incomplete:${i}`
      if (s.daysOfWeek === undefined && s.startTime === undefined) return `policy_rule_schedule_empty:${i}`
    }
  }
  return null
}

export function loadWorkspaceDispatchPolicy({
  policyPath = DEFAULT_WORKSPACE_DISPATCH_POLICY_PATH,
  workspaceRoot = DEFAULT_WORKSPACE_ROOT
} = {}) {
  const path = resolve(policyPath)
  const rootInput = resolve(workspaceRoot)
  try {
    if (!existsSync(path)) return { ok: false, reason: 'dispatch_policy_missing', path, workspaceRoot: rootInput }
    const policy = JSON.parse(readFileSync(path, 'utf8'))
    const invalid = validatePolicy(policy)
    if (invalid) return { ok: false, reason: invalid, path, workspaceRoot: rootInput }
    const canonicalRoot = realpathSync(rootInput)
    if (policy.workspaceRoot) {
      const policyRoot = realpathSync(resolve(policy.workspaceRoot))
      if (policyRoot !== canonicalRoot) return { ok: false, reason: 'policy_workspace_root_mismatch', path, workspaceRoot: canonicalRoot }
    }
    return { ok: true, policy, path, workspaceRoot: canonicalRoot }
  } catch (error) {
    return { ok: false, reason: `dispatch_policy_unreadable:${error?.message || 'unknown'}`, path, workspaceRoot: rootInput }
  }
}

function resolveRepositoryPin(task, workspaceRoot) {
  const raw = task?.repository || task?.provenance?.repository || task?.evidence?.repository || task?.pinned?.repository
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'repository_pin_required' }
  const value = raw.trim()
  const candidate = isAbsolute(value) ? value : resolve(workspaceRoot, value)
  try {
    const canonical = realpathSync(candidate)
    if (!isWithin(workspaceRoot, canonical) || canonical === workspaceRoot) return { ok: false, reason: 'repository_outside_workspace' }
    if (!existsSync(join(canonical, '.git'))) return { ok: false, reason: 'repository_git_root_unverified' }
    return { ok: true, repository: canonical, project: String(task.project || basename(canonical)) }
  } catch {
    return { ok: false, reason: 'repository_pin_unresolved' }
  }
}

function matchesRule(rule, task, repository, project) {
  const m = rule.match || {}
  const repoName = basename(repository)
  const itemId = String(task?.taskId || task?.id || '')
  return (!m.project || project === m.project)
    && (!m.projectPrefix || project.startsWith(m.projectPrefix))
    && (!m.repository || (repoName === m.repository || repository === m.repository))
    && (!m.repositoryPrefix || repoName.startsWith(m.repositoryPrefix))
    && (!m.workItem || itemId === m.workItem)
    && (!m.workItemPrefix || itemId.startsWith(m.workItemPrefix))
}

function localScheduleParts(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const days = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }
  return { day: days[map.weekday], minuteOfDay: Number(map.hour) * 60 + Number(map.minute) }
}

function scheduleAllows(schedule, now) {
  const { day, minuteOfDay } = localScheduleParts(now, schedule.timezone || 'Asia/Kolkata')
  const days = Array.isArray(schedule.daysOfWeek) ? schedule.daysOfWeek : null
  if (schedule.startTime === undefined) return !days || days.includes(day)
  const [sh, sm] = schedule.startTime.split(':').map(Number)
  const [eh, em] = schedule.endTime.split(':').map(Number)
  const start = sh * 60 + sm
  const end = eh * 60 + em
  if (start === end) return false
  if (start < end) return (!days || days.includes(day)) && minuteOfDay >= start && minuteOfDay < end
  if (minuteOfDay >= start) return !days || days.includes(day)
  if (minuteOfDay < end) {
    const previousDay = day === 1 ? 7 : day - 1
    return !days || days.includes(previousDay)
  }
  return false
}

function specificity(rule) {
  const m = rule.match || {}
  if (m.workItem || m.workItemPrefix) return 3
  if (m.repository || m.repositoryPrefix) return 2
  if (m.project || m.projectPrefix) return 1
  return 0
}

export function evaluateWorkspaceDispatchPolicy(task, {
  policy,
  workspaceRoot = DEFAULT_WORKSPACE_ROOT,
  now = new Date()
} = {}) {
  const root = resolve(workspaceRoot)
  const pin = resolveRepositoryPin(task, root)
  if (!pin.ok) return { eligible: false, reason: pin.reason, task, repository: null, project: null, matchedRules: [] }

  const matchedRules = (policy?.rules || []).filter((rule) => matchesRule(rule, task, pin.repository, pin.project))
  const held = matchedRules.find((rule) => rule.mode === 'hold')
  if (held) return { eligible: false, reason: 'policy_hold', ruleId: held.id || null, holdReason: held.reason || null, task, repository: pin.repository, project: pin.project, matchedRules: matchedRules.map((r) => r.id || null) }
  if (policy?.defaultMode === 'hold' && !matchedRules.some((rule) => rule.mode === 'active')) {
    return { eligible: false, reason: 'default_policy_hold', task, repository: pin.repository, project: pin.project, matchedRules: matchedRules.map((r) => r.id || null) }
  }

  for (const rule of matchedRules) {
    if (rule.notBefore && now.getTime() < Date.parse(rule.notBefore)) {
      return { eligible: false, reason: 'not_before', ruleId: rule.id || null, nextEligibleAt: rule.notBefore, task, repository: pin.repository, project: pin.project, matchedRules: matchedRules.map((r) => r.id || null) }
    }
    if (rule.notAfter && now.getTime() >= Date.parse(rule.notAfter)) {
      return { eligible: false, reason: 'schedule_expired', ruleId: rule.id || null, task, repository: pin.repository, project: pin.project, matchedRules: matchedRules.map((r) => r.id || null) }
    }
    if (rule.schedule) {
      let allowed = false
      try { allowed = scheduleAllows(rule.schedule, now) } catch { /* fail closed */ }
      if (!allowed) {
        return { eligible: false, reason: 'outside_schedule_window', ruleId: rule.id || null, task, repository: pin.repository, project: pin.project, matchedRules: matchedRules.map((r) => r.id || null) }
      }
    }
  }

  const priorityRules = matchedRules.filter((rule) => rule.priority).sort((a, b) => specificity(a) - specificity(b))
  const priority = priorityRules.length ? String(priorityRules[priorityRules.length - 1].priority).toUpperCase() : task.priority
  const effectiveTask = {
    ...task,
    repository: pin.repository,
    project: pin.project,
    ...(priority ? { priority } : {})
  }
  return { eligible: true, reason: 'eligible', task: effectiveTask, repository: pin.repository, project: pin.project, priority, matchedRules: matchedRules.map((r) => r.id || null) }
}

export function filterWorkspaceDispatchTasks(tasks, options = {}) {
  const eligible = []
  const blocked = []
  const terminalStates = new Set(['done', 'parked', 'ready_to_publish', 'waiting_remote', 'failed', 'closed', 'archived', 'cancelled'])
  const reviewStates = new Set(['review_plan', 'awaiting_review'])
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const jobs = Array.isArray(task?.jobs) ? task.jobs : []
    const nextJob = jobs.find((job) => job && job.status === 'pending')
    const governanceOnly = task?.source === 'operator_seed_governance' || task?.governanceOnly === true
    // Let the canonical queue selector handle terminal, prerequisite-free,
    // review-only and unauthorized governance records; they are not policy holds.
    if (terminalStates.has(task?.state) || !nextJob || (governanceOnly && task.executionAuthorized !== true)
      || (!options.includeReview && (reviewStates.has(task?.state) || nextJob.type === 'review'))) {
      eligible.push(task)
      continue
    }
    const decision = evaluateWorkspaceDispatchPolicy(task, options)
    if (decision.eligible) eligible.push(decision.task)
    else blocked.push({ taskId: task?.taskId || task?.id || null, reason: decision.reason, ruleId: decision.ruleId || null, nextEligibleAt: decision.nextEligibleAt || null })
  }
  return { eligible, blocked }
}

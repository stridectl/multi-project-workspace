// Objective: Pure swarm-runner algebra - worker/reviewer response parsing, register extraction and slice normalization.
// Requirements: Zero host I/O. Responses and objectives are values; the adapter owns dispatch, budgets and the clock.
// Relevant Files: apps/api/src/swarmRunner.js (adapter), apps/api/src/swarmRunnerCore.js
// Important Context: Extracted from the user file swarmRunner.js without behavior change.

export const MAX_ARTIFACT_THRESHOLD = 500

export const DEFAULT_SWARM_MAX_TOKENS = 600

export const DEFAULT_COOLDOWN_SECONDS = 60

export function compactText(text, maxChars = 400) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(0, maxChars - 3))}...`
}

export function tryParseJson(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim()
  try {
    return JSON.parse(stripped)
  } catch {
    return null
  }
}

export const MAX_PROPOSALS_PER_TURN = 5

export const VALID_PARENT_MODES = new Set(['deterministic', 'auto', 'ai'])

export const REGISTER_KEYS = [
  'objectives',
  'requirements',
  'decisions',
  'relevant_files',
  'important_context',
  'work_active',
  'next_move'
]

function extractRegisters(parsed) {
  const source = parsed?.registers
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
  const result = {}
  for (const key of REGISTER_KEYS) {
    if (typeof source[key] === 'string' && source[key].trim()) {
      result[key] = compactText(source[key], 1800)
    }
  }
  return result
}

function extractProposals(parsed) {
  const raw = Array.isArray(parsed?.proposals) ? parsed.proposals : []
  return raw
    .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => {
      const title = typeof entry.title === 'string' ? compactText(entry.title, 200) : ''
      if (!title) return null
      return {
        title,
        description: typeof entry.description === 'string' && entry.description.trim()
          ? compactText(entry.description, 1500)
          : title,
        priority: ['low', 'medium', 'high'].includes(entry.priority) ? entry.priority : 'medium',
        task_type: typeof entry.task_type === 'string' && entry.task_type.trim()
          ? entry.task_type.trim()
          : 'chore',
        ...(typeof entry.project === 'string' && entry.project.trim()
          ? { project: entry.project.trim() }
          : {}),
        rationale: typeof entry.rationale === 'string' ? compactText(entry.rationale, 1500) : ''
      }
    })
    .filter(Boolean)
    .slice(0, MAX_PROPOSALS_PER_TURN)
}

export function parseWorkerResponse(content) {
  const parsed = tryParseJson(content)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rawQuestion = typeof parsed.question === 'string' && parsed.question.trim()
      ? compactText(parsed.question, 400)
      : (parsed.status === 'question' && typeof parsed.summary === 'string' && parsed.summary.trim()
        ? compactText(parsed.summary, 400)
        : null)
    if (typeof parsed.summary === 'string' || rawQuestion) {
      return {
        summary: compactText(parsed.summary || rawQuestion || content, 400),
        status: rawQuestion ? 'question' : (typeof parsed.status === 'string' ? parsed.status : 'done'),
        details: typeof parsed.details === 'string' ? parsed.details : String(content ?? ''),
        question: rawQuestion,
        proposals: extractProposals(parsed),
        registers: extractRegisters(parsed)
      }
    }
  }
  return {
    summary: compactText(content, 400),
    status: 'done',
    details: String(content ?? ''),
    question: null,
    proposals: [],
    registers: {}
  }
}

export function parseReviewerResponse(content) {
  const parsed = tryParseJson(content)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const approved = parsed.approved === false || parsed.verdict === 'rejected'
      ? false
      : true
    const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
      ? compactText(parsed.summary, 400)
      : compactText(content, 400)
    return {
      approved,
      summary,
      details: parsed.details ?? null,
      proposals: extractProposals(parsed),
      registers: extractRegisters(parsed)
    }
  }
  const lowered = String(content ?? '').toLowerCase()
  const approved = !/\b(rejected|fail(?:ed)?|changes requested)\b/.test(lowered)
  return {
    approved,
    summary: compactText(content, 400),
    details: null,
    proposals: [],
    registers: {}
  }
}

export function normalizeSlices(objective = '', slices, workerCount) {
  if (Array.isArray(slices) && slices.length > 0) {
    return slices.map((entry, index) => {
      if (typeof entry === 'string') {
        const goal = entry.trim()
        return {
          index: index + 1,
          title: goal.slice(0, 80) || `Slice ${index + 1}`,
          goal: goal || `Slice ${index + 1}`,
          files: []
        }
      }
      const goal = String(entry?.goal || entry?.title || '').trim() || `Slice ${index + 1}`
      const title = String(entry?.title || goal).trim().slice(0, 80)
      const files = Array.isArray(entry?.files)
        ? entry.files.filter((file) => typeof file === 'string' && file.trim())
        : []
      return { index: index + 1, title, goal, files }
    })
  }

  const trimmedObjective = String(objective ?? '').trim()
  const parts = trimmedObjective
    .split(/[;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length > 1) {
    return parts.map((part, index) => ({
      index: index + 1,
      title: part.slice(0, 80),
      goal: part,
      files: []
    }))
  }

  const count = Math.max(1, Math.min(6, Math.floor(Number(workerCount) || 2)))
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    title: `Slice ${index + 1}`,
    goal: trimmedObjective
      ? `Slice ${index + 1}/${count} of: ${trimmedObjective}`
      : `Slice ${index + 1}/${count}`,
    files: []
  }))
}

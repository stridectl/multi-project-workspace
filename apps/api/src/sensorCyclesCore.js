// Objective: Pure sensor-cycle algebra - policy constants and environment-driven config readers.
// Requirements: Zero host I/O. Environment maps are values; the adapter owns timers, runs and persistence.
// Relevant Files: apps/api/src/sensorCycles.js (adapter), apps/api/src/sensorCyclesCore.js
// Important Context: Extracted from the user file sensorCycles.js without behavior change.

export const AUTO_PROMOTE_POLICIES = Object.freeze(['off', 'high', 'medium', 'all'])

export const CYCLE_TRIGGER_KINDS = Object.freeze(['manual', 'api', 'cli', 'scheduled'])

export const TASK_TYPES = new Set(['feature', 'bug', 'chore', 'test', 'docs'])

export function readNumber(env, key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${key} must be a number between ${min} and ${max}.`)
  }
  return value
}

export function readBoolean(env, key, fallback) {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(value)) return true
  if (['0', 'false', 'no', 'off'].includes(value)) return false
  throw new Error(`${key} must be a boolean (true/false).`)
}

export function readChoice(env, key, fallback, choices) {
  const value = (env[key] ?? fallback).trim().toLowerCase()
  if (!choices.includes(value)) {
    throw new Error(`${key} must be one of: ${choices.join(', ')}.`)
  }
  return value
}

export function readProject(env) {
  return (env.SENSOR_CYCLE_PROJECT ?? 'workspace').trim() || 'workspace'
}

export function autoPromoteSeverities(policy = 'off') {
  const normalized = String(policy ?? 'off').trim().toLowerCase()
  if (!AUTO_PROMOTE_POLICIES.includes(normalized)) {
    throw new Error(`Auto-promote policy must be one of: ${AUTO_PROMOTE_POLICIES.join(', ')}.`)
  }
  if (normalized === 'off') return []
  if (normalized === 'high') return ['high']
  if (normalized === 'medium') return ['high', 'medium']
  return ['low', 'medium', 'high']
}

export const EMPTY_COUNTS = Object.freeze({
  created: 0,
  updated: 0,
  unchanged: 0,
  resolved: 0,
  reopened: 0
})

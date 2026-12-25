// Independent state-context/v1 envelope validator for conformance tests.
// It must not import the resolver or the MPW-internal Python wrapper.
import { isAbsolute } from 'node:path'

export const AUTHORITY_STATES = new Set([
  'none',
  'candidate',
  'identified',
  'verified'
])
const LAYOUTS = new Set(['canonical', 'legacy'])
const OPERATIONS = new Set(['diagnostic', 'read-state', 'read-sensitive', 'mutate'])
const SOURCES = new Set([
  'cli', 'unit-env', 'unit-env-alias', 'env', 'env-alias',
  'default', 'detected-marker', 'ambiguous'
])
const CLASSIFICATIONS = new Set([
  'canonical_gen2', 'shared_root', 'legacy_only', 'unresolved'
])
const SEVERITIES = new Set(['info', 'warning', 'error'])
const REQUIRED_FIELDS = [
  'schemaVersion', 'operation', 'root', 'layout', 'generation', 'source',
  'aliasUsed', 'provenance', 'diagnostics', 'authority', 'paths', 'legacy',
  'canProceed', 'requiredAction'
]
const SHA256 = /^[a-f0-9]{64}$/
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export class StateContextContractError extends Error {
  constructor(code, errors = []) {
    super(code)
    this.name = 'StateContextContractError'
    this.code = code
    this.errors = errors
  }
}

function pathError(value) {
  if (typeof value !== 'string' || !value) return 'not-string'
  if (/[\0\r\n]/.test(value)) return 'control-character'
  if (!isAbsolute(value)) return 'not-absolute'
  if (value.split(/[\\/]+/).includes('..')) return 'traversal'
  return null
}

export function validateStateContextEnvelope(payload) {
  const errors = []
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObject(payload)) return { ok: false, errors: ['payload:not-object'] }
  for (const field of REQUIRED_FIELDS) {
    if (!Object.hasOwn(payload, field)) errors.push(`missing:${field}`)
  }
  if (payload.schemaVersion !== 1) errors.push('schemaVersion:invalid')
  if (typeof payload.operation !== 'string' || !OPERATIONS.has(payload.operation)) errors.push('operation:invalid')
  const rootError = pathError(payload.root)
  if (rootError) errors.push(`root:${rootError}`)
  if (payload.layout !== null && !LAYOUTS.has(payload.layout)) errors.push('layout:invalid')
  if (payload.generation !== null && ![1, 2].includes(payload.generation)) errors.push('generation:invalid')
  if (typeof payload.source !== 'string' || !SOURCES.has(payload.source)) errors.push('source:invalid')
  if (typeof payload.aliasUsed !== 'boolean') errors.push('aliasUsed:invalid')
  if (typeof payload.canProceed !== 'boolean') errors.push('canProceed:invalid')
  if (payload.requiredAction !== null && (typeof payload.requiredAction !== 'string' || !/^[a-z0-9-]+$/.test(payload.requiredAction))) errors.push('requiredAction:invalid')

  if (!isObject(payload.provenance)) errors.push('provenance:invalid')
  else {
    if (typeof payload.provenance.systemd !== 'boolean') errors.push('provenance.systemd:invalid')
    if (payload.provenance.invocationId !== null && typeof payload.provenance.invocationId !== 'string') errors.push('provenance.invocationId:invalid')
  }

  if (!Array.isArray(payload.diagnostics)) errors.push('diagnostics:invalid')
  else {
    payload.diagnostics.forEach((item, index) => {
      if (!isObject(item)) return errors.push(`diagnostics[${index}]:invalid`)
      if (typeof item.code !== 'string' || !/^[a-z0-9_]+$/.test(item.code)) errors.push(`diagnostics[${index}].code:invalid`)
      if (!SEVERITIES.has(item.severity)) errors.push(`diagnostics[${index}].severity:invalid`)
      if (item.detail !== undefined && typeof item.detail !== 'string') errors.push(`diagnostics[${index}].detail:invalid`)
    })
  }

  if (!isObject(payload.authority)) errors.push('authority:invalid')
  else {
    if (!AUTHORITY_STATES.has(payload.authority.state)) errors.push('authority.state:invalid')
    if (payload.authority.generation !== null && ![1, 2].includes(payload.authority.generation)) errors.push('authority.generation:invalid')
    if (payload.authority.operationId !== null && (typeof payload.authority.operationId !== 'string' || !UUID.test(payload.authority.operationId))) errors.push('authority.operationId:invalid')
    if (payload.authority.manifestDigest !== null && !SHA256.test(String(payload.authority.manifestDigest))) errors.push('authority.manifestDigest:invalid')
  }

  if (!isObject(payload.paths)) errors.push('paths:invalid')
  else {
    for (const [key, value] of Object.entries(payload.paths)) {
      if (key === 'pathClassifications') {
        if (!isObject(value)) { errors.push('paths.pathClassifications:invalid'); continue }
        for (const [className, classification] of Object.entries(value)) {
          if (!CLASSIFICATIONS.has(classification)) errors.push(`paths.pathClassifications.${className}:invalid`)
        }
      } else if (key === 'unresolvedPathKeys') {
        if (!Array.isArray(value)) { errors.push('paths.unresolvedPathKeys:invalid'); continue }
        const unique = new Set(value)
        if (unique.size !== value.length) errors.push('paths.unresolvedPathKeys:duplicate')
        for (const item of unique) {
          if (typeof item !== 'string' || !Object.hasOwn(payload.paths, item)) errors.push(`paths.unresolvedPathKeys:${item}:missing`)
          else if (payload.paths.pathClassifications?.[item] !== 'unresolved') errors.push(`paths.unresolvedPathKeys:${item}:not-unresolved`)
        }
        for (const [className, classification] of Object.entries(payload.paths.pathClassifications || {})) {
          if (classification === 'unresolved' && !unique.has(className)) errors.push(`paths.pathClassifications.${className}:not-listed`)
        }
      } else if (key === 'layout') {
        if (!LAYOUTS.has(value)) errors.push('paths.layout:invalid')
      } else if (typeof value === 'string') {
        const err = pathError(value)
        if (err) errors.push(`paths.${key}:${err}`)
      } else {
        errors.push(`paths.${key}:invalid`)
      }
    }
  }

  if (!isObject(payload.legacy)) errors.push('legacy:invalid')
  else {
    if (typeof payload.legacy.present !== 'boolean') errors.push('legacy.present:invalid')
    if (!Number.isInteger(payload.legacy.queueRecords) || payload.legacy.queueRecords < 0) errors.push('legacy.queueRecords:invalid')
  }
  return { ok: errors.length === 0, errors }
}

export function authorizationInputs(payload) {
  const { ok, errors } = validateStateContextEnvelope(payload)
  if (!ok) throw new StateContextContractError('state_context_contract_invalid', errors)
  if (!AUTHORITY_STATES.has(payload.authority?.state)) {
    throw new StateContextContractError('state_context_authority_invalid')
  }
  return Object.freeze({
    schemaVersion: payload.schemaVersion,
    operation: payload.operation,
    layout: payload.layout,
    generation: payload.generation,
    authority: Object.freeze({ state: payload.authority.state }),
    canProceed: payload.canProceed
  })
}

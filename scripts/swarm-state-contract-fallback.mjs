import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveVerifiedCanonicalContext } from './swarm-state-dual-resolver.mjs'

const V2_MARKER_REL = 'active/.migration-cutover-v2.json'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * Resolve the default live Gen-2 contract without depending on systemd's
 * per-user unit introspection. The marker only selects a candidate evidence
 * directory; the existing migration resolver remains the authority and must
 * verify the complete V1 -> V2 chain before values are returned.
 */
export function resolveUserSpaceStateContract({ stateRoot, workspaceRoot, env = process.env } = {}) {
  const root = resolve(String(stateRoot || ''))
  const workspace = resolve(String(workspaceRoot || ''))
  if (!stateRoot || !workspaceRoot || !root.startsWith('/') || !workspace.startsWith('/')) {
    throw new Error('state_contract_fallback_paths_invalid')
  }

  let marker
  try {
    marker = JSON.parse(readFileSync(join(root, V2_MARKER_REL), 'utf8'))
  } catch {
    throw new Error('state_contract_v2_marker_unavailable')
  }
  if (marker?.schema_version !== '2.0.0' || marker?.generation !== 2
    || typeof marker.operation_id !== 'string' || !UUID_RE.test(marker.operation_id)
    || typeof marker.parent_operation_id !== 'string' || !UUID_RE.test(marker.parent_operation_id)
    || typeof marker.parent_manifest_digest !== 'string' || !/^[0-9a-f]{64}$/.test(marker.parent_manifest_digest)
    || typeof marker.manifest_digest !== 'string' || !/^[0-9a-f]{64}$/.test(marker.manifest_digest)) {
    throw new Error('state_contract_v2_marker_invalid')
  }

  const explicitManifest = String(env.SWARM_MIGRATION_MANIFEST_ROOT || '').trim()
  const explicitWitness = String(env.SWARM_MIGRATION_WITNESS_ROOT || '').trim()
  if (Boolean(explicitManifest) !== Boolean(explicitWitness)) {
    throw new Error('state_contract_evidence_roots_incomplete')
  }
  const evidenceRoot = explicitManifest && explicitWitness
    ? null
    : join(workspace, 'archive', 'curl-ai-bridge-migration-backups', marker.parent_operation_id)
  const manifestRoot = explicitManifest || evidenceRoot
  const witnessRoot = explicitWitness || evidenceRoot
  const resolvedEnv = {
    ...env,
    SWARM_STATE_DIR: root,
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: manifestRoot,
    SWARM_MIGRATION_WITNESS_ROOT: witnessRoot,
  }

  let verified
  try {
    verified = resolveVerifiedCanonicalContext({ stateRoot: root, env: resolvedEnv })
  } catch (error) {
    const code = error?.code || error?.message || 'migration_evidence_invalid'
    throw new Error(`state_contract_migration_evidence_invalid:${String(code).slice(0, 160)}`)
  }
  if (verified.generation !== 2 || verified.authority?.authority !== 'canonical'
    || verified.authority.operation_id !== marker.operation_id
    || verified.authority.manifest_digest !== marker.manifest_digest) {
    throw new Error('state_contract_authority_mismatch')
  }
  return Object.freeze({
    SWARM_STATE_DIR: root,
    SWARM_STATE_LAYOUT: 'canonical',
    SWARM_MIGRATION_GENERATION: '2',
    SWARM_MIGRATION_MANIFEST_ROOT: manifestRoot,
    SWARM_MIGRATION_WITNESS_ROOT: witnessRoot,
    generation: verified.generation,
    authority: verified.authority.authority,
    operationId: verified.authority.operation_id,
    manifestDigest: verified.authority.manifest_digest,
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const result = resolveUserSpaceStateContract({
      stateRoot: process.argv[2],
      workspaceRoot: process.argv[3],
      env: process.env,
    })
    for (const key of [
      'SWARM_STATE_DIR', 'SWARM_STATE_LAYOUT', 'SWARM_MIGRATION_GENERATION',
      'SWARM_MIGRATION_MANIFEST_ROOT', 'SWARM_MIGRATION_WITNESS_ROOT',
    ]) {
      process.stdout.write(`${key}=${Buffer.from(result[key], 'utf8').toString('base64')}\n`)
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 78
  }
}

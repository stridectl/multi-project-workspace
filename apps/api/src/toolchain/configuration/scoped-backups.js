import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { statePaths } from '../../../../../scripts/swarm-state-paths.mjs'

/**
 * Scoped manifest backups for mutating toolchain applies
 * (case WISH-BF037932, decision: both; snapshot/restore half).
 *
 * Before a mutating run touches anything, exactly the paths it will touch
 * (update step binaries; the configure target file) are copied into a
 * timestamped manifest root (`<stateRoot>/backups/toolchain/<stamp>-<runId>/`
 * with `manifest.json` + `files/` payloads, mirroring the migration-backups
 * layout). The manifest records each target's kind (file / symlink / missing),
 * backup copy, and sha256, so `restoreFromManifest` can verify hashes before
 * writing anything back. The ledger record for the run carries the manifest
 * reference, making every mutating run auditable and reversible from one entry.
 *
 * Override the root with TOOLCHAIN_BACKUP_ROOT.
 */

export const BACKUP_MANIFEST_SCHEMA = 'toolchain-backup-manifest/v1'

export function backupRootFor(env = process.env) {
  if (env.TOOLCHAIN_BACKUP_ROOT) return env.TOOLCHAIN_BACKUP_ROOT
  return join(statePaths(env).root, 'backups', 'toolchain')
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function stampOf(date) {
  return date.toISOString().replace(/[:.]/g, '-')
}

export function createScopedBackup({
  runId = randomUUID().slice(0, 8),
  kind,
  targets = [],
  planDigest = null,
  env = process.env,
  now = new Date()
} = {}) {
  const root = join(backupRootFor(env), `${stampOf(now)}-${runId}`)
  const filesDir = join(root, 'files')
  mkdirSync(filesDir, { recursive: true })

  const uniqueTargets = [...new Set(targets.filter(Boolean).map((t) => resolve(String(t))))]
  const entries = uniqueTargets.map((target, index) => {
    const rel = `files/${index}-${basename(target) || 'root'}`
    let stat
    try {
      stat = lstatSync(target)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { path: target, kind: 'missing', backupRel: null, sha256: null }
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      const linkTarget = readlinkSync(target)
      let backupRel = null
      let hash = null
      try {
        if (statSync(target).isFile()) {
          const data = readFileSync(target)
          writeFileSync(join(root, rel), data, { mode: 0o600 })
          backupRel = rel
          hash = sha256(data)
        }
      } catch {
        backupRel = null
        hash = null
      }
      return { path: target, kind: 'symlink', linkTarget, backupRel, sha256: hash }
    }
    if (stat.isFile()) {
      const data = readFileSync(target)
      writeFileSync(join(root, rel), data, { mode: 0o600 })
      return { path: target, kind: 'file', backupRel: rel, sha256: sha256(data) }
    }
    return { path: target, kind: 'other', backupRel: null, sha256: null, skipped: 'not_regular_file' }
  })

  const manifest = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA,
    createdAt: now.toISOString(),
    runId,
    kind: kind ?? null,
    planDigest,
    targets: entries
  }
  const manifestPath = join(root, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  return { root, manifestPath, manifest }
}

export function readBackupManifest(manifestPathOrRoot) {
  const manifestPath = String(manifestPathOrRoot).endsWith('manifest.json')
    ? String(manifestPathOrRoot)
    : join(String(manifestPathOrRoot), 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return { manifestPath, root: dirname(manifestPath), manifest }
}

export function restoreFromManifest(manifestPathOrRoot, { apply = false } = {}) {
  const { manifestPath, root, manifest } = readBackupManifest(manifestPathOrRoot)
  const results = []
  const errors = []

  for (const entry of manifest.targets || []) {
    const result = { path: entry.path, kind: entry.kind, status: 'planned' }
    if (entry.kind === 'other') {
      result.status = 'skipped'
      result.reason = entry.skipped || 'unsupported_kind'
      results.push(result)
      continue
    }
    if (entry.kind === 'file' || entry.kind === 'symlink') {
      if (!entry.backupRel) {
        result.status = 'skipped'
        result.reason = 'no_backup_content'
        results.push(result)
        continue
      }
      const backupFile = join(root, entry.backupRel)
      let data
      try {
        data = readFileSync(backupFile)
      } catch (error) {
        result.status = 'error'
        result.reason = `backup_unreadable:${error?.message || error}`
        errors.push(result)
        results.push(result)
        continue
      }
      if (entry.sha256 && sha256(data) !== entry.sha256) {
        result.status = 'error'
        result.reason = 'hash_mismatch'
        errors.push(result)
        results.push(result)
        continue
      }
      if (apply) {
        mkdirSync(dirname(entry.path), { recursive: true })
        if (entry.kind === 'symlink') {
          rmSync(entry.path, { force: true })
          symlinkSync(entry.linkTarget, entry.path)
        } else {
          const tmp = `${entry.path}.mpw-restore-${process.pid}`
          copyFileSync(backupFile, tmp)
          renameSync(tmp, entry.path)
        }
        result.status = 'restored'
      }
      results.push(result)
      continue
    }
    if (entry.kind === 'missing') {
      if (apply && existsSync(entry.path)) {
        rmSync(entry.path, { force: true })
        result.status = 'removed'
      }
      results.push(result)
      continue
    }
    result.status = 'skipped'
    result.reason = 'unknown_kind'
    results.push(result)
  }

  return {
    manifestPath,
    root,
    schemaVersion: manifest.schemaVersion ?? null,
    runId: manifest.runId ?? null,
    kind: manifest.kind ?? null,
    dryRun: !apply,
    results,
    errors
  }
}

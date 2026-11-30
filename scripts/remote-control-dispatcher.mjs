// Only state-mutating module. Idempotent via append-only ledger; J3 bound to artifact SHA-256.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gracefulStop, reconcileResume } from './swarm-lifecycle.mjs';

const SHA256_RE = /^[0-9a-f]{64}$/;
const LOCK_TTL_MS = 60_000;

export function acquireLock(lockPath, { create: createLock = null, stat = statSync } = {}) {
  const create = createLock || (() => writeFileSync(lockPath, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 }));
  try {
    create();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let lockStat;
    try {
      lockStat = stat(lockPath);
    } catch (statError) {
      if (statError.code !== 'ENOENT') throw statError;
      create();
      return;
    }
    if (Date.now() - lockStat.mtimeMs < LOCK_TTL_MS) throw error;
    const reclaimGuardPath = `${lockPath}.reclaim.lock`;
    writeFileSync(reclaimGuardPath, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    try {
      try {
        lockStat = stat(lockPath);
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
        create();
        return;
      }
      if (Date.now() - lockStat.mtimeMs < LOCK_TTL_MS) throw error;
      unlinkSync(lockPath);
      create();
    } finally {
      try {
        unlinkSync(reclaimGuardPath);
      } catch {
        // Guard cleanup must not mask a lock-reclaim error.
      }
    }
  }
}

export function readLedger(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function hashArtifact(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function createLifecycleHandlers({ stateRoot, drainSec = 60, fresh = false } = {}) {
  return {
    pause: (d) => gracefulStop({
      ...(stateRoot ? { stateRoot } : {}),
      drainSec,
      reason: d.payload?.reason || 'remote_control_pause',
    }),
    resume: () => reconcileResume({
      ...(stateRoot ? { stateRoot } : {}),
      fresh,
    }),
  };
}

export function dispatch(accepted, { ledgerPath, handlers = {}, hashFile = hashArtifact }) {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lockPath = `${ledgerPath}.lock`;
  acquireLock(lockPath);
  try {
    const seenIds = new Set(
      readLedger(ledgerPath)
        .filter((e) => e.status === 'applied' || e.status === 'pending' || e.status === 'refused')
        .map((e) => e.id)
    );
    const write = (e) => appendFileSync(ledgerPath, `${JSON.stringify(e)}\n`);
    const results = [];
    for (const d of accepted) {
      if (seenIds.has(d.id)) {
        // pending without applied = crash mid-apply; do not re-apply blindly (at-most-once).
        results.push({ id: d.id, status: 'duplicate' });
        continue;
      }
      if (d.type === 'authorize_j3') {
        let actual = null;
        try { actual = hashFile(d.payload.target); } catch { /* unreadable */ }
        if (!SHA256_RE.test(d.payload.sha256) || actual !== d.payload.sha256) {
          write({ id: d.id, type: d.type, status: 'refused', reason: 'sha256_mismatch' });
          seenIds.add(d.id);
          results.push({ id: d.id, status: 'refused', reason: 'sha256_mismatch' });
          continue;
        }
      }
      write({ id: d.id, type: d.type, source: d.source, status: 'pending' });
      seenIds.add(d.id);
      try {
        handlers[d.type](d);
        write({ id: d.id, type: d.type, status: 'applied' });
        results.push({ id: d.id, status: 'applied' });
      } catch {
        write({ id: d.id, type: d.type, status: 'failed' });
        results.push({ id: d.id, status: 'failed' });
      }
    }
    return results;
  } finally {
    unlinkSync(lockPath);
  }
}

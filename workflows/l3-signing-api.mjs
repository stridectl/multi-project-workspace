#!/usr/bin/env node
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DOCUMENT_DEFINITIONS = [
  { id: "ratification-checklist", file: "RATIFICATION-CHECKLIST.md" },
  { id: "l3-authorization-packet", file: "L3-AUTHORIZATION-PACKET.md" },
];
const ACTIONS = new Set(["ratify", "authorize"]);
const QUOTA_DECISIONS = new Set(["hold", "authorized-readonly"]);
const DEFAULT_RECORDS_DIR = path.resolve(
  os.homedir(),
  ".local/state/curl-ai-bridge/l3-signing",
);
const DEFAULT_DOCUMENTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../docs/governance",
);

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function conflict(message, cause) {
  return Object.assign(new Error(message), {
    status: 409,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function requireString(value, name, max) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw badRequest(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function optionalString(value, name, max) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > max) {
    throw badRequest(`${name} must be a string of at most ${max} characters`);
  }
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw badRequest(`${name} must be a boolean`);
  return value;
}

function parseSignedAt(value) {
  if (typeof value !== "string") throw badRequest("signedAt must be an ISO timestamp");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw badRequest("signedAt must be an ISO timestamp");
  return new Date(time).toISOString();
}

async function readJsonBody(request, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) throw badRequest("request body is required");
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("request body must be valid JSON");
  }
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function isLocalHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

async function ensurePrivateDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`records directory must be a real directory: ${dir}`);
  }
  await fs.chmod(dir, 0o700);
}

async function processStartIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return null;
    // After the parenthesized command, field 3 is state and field 22 is
    // starttime; the starttime value is therefore index 19 in this array.
    const fields = stat.slice(commandEnd + 1).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

function startIdentityHex(identity) {
  if (identity === null || identity === undefined) return "0";
  try {
    return BigInt(identity).toString(16);
  } catch {
    return "0";
  }
}

function parseWriteLockToken(observed) {
  const parts = String(observed).split("-");
  const pid = Number(parts[0]);
  const identityShape = parts.length >= 3 && /^[0-9a-f]+$/i.test(parts[1]) && parts[1] !== "0";
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    startIdentity: identityShape ? parts[1].toLowerCase() : null,
    requireIdentity: parts.length >= 3,
    legacy: parts.length < 3,
  };
}

async function processOwnerIsAlive(owner) {
  const pid = Number(owner?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const currentIdentity = await processStartIdentity(pid);
  if (currentIdentity !== null) {
    const expectedIdentity = String(owner.startIdentity ?? "").toLowerCase();
    if (expectedIdentity && expectedIdentity !== "0") {
      return startIdentityHex(currentIdentity) === expectedIdentity;
    }
    // If a new owner could not record an identity, do not reclaim its lock
    // merely because the PID is alive. Legacy tokens retain their behavior.
    if (owner.requireIdentity) return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM and unknown errors mean the process may exist. Fail closed when
    // no start identity is available rather than deleting a live owner's lock.
    return true;
  }
}

async function makeWriteLockToken() {
  const identity = await processStartIdentity(process.pid);
  return `${process.pid}-${startIdentityHex(identity)}-${randomUUID()}`;
}

export async function createSigningApi({
  token,
  recordsDir = DEFAULT_RECORDS_DIR,
  documentsDir = DEFAULT_DOCUMENTS_DIR,
  host = "127.0.0.1",
  port = 8787,
  logger = console,
} = {}) {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("token is required");
  }
  if (!isLocalHost(host)) {
    throw new Error("refusing non-local host; L3 signing is local-only");
  }

  const documents = {};
  for (const definition of DOCUMENT_DEFINITIONS) {
    const filePath = path.join(documentsDir, definition.file);
    const content = await fs.readFile(filePath);
    documents[definition.id] = {
      id: definition.id,
      file: definition.file,
      path: filePath,
      sha256: sha256(content),
    };
  }

  const contractPath = path.join(documentsDir, "L3-GOVERNANCE-CONTRACT.md");
  const contractSha256 = sha256(await fs.readFile(contractPath));

  async function validateGovernanceContract(checklistContent) {
    const currentContractHash = sha256(await fs.readFile(contractPath));
    if (currentContractHash !== contractSha256) {
      throw conflict("governance contract changed since the signing API started; restart it and re-sign");
    }
    const reference = /\*\*Reference:\*\*[^\n]*?sha256\s+`([0-9a-fA-F]{64})`/.exec(checklistContent.toString("utf8"));
    if (!reference) {
      throw conflict("ratification checklist has no readable governance contract hash");
    }
    if (reference[1].toLowerCase() !== currentContractHash) {
      throw conflict("ratification checklist does not match the current governance contract");
    }
  }

  await ensurePrivateDir(recordsDir);
  const snapshotsDir = path.join(recordsDir, "snapshots");
  await ensurePrivateDir(snapshotsDir);
  const indexPath = path.join(recordsDir, "index.jsonl");

  let queue = Promise.resolve();
  function withLock(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function removeStaleWriteLock(lockPath) {
    let observed;
    let lockStat;
    try {
      lockStat = await fs.lstat(lockPath);
      if (lockStat.isSymbolicLink() || !lockStat.isFile()) return false;
      observed = await fs.readFile(lockPath, "utf8");
    } catch (error) {
      return error.code === "ENOENT";
    }

    const owner = parseWriteLockToken(observed);
    const stale = owner.pid
      ? !(await processOwnerIsAlive(owner))
      : Date.now() - lockStat.mtimeMs >= 1000;
    if (!stale) return false;

    const quarantinePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
    try {
      // Rename first so there is no check-then-unlink window in which a
      // replacement lock can be deleted. The guard serializes new writers.
      await fs.rename(lockPath, quarantinePath);
    } catch (error) {
      return error.code === "ENOENT";
    }

    try {
      const movedStat = await fs.lstat(quarantinePath);
      const moved = await fs.readFile(quarantinePath, "utf8");
      if (
        moved !== observed ||
        movedStat.dev !== lockStat.dev ||
        movedStat.ino !== lockStat.ino
      ) {
        // Never overwrite a replacement lock while restoring an unexpected
        // move. Leave the moved file for manual recovery if restoration fails.
        try {
          await fs.link(quarantinePath, lockPath);
          await fs.rm(quarantinePath, { force: true });
        } catch {
          // The quarantine preserves the moved file; do not delete it blindly.
        }
        return false;
      }
      await fs.rm(quarantinePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  const writeGuardPath = path.join(recordsDir, ".write.guard");

  async function guardIdentityMatches(guardPath, expected) {
    try {
      const current = await fs.lstat(guardPath);
      return current.dev === expected.dev && current.ino === expected.ino;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }

  async function cleanupPublishedGuard(guardPath, ownerName, tempDir = null) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      let cleaned = true;
      try {
        await fs.rm(path.join(guardPath, ownerName), { force: true });
      } catch (error) {
        if (error.code !== "ENOENT") cleaned = false;
      }
      if (cleaned) {
        try {
          await fs.rmdir(guardPath);
        } catch (error) {
          if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") cleaned = false;
        }
      }
      if (cleaned) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async function removeStaleWriteGuard(guardPath) {
    let guardStat;
    try {
      guardStat = await fs.lstat(guardPath);
    } catch (error) {
      return error.code === "ENOENT";
    }
    if (guardStat.isSymbolicLink() || !guardStat.isDirectory()) return false;

    let names;
    try {
      names = await fs.readdir(guardPath);
    } catch (error) {
      return error.code === "ENOENT";
    }
    if (!await guardIdentityMatches(guardPath, guardStat)) return false;
    if (names.length === 0) {
      if (Date.now() - guardStat.mtimeMs < 1000) return false;
      try {
        // rmdir only succeeds while the directory is empty. A fresh guard
        // with an owner file therefore cannot be removed by this operation.
        if (!await guardIdentityMatches(guardPath, guardStat)) return false;
        await fs.rmdir(guardPath);
        return true;
      } catch (error) {
        return error.code === "ENOENT";
      }
    }

    const staleOwners = [];
    for (const name of names) {
      const ownerPath = path.join(guardPath, name);
      let ownerStat;
      let content;
      try {
        ownerStat = await fs.lstat(ownerPath);
        if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) return false;
        content = await fs.readFile(ownerPath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") continue;
        return false;
      }

      let owner = null;
      try {
        const parsed = JSON.parse(content);
        if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          owner = {
            pid: parsed.pid,
            startIdentity: typeof parsed.startIdentity === "string" && /^[0-9a-f]+$/i.test(parsed.startIdentity) && parsed.startIdentity !== "0"
              ? parsed.startIdentity
              : null,
            requireIdentity: true,
          };
        }
      } catch {
        // Malformed owners are recoverable only after the grace period.
      }
      if (owner && await processOwnerIsAlive(owner)) return false;
      if (!owner && Date.now() - ownerStat.mtimeMs < 1000) return false;
      staleOwners.push({ name, content });
    }

    for (const { name, content } of staleOwners) {
      const ownerPath = path.join(guardPath, name);
      if (!await guardIdentityMatches(guardPath, guardStat)) return false;
      try {
        // Owner filenames contain a unique guard ID. A replacement guard has
        // a different filename and cannot be unlinked by this stale recovery.
        if (await fs.readFile(ownerPath, "utf8") !== content) continue;
        await fs.unlink(ownerPath);
      } catch (error) {
        if (error.code !== "ENOENT") return false;
      }
    }
    try {
      if (!await guardIdentityMatches(guardPath, guardStat)) return false;
      await fs.rmdir(guardPath);
      return true;
    } catch (error) {
      return error.code === "ENOENT";
    }
  }

  async function acquireWriteGuard() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const guardId = randomUUID();
      const ownerName = `owner-${process.pid}-${guardId}`;
      const identity = await processStartIdentity(process.pid);
      const token = JSON.stringify({
        pid: process.pid,
        startIdentity: startIdentityHex(identity),
        id: guardId,
      });
      const tempDir = `${writeGuardPath}.tmp-${process.pid}-${guardId}`;
      let tempStat;
      try {
        await fs.mkdir(tempDir, { mode: 0o700 });
        tempStat = await fs.lstat(tempDir);
        // The owner is complete before the directory becomes visible at the
        // guard path; there is no mkdir/write empty-owner window.
        await fs.writeFile(path.join(tempDir, ownerName), token, { flag: "wx", mode: 0o600 });
      } catch (error) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }

      try {
        await fs.rename(tempDir, writeGuardPath);
      } catch (error) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        if (!["EEXIST", "ENOTEMPTY", "EBUSY", "ENOTDIR"].includes(error.code)) {
          if (error.code === "ENOENT" && Date.now() < deadline) continue;
          throw error;
        }
        if (await removeStaleWriteGuard(writeGuardPath)) continue;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }

      try {
        const published = await fs.lstat(writeGuardPath);
        if (published.dev !== tempStat.dev || published.ino !== tempStat.ino) {
          // Another guard replaced ours before we entered. Clean only our
          // unique owner/empty directory and retry with a fresh generation.
          if (!await cleanupPublishedGuard(writeGuardPath, ownerName, tempDir)) {
            throw new Error("could not clean replaced signing guard");
          }
          continue;
        }
        return {
          guardPath: writeGuardPath,
          ownerName,
          token,
          dev: published.dev,
          ino: published.ino,
          id: guardId,
        };
      } catch (error) {
        const cleaned = await cleanupPublishedGuard(writeGuardPath, ownerName, tempDir);
        if (cleaned && Date.now() < deadline) continue;
        throw error;
      }
    }
    throw conflict("timed out waiting for signing records guard");
  }

  async function releaseWriteGuard(guard) {
    let released = false;
    try {
      if (!await guardIdentityMatches(guard.guardPath, guard)) return;
      const ownerPath = path.join(guard.guardPath, guard.ownerName);
      const ownerStat = await fs.lstat(ownerPath);
      if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) return;

      const quarantinePath = `${ownerPath}.release-${process.pid}-${randomUUID()}`;
      await fs.rename(ownerPath, quarantinePath);
      const movedStat = await fs.lstat(quarantinePath);
      const content = await fs.readFile(quarantinePath, "utf8");
      if (
        movedStat.dev !== ownerStat.dev ||
        movedStat.ino !== ownerStat.ino ||
        content !== guard.token
      ) {
        try {
          await fs.link(quarantinePath, ownerPath);
          await fs.rm(quarantinePath, { force: true });
        } catch {
          // Preserve unexpected content for recovery rather than deleting it.
        }
        return;
      }
      await fs.rm(quarantinePath, { force: true });
      if (!await guardIdentityMatches(guard.guardPath, guard)) return;
      await fs.rmdir(guard.guardPath);
      released = true;
    } catch {
      // The finally block performs bounded, owner-specific cleanup.
    } finally {
      if (!released) await cleanupPublishedGuard(guard.guardPath, guard.ownerName);
    }
  }

  async function withWriteLockFile(task) {
    const lockPath = path.join(recordsDir, ".write.lock");
    const token = await makeWriteLockToken();
    const ownerPath = `${lockPath}.${token}.owner`;
    const deadline = Date.now() + 5000;
    let acquired = false;
    try {
      // Publish a fully written owner file with a hard link. This avoids an
      // empty lock window between open() and writeFile().
      await fs.writeFile(ownerPath, token, { flag: "wx", mode: 0o600 });
      while (!acquired) {
        try {
          await fs.link(ownerPath, lockPath);
          acquired = true;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          if (await removeStaleWriteLock(lockPath)) continue;
          if (Date.now() >= deadline) {
            throw conflict("timed out waiting for signing records lock");
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      await fs.rm(ownerPath, { force: true }).catch(() => {});
      try {
        return await task();
      } finally {
        try {
          if (await fs.readFile(lockPath, "utf8") === token) await fs.unlink(lockPath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    } finally {
      await fs.rm(ownerPath, { force: true }).catch(() => {});
    }
  }

  async function withWriteLock(task) {
    // All new API instances serialize guard acquisition, stale inspection,
    // owner release, and the records critical section. The hard-linked file
    // lock remains compatible with existing records and owner-token checks.
    const guard = await acquireWriteGuard();
    try {
      return await withWriteLockFile(task);
    } finally {
      await releaseWriteGuard(guard);
    }
  }

  async function readIndex() {
    let text;
    try {
      text = await fs.readFile(indexPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  }

  async function verifySnapshot(receipt) {
    if (
      typeof receipt.snapshot !== "string" ||
      typeof receipt.documentSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(receipt.documentSha256) ||
      path.isAbsolute(receipt.snapshot)
    ) {
      throw conflict("receipt has an invalid snapshot reference");
    }
    const root = path.resolve(recordsDir);
    const realRoot = await fs.realpath(root);
    const snapshotPath = path.resolve(root, receipt.snapshot);
    const relativeSnapshot = path.relative(root, snapshotPath);
    if (
      relativeSnapshot === ".." ||
      relativeSnapshot.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeSnapshot)
    ) {
      throw conflict("receipt snapshot escapes the records directory");
    }
    const snapshotStat = await fs.lstat(snapshotPath);
    if (snapshotStat.isSymbolicLink() || !snapshotStat.isFile()) {
      throw conflict("receipt snapshot is not a regular file");
    }
    const realSnapshot = await fs.realpath(snapshotPath);
    const realRelative = path.relative(realRoot, realSnapshot);
    if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw conflict("receipt snapshot escapes the records directory");
    }
    const content = await fs.readFile(realSnapshot);
    if (sha256(content) !== receipt.documentSha256) {
      throw conflict("receipt snapshot hash does not match the document hash");
    }
  }

  async function verifyReceiptChain(index) {
    const receipts = [];
    let previousHash = "genesis";
    for (const entry of index) {
      if (
        !entry ||
        typeof entry.receiptId !== "string" ||
        !/^[0-9a-f]{64}$/.test(entry.receiptId) ||
        typeof entry.receiptHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(entry.receiptHash)
      ) {
        throw conflict("receipt chain contains an invalid index entry");
      }
      let receipt;
      try {
        receipt = JSON.parse(
          await fs.readFile(path.join(recordsDir, `${entry.receiptId}.json`), "utf8"),
        );
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw conflict(`receipt chain validation failed: ${error.message}`);
        }
        if (error.code === "ENOENT") {
          throw conflict(`receipt chain validation failed: ${error.message}`, error);
        }
        if (error.code) throw error;
        throw conflict(`receipt chain validation failed: ${error.message}`);
      }
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
        throw conflict("receipt chain contains an invalid receipt");
      }
      try {
        await verifySnapshot(receipt);
      } catch (error) {
        if (error.status || (error.code && error.code !== "ENOENT")) throw error;
        throw conflict(`receipt snapshot validation failed: ${error.message}`, error.code ? error : undefined);
      }
      const { receiptId, receiptHash, ...payload } = receipt;
      let expectedHash;
      try {
        expectedHash = sha256(canonicalize(payload));
      } catch {
        throw conflict("receipt chain contains an invalid receipt");
      }
      if (
        receiptId !== entry.receiptId ||
        receiptHash !== entry.receiptHash ||
        receiptId !== expectedHash ||
        receiptHash !== expectedHash ||
        payload.prevReceiptHash !== previousHash ||
        entry.action !== receipt.action ||
        entry.documentId !== receipt.documentId ||
        entry.operator !== receipt.operator ||
        entry.recordedAt !== receipt.recordedAt
      ) {
        throw conflict(`receipt chain validation failed at ${entry.receiptId}`);
      }
      receipts.push(receipt);
      previousHash = receiptHash;
    }
    return { index, receipts };
  }

  async function readVerifiedIndex() {
    return verifyReceiptChain(await readIndex());
  }

  async function readSnapshotIfValid(snapshotPath, expectedHash) {
    const snapshotStat = await fs.lstat(snapshotPath);
    if (snapshotStat.isSymbolicLink() || !snapshotStat.isFile()) {
      throw conflict("receipt snapshot is not a regular file");
    }
    const content = await fs.readFile(snapshotPath);
    if (sha256(content) !== expectedHash) {
      throw conflict("receipt snapshot hash does not match the document hash");
    }
  }

  async function writeSnapshotAtomic(snapshotPath, content) {
    const expectedHash = sha256(content);
    try {
      await readSnapshotIfValid(snapshotPath, expectedHash);
      await fs.chmod(snapshotPath, 0o600);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const tmpPath = `${snapshotPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, content, { flag: "wx", mode: 0o600 });
      try {
        // Hard-link publication is atomic and never exposes partial content.
        await fs.link(tmpPath, snapshotPath);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await readSnapshotIfValid(snapshotPath, expectedHash);
      }
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  function indexEntryForReceipt(receipt) {
    return {
      receiptId: receipt.receiptId,
      receiptHash: receipt.receiptHash,
      recordedAt: receipt.recordedAt,
      action: receipt.action,
      documentId: receipt.documentId,
      operator: receipt.operator,
    };
  }

  async function writeIndexAtomic(nextIndex) {
    const indexTmpPath = `${indexPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.writeFile(
        indexTmpPath,
        `${nextIndex.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
      await fs.rename(indexTmpPath, indexPath);
      await fs.chmod(indexPath, 0o600);
    } finally {
      await fs.rm(indexTmpPath, { force: true }).catch(() => {});
    }
  }

  async function quarantineOrphan(receiptPath) {
    const orphanDir = path.join(recordsDir, "orphans");
    await ensurePrivateDir(orphanDir);
    const destination = path.join(
      orphanDir,
      `${path.basename(receiptPath)}.${process.pid}-${randomUUID()}`,
    );
    try {
      await fs.rename(receiptPath, destination);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async function recoverOrphanedReceipts() {
    let { index } = await readVerifiedIndex();
    const indexed = new Set(index.map((entry) => entry.receiptId));
    const names = await fs.readdir(recordsDir);
    const candidates = names
      .filter((name) => /^[0-9a-f]{64}\.json$/.test(name) && !indexed.has(name.slice(0, -5)))
      .sort();

    const pending = [];
    for (const name of candidates) {
      const receiptId = name.slice(0, -5);
      if (indexed.has(receiptId)) continue;
      const receiptPath = path.join(recordsDir, name);
      let stat;
      try {
        stat = await fs.lstat(receiptPath);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        await quarantineOrphan(receiptPath);
        continue;
      }

      let receipt;
      try {
        receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
      } catch (error) {
        if (error instanceof SyntaxError) {
          await quarantineOrphan(receiptPath);
          continue;
        }
        if (error.code === "ENOENT") continue;
        throw error;
      }

      if (!receipt || receipt.receiptId !== receiptId) {
        // A filename/internal-ID mismatch is deterministically invalid. Do not
        // turn it into an ENOENT retry loop for a different receipt file.
        await quarantineOrphan(receiptPath);
        continue;
      }

      pending.push({ receiptId, receiptPath, receipt });
    }

    let remaining = pending;
    while (remaining.length > 0) {
      const tip = index.length > 0 ? index[index.length - 1].receiptHash : "genesis";
      const matchIdx = remaining.findIndex((item) => item.receipt.prevReceiptHash === tip);
      if (matchIdx === -1) break;
      const [{ receiptId, receiptPath, receipt }] = remaining.splice(matchIdx, 1);

      const nextIndex = [...index, indexEntryForReceipt(receipt)];
      try {
        await verifyReceiptChain(nextIndex);
      } catch (error) {
        if (error.status === 409) {
          if (error.cause?.code === "ENOENT") throw error.cause;
          await quarantineOrphan(receiptPath);
          continue;
        }
        throw error;
      }
      // The receipt was fully published before the crash. Completing the index
      // publication recovers the record instead of silently dropping it.
      await writeIndexAtomic(nextIndex);
      index = nextIndex;
      indexed.add(receiptId);
    }

    for (const { receiptPath } of remaining) {
      // Receipts from another branch that cannot extend the chain are
      // preserved in orphans/ for audit.
      await quarantineOrphan(receiptPath);
    }
  }

  async function writeReceiptUnlocked(receipt) {
    const { index } = await readVerifiedIndex();
    const prevReceiptHash = index.length > 0 ? index[index.length - 1].receiptHash : "genesis";
    const payload = { ...receipt, recordedAt: new Date().toISOString(), prevReceiptHash };
    const receiptHash = sha256(canonicalize(payload));
    const finalReceipt = { ...payload, receiptId: receiptHash, receiptHash };
    if (index.some((entry) => entry.receiptId === finalReceipt.receiptId)) return finalReceipt;
    const receiptPath = path.join(recordsDir, `${finalReceipt.receiptId}.json`);
    const tmpPath = `${receiptPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.writeFile(
        tmpPath,
        `${JSON.stringify(finalReceipt, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
      try {
        // Hard-link publication is atomic and never replaces an existing
        // receipt with the same content-addressed ID.
        await fs.link(tmpPath, receiptPath);
      } catch (error) {
        if (error.code === "EEXIST") throw conflict("receipt ID collision; recover the existing record");
        throw error;
      }
      await fs.chmod(receiptPath, 0o600);
      await writeIndexAtomic([...index, indexEntryForReceipt(finalReceipt)]);
      return finalReceipt;
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  async function findLatestRatification() {
    const { index, receipts } = await readVerifiedIndex();
    for (let i = index.length - 1; i >= 0; i -= 1) {
      const entry = index[i];
      if (entry.action === "ratify" && entry.documentId === "ratification-checklist") {
        return receipts[i];
      }
    }
    return null;
  }

  async function sign(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw badRequest("body must be a JSON object");
    }
    const action = body.action;
    const documentId = body.document;
    if (!ACTIONS.has(action)) throw badRequest("action must be ratify or authorize");
    if (!DOCUMENT_DEFINITIONS.some((definition) => definition.id === documentId)) {
      throw badRequest("document must be ratification-checklist or l3-authorization-packet");
    }
    if ((action === "ratify") !== (documentId === "ratification-checklist")) {
      throw badRequest("ratify requires ratification-checklist; authorize requires l3-authorization-packet");
    }

    const operator = requireString(body.operator, "operator", 200);
    const role = requireString(body.role, "role", 200);
    const signedAt = parseSignedAt(body.signedAt);
    const signature = requireString(body.signature, "signature", 1000);
    const amendments = optionalString(body.amendments, "amendments", 4000);
    const quotaDecision = body.quotaDecision ?? "hold";
    if (!QUOTA_DECISIONS.has(quotaDecision)) {
      throw badRequest("quotaDecision must be hold or authorized-readonly");
    }
    const quotaLookupAuthorized = requireBoolean(body.quotaLookupAuthorized, "quotaLookupAuthorized");
    if (
      (quotaDecision === "authorized-readonly" && !quotaLookupAuthorized) ||
      (quotaDecision === "hold" && quotaLookupAuthorized)
    ) {
      throw badRequest("quotaDecision and quotaLookupAuthorized are inconsistent");
    }

    if (action === "ratify") {
      if (body.scopeApproved !== true) throw badRequest("scopeApproved must be true for ratification");
      if (body.ceilingsApproved !== true) throw badRequest("ceilingsApproved must be true for ratification");
    } else {
      requireString(body.authorizationId, "authorizationId", 200);
      requireString(body.scopeSummary, "scopeSummary", 4000);
      requireString(body.budgetSummary, "budgetSummary", 4000);
      optionalString(body.runPacketRef, "runPacketRef", 500);
    }

    const document = documents[documentId];
    const current = await fs.readFile(document.path);
    const currentHash = sha256(current);
    if (currentHash !== document.sha256) {
      throw conflict("document changed since the signing API started; restart it and re-sign");
    }
    const checklistContent = action === "ratify"
      ? current
      : await fs.readFile(documents["ratification-checklist"].path);
    if (action === "authorize" && sha256(checklistContent) !== documents["ratification-checklist"].sha256) {
      throw conflict("current checklist changed since the signing API started; restart it and re-ratify");
    }
    await validateGovernanceContract(checklistContent);
    const snapshotPath = path.join(snapshotsDir, `${documentId}-${currentHash}.md`);

    const baseReceipt = {
      api: "l3-signing-api/1",
      action,
      documentId,
      documentSha256: currentHash,
      snapshot: path.relative(recordsDir, snapshotPath),
      operator,
      role,
      signedAt,
      signature,
      amendments,
      quotaDecision,
      quotaLookupAuthorized,
      l3Execution: "not-authorized-by-this-api",
      receiptSemantics:
        action === "ratify" ? "policy-ratification-only" : "attestation-only-not-l3-approval",
      approvalEvidence: false,
    };
    if (action === "ratify") {
      baseReceipt.scopeApproved = body.scopeApproved;
      baseReceipt.ceilingsApproved = body.ceilingsApproved;
    }
    if (action === "authorize") {
      baseReceipt.authorizationStatus = "pending-separate-gates";
      baseReceipt.authorizationId = body.authorizationId;
      baseReceipt.scopeSummary = body.scopeSummary;
      baseReceipt.budgetSummary = body.budgetSummary;
      baseReceipt.runPacketRef = body.runPacketRef ?? "";
    }

    return withLock(() => withWriteLock(async () => {
      await recoverOrphanedReceipts();
      if (action === "authorize") {
        const prior = await findLatestRatification();
        if (!prior) throw conflict("ratify the checklist before authorizing L3");
        if (prior.action !== "ratify" || prior.documentId !== "ratification-checklist") {
          throw conflict("ratification receipt is invalid; re-ratify the current checklist");
        }
        if (prior.documentSha256 !== documents["ratification-checklist"].sha256) {
          throw conflict("ratification does not match the current checklist; re-ratify before authorizing");
        }
        if (prior.scopeApproved !== true || prior.ceilingsApproved !== true) {
          throw conflict("ratification does not include the required scope and ceiling approvals");
        }
        if (prior.quotaDecision !== quotaDecision || prior.quotaLookupAuthorized !== quotaLookupAuthorized) {
          throw conflict("authorization quota decision must match the ratification; re-ratify before authorizing");
        }
        if (prior.operator !== operator || prior.role !== role) {
          throw conflict("authorization must use the same operator/role as the ratification");
        }
      }
      await writeSnapshotAtomic(snapshotPath, current);
      return writeReceiptUnlocked(baseReceipt);
    }));
  }

  async function listRecords() {
    return withLock(() => withWriteLock(async () => {
      await recoverOrphanedReceipts();
      const { receipts } = await readVerifiedIndex();
      return receipts;
    }));
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/health") {
        sendJson(response, 200, {
          ok: true,
          service: "l3-signing-api/1",
          l3Execution: "not-authorized-by-this-api",
          documents: Object.values(documents).map(({ id, file, sha256 }) => ({ id, file, sha256 })),
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/documents") {
        const header = request.headers.authorization ?? "";
        const match = /^Bearer\s+(.+)$/i.exec(header);
        if (!match || !safeEqual(match[1].trim(), token)) {
          response.writeHead(401, { "www-authenticate": "Bearer" });
          response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return;
        }
        sendJson(response, 200, { ok: true, documents: Object.values(documents) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/records") {
        const header = request.headers.authorization ?? "";
        const match = /^Bearer\s+(.+)$/i.exec(header);
        if (!match || !safeEqual(match[1].trim(), token)) {
          response.writeHead(401, { "www-authenticate": "Bearer" });
          response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return;
        }
        sendJson(response, 200, { ok: true, receipts: await listRecords() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/sign") {
        const header = request.headers.authorization ?? "";
        const match = /^Bearer\s+(.+)$/i.exec(header);
        if (!match || !safeEqual(match[1].trim(), token)) {
          response.writeHead(401, { "www-authenticate": "Bearer" });
          response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return;
        }
        if (!String(request.headers["content-type"] ?? "").toLowerCase().includes("application/json")) {
          throw badRequest("content-type must be application/json");
        }
        const body = await readJsonBody(request);
        const receipt = await sign(body);
        logger.log(`L3 signing receipt ${receipt.receiptId} recorded`);
        sendJson(response, 201, { ok: true, receipt });
        return;
      }
      sendJson(response, 404, { ok: false, error: "not found" });
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) logger.error(`L3 signing API error: ${error.message}`);
      sendJson(response, status, { ok: false, error: error.message });
    }
  });

  return {
    server,
    host,
    port,
    documents,
    recordsDir,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const token = process.env.L3_SIGNING_TOKEN;
  if (!token) {
    console.error("L3_SIGNING_TOKEN is required");
    process.exit(1);
  }
  const host = process.env.L3_SIGNING_HOST ?? "127.0.0.1";
  if (!isLocalHost(host)) {
    console.error("refusing non-local host; L3 signing is local-only");
    process.exit(1);
  }
  const port = Number(process.env.L3_SIGNING_PORT ?? 8787);
  createSigningApi({
    token,
    host,
    port,
    recordsDir: process.env.L3_SIGNING_RECORDS ?? DEFAULT_RECORDS_DIR,
    documentsDir: process.env.L3_SIGNING_DOCUMENTS_DIR ?? DEFAULT_DOCUMENTS_DIR,
  })
    .then((api) => {
      api.server.listen(api.port, api.host, () => {
        const actualPort = api.server.address().port;
        console.log(`L3 signing API listening on http://${api.host}:${actualPort}`);
        console.log(`Records: ${api.recordsDir}`);
        console.log("L3 execution is not authorized by this API.");
      });
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

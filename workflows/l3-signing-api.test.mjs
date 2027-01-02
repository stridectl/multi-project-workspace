import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSigningApi } from "./l3-signing-api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const documentsDir = path.resolve(here, "../docs/governance");
const scratchRoot = os.tmpdir();

async function startApi(options = {}) {
  await fs.mkdir(scratchRoot, { recursive: true });
  const recordsDir = options.recordsDir ?? await mkdtemp(path.join(scratchRoot, "l3-signing-test-"));
  const ownsRecords = !options.recordsDir;
  const api = await createSigningApi({
    token: "test-token",
    recordsDir,
    documentsDir: options.documentsDir ?? documentsDir,
    host: "127.0.0.1",
    port: 0,
  });
  await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${api.server.address().port}`;
  return {
    api,
    baseUrl,
    recordsDir,
    async close() {
      await api.close();
      if (ownsRecords) await rm(recordsDir, { recursive: true, force: true });
    },
  };
}

async function post(baseUrl, body, token = "test-token") {
  const response = await fetch(`${baseUrl}/sign`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const ratification = {
  action: "ratify",
  document: "ratification-checklist",
  operator: "Test Operator",
  role: "L3 Operator",
  signedAt: new Date().toISOString(),
  signature: "typed test signature",
  scopeApproved: true,
  ceilingsApproved: true,
  quotaDecision: "hold",
  quotaLookupAuthorized: false,
  amendments: "none",
};

const authorization = {
  action: "authorize",
  document: "l3-authorization-packet",
  operator: "Test Operator",
  role: "L3 Operator",
  signedAt: new Date().toISOString(),
  signature: "typed test authorization",
  authorizationId: "L3-TEST-001",
  scopeSummary: "MPW/STR explicit worktrees; no production writes",
  budgetSummary: "candidate ceilings; no rollover",
  quotaDecision: "hold",
  quotaLookupAuthorized: false,
};

test("health exposes documents and never claims L3 execution authorization", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const response = await fetch(`${ctx.baseUrl}/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.l3Execution, "not-authorized-by-this-api");
  assert.equal(body.documents.length, 2);
  assert.ok(body.documents.every((document) => !("path" in document)));
  assert.deepEqual(
    body.documents.map((document) => document.id).sort(),
    ["l3-authorization-packet", "ratification-checklist"],
  );
});

test("signing requires the bearer token", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  assert.equal((await post(ctx.baseUrl, ratification, "")).status, 401);
  assert.equal((await post(ctx.baseUrl, ratification, "wrong-token")).status, 401);
});

test("ratification records a hash-chained receipt without authorizing L3 execution", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.receipt.action, "ratify");
  assert.equal(result.body.receipt.documentId, "ratification-checklist");
  assert.equal(result.body.receipt.operator, "Test Operator");
  assert.equal(result.body.receipt.l3Execution, "not-authorized-by-this-api");
  assert.equal(result.body.receipt.receiptSemantics, "policy-ratification-only");
  assert.equal(result.body.receipt.approvalEvidence, false);
  assert.ok(!Number.isNaN(Date.parse(result.body.receipt.recordedAt)));
  assert.match(result.body.receipt.documentSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.body.receipt.prevReceiptHash, "genesis");
  assert.equal(result.body.receipt.receiptId, result.body.receipt.receiptHash);

  const records = await (await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  })).json();
  assert.equal(records.receipts.length, 1);
  assert.equal(records.receipts[0].receiptId, result.body.receipt.receiptId);
  const snapshot = await fs.readFile(path.join(ctx.recordsDir, result.body.receipt.snapshot), "utf8");
  assert.equal(snapshot, await fs.readFile(path.join(documentsDir, "RATIFICATION-CHECKLIST.md"), "utf8"));
  const indexEntry = JSON.parse((await fs.readFile(path.join(ctx.recordsDir, "index.jsonl"), "utf8")).trim());
  assert.equal(indexEntry.recordedAt, result.body.receipt.recordedAt);
});

test("authorization requires a prior ratification", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const result = await post(ctx.baseUrl, authorization);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /ratify the checklist/);
  assert.deepEqual(await fs.readdir(path.join(ctx.recordsDir, "snapshots")), []);
});

test("authorization after ratification records scope/budget and preserves L3 hold", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const ratificationResult = await post(ctx.baseUrl, ratification);
  assert.equal(ratificationResult.status, 201);
  const authorizationResult = await post(ctx.baseUrl, authorization);
  assert.equal(authorizationResult.status, 201);
  assert.equal(authorizationResult.body.receipt.action, "authorize");
  assert.equal(authorizationResult.body.receipt.documentId, "l3-authorization-packet");
  assert.equal(authorizationResult.body.receipt.authorizationId, "L3-TEST-001");
  assert.equal(authorizationResult.body.receipt.l3Execution, "not-authorized-by-this-api");
  assert.equal(authorizationResult.body.receipt.receiptSemantics, "attestation-only-not-l3-approval");
  assert.equal(authorizationResult.body.receipt.authorizationStatus, "pending-separate-gates");
  assert.equal(authorizationResult.body.receipt.approvalEvidence, false);
  assert.equal(
    authorizationResult.body.receipt.prevReceiptHash,
    ratificationResult.body.receipt.receiptHash,
  );

  const records = await (await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  })).json();
  assert.equal(records.receipts.length, 2);
  assert.equal(records.receipts[0].action, "ratify");
  assert.equal(records.receipts[1].action, "authorize");
});

test("inconsistent quota decisions and incomplete ratification are rejected", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const inconsistent = {
    ...ratification,
    quotaDecision: "hold",
    quotaLookupAuthorized: true,
  };
  assert.equal((await post(ctx.baseUrl, inconsistent)).status, 400);

  const notRatified = { ...ratification, scopeApproved: false };
  assert.equal((await post(ctx.baseUrl, notRatified)).status, 400);

  const incompleteAuthorization = {
    ...authorization,
    scopeSummary: "",
  };
  assert.equal((await post(ctx.baseUrl, incompleteAuthorization)).status, 400);
});

test("authorization requires the ratification quota decision to match", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  assert.equal((await post(ctx.baseUrl, ratification)).status, 201);
  const mismatched = {
    ...authorization,
    quotaDecision: "authorized-readonly",
    quotaLookupAuthorized: true,
  };
  const result = await post(ctx.baseUrl, mismatched);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /quota decision must match/);
});

test("authorization rejects an older checklist ratification after API restart", async () => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-restart-records-"));
  const docsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-restart-docs-"));
  let first;
  let second;
  try {
    for (const file of ["RATIFICATION-CHECKLIST.md", "L3-AUTHORIZATION-PACKET.md", "L3-GOVERNANCE-CONTRACT.md"]) {
      await fs.copyFile(path.join(documentsDir, file), path.join(docsDir, file));
    }
    first = await startApi({ recordsDir, documentsDir: docsDir });
    assert.equal((await post(first.baseUrl, ratification)).status, 201);
    await first.close();
    first = undefined;

    await fs.appendFile(path.join(docsDir, "RATIFICATION-CHECKLIST.md"), "\nchanged after ratification\n");
    second = await startApi({ recordsDir, documentsDir: docsDir });
    const result = await post(second.baseUrl, authorization);
    assert.equal(result.status, 409);
    assert.match(result.body.error, /current checklist|re-ratify/);
  } finally {
    if (first) await first.close();
    if (second) await second.close();
    await rm(recordsDir, { recursive: true, force: true });
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("authorization fails closed when a ratification receipt is altered", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const ratified = await post(ctx.baseUrl, ratification);
  assert.equal(ratified.status, 201);
  const receiptPath = path.join(ctx.recordsDir, `${ratified.body.receipt.receiptId}.json`);
  const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
  receipt.operator = "Altered Operator";
  await fs.writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  const result = await post(ctx.baseUrl, authorization);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /receipt chain validation failed/);
  const recordsResponse = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(recordsResponse.status, 409);
});

test("authorization does not fall back when the latest ratification receipt is missing", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const first = await post(ctx.baseUrl, ratification);
  const second = await post(ctx.baseUrl, ratification);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  await fs.rm(path.join(ctx.recordsDir, `${second.body.receipt.receiptId}.json`));

  const result = await post(ctx.baseUrl, authorization);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /receipt chain validation failed/);
});

test("records directories and files are owner-only on POSIX", async (t) => {
  if (os.platform() === "win32") return;
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-modes-"));
  await fs.chmod(recordsDir, 0o755);
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });
  const ratified = await post(ctx.baseUrl, ratification);
  assert.equal(ratified.status, 201);

  const mode = async (target) => (await fs.stat(target)).mode & 0o777;
  assert.equal(await mode(recordsDir), 0o700);
  assert.equal(await mode(path.join(recordsDir, "snapshots")), 0o700);
  assert.equal(await mode(path.join(recordsDir, "index.jsonl")), 0o600);
  assert.equal(await mode(path.join(recordsDir, `${ratified.body.receipt.receiptId}.json`)), 0o600);
  assert.equal(await mode(path.join(recordsDir, ratified.body.receipt.snapshot)), 0o600);
});

test("concurrent API instances preserve a single receipt chain", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-concurrent-"));
  let first;
  let second;
  t.after(async () => {
    if (first) await first.close();
    if (second) await second.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  first = await startApi({ recordsDir });
  second = await startApi({ recordsDir });

  const results = await Promise.all([
    post(first.baseUrl, ratification),
    post(second.baseUrl, {
      ...ratification,
      signature: "typed test signature 2",
      signedAt: new Date().toISOString(),
    }),
  ]);
  assert.deepEqual(results.map((result) => result.status), [201, 201]);

  const entries = (await fs.readFile(path.join(recordsDir, "index.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
  for (const result of results) {
    assert.ok(entries.some((entry) => entry.receiptId === result.body.receipt.receiptId));
  }
  const receipts = await Promise.all(entries.map(async (entry) =>
    JSON.parse(await fs.readFile(path.join(recordsDir, `${entry.receiptId}.json`), "utf8"))
  ));
  assert.equal(receipts[1].prevReceiptHash, receipts[0].receiptHash);
  assert.notEqual(receipts[0].receiptHash, receipts[1].receiptHash);
  assert.equal(await fs.access(path.join(recordsDir, ".write.lock")).then(() => true, () => false), false);
});

test("guard publication cannot overwrite a live competing guard", { timeout: 10000 }, async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-guard-race-"));
  let first;
  let second;
  t.after(async () => {
    if (first) await first.close();
    if (second) await second.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  first = await startApi({ recordsDir });
  second = await startApi({ recordsDir });

  const originalRename = fs.rename;
  const indexPath = path.join(recordsDir, "index.jsonl");
  let guardPublications = 0;
  let secondIndexPaused = false;
  let markFirstReady;
  let allowFirst;
  let markFirstAttempted;
  let markSecondCritical;
  let allowSecond;
  const firstReady = new Promise((resolve) => { markFirstReady = resolve; });
  const firstMayPublish = new Promise((resolve) => { allowFirst = resolve; });
  const firstAttempted = new Promise((resolve) => { markFirstAttempted = resolve; });
  const secondCritical = new Promise((resolve) => { markSecondCritical = resolve; });
  const secondMayPublish = new Promise((resolve) => { allowSecond = resolve; });

  fs.rename = async (source, destination) => {
    if (String(source).includes(".write.guard.tmp-")) {
      guardPublications++;
      if (guardPublications === 1) {
        markFirstReady();
        await firstMayPublish;
        try {
          return await originalRename(source, destination);
        } finally {
          markFirstAttempted();
        }
      }
    }
    if (destination === indexPath && !secondIndexPaused) {
      secondIndexPaused = true;
      markSecondCritical();
      await secondMayPublish;
    }
    return originalRename(source, destination);
  };
  t.after(() => { fs.rename = originalRename; });

  const firstResult = post(first.baseUrl, ratification);
  await firstReady;
  const secondResult = post(second.baseUrl, {
    ...ratification,
    signature: "typed test competing guard",
    signedAt: new Date().toISOString(),
  });
  await secondCritical;
  allowFirst();
  await firstAttempted;
  allowSecond();

  const results = await Promise.all([firstResult, secondResult]);
  assert.deepEqual(results.map((result) => result.status), [201, 201]);
  const entries = (await fs.readFile(indexPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
  for (const result of results) {
    assert.ok(entries.some((entry) => entry.receiptId === result.body.receipt.receiptId));
  }
});

test("guard publication and release errors clean up for later writers", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const guardPath = path.join(ctx.recordsDir, ".write.guard");

  const originalLstat = fs.lstat;
  let failGuardLstat = true;
  fs.lstat = async (target, ...args) => {
    if (failGuardLstat && target === guardPath) {
      failGuardLstat = false;
      const error = new Error("simulated guard lstat failure");
      error.code = "EIO";
      throw error;
    }
    return originalLstat(target, ...args);
  };
  t.after(() => { fs.lstat = originalLstat; });
  const first = await post(ctx.baseUrl, ratification);
  assert.equal(first.status, 201);
  fs.lstat = originalLstat;
  assert.equal(await fs.access(guardPath).then(() => true, () => false), false);

  const originalRename = fs.rename;
  let failGuardRelease = true;
  fs.rename = async (source, destination) => {
    if (
      failGuardRelease &&
      String(source).includes(".write.guard/owner-") &&
      String(destination).includes(".release-")
    ) {
      failGuardRelease = false;
      const error = new Error("simulated guard release failure");
      error.code = "EIO";
      throw error;
    }
    return originalRename(source, destination);
  };
  t.after(() => { fs.rename = originalRename; });
  const second = await post(ctx.baseUrl, {
    ...ratification,
    signature: "typed test guard release retry",
    signedAt: new Date().toISOString(),
  });
  assert.equal(second.status, 201);
  fs.rename = originalRename;
  assert.equal(await fs.access(guardPath).then(() => true, () => false), false);
});

test("stale write locks from dead owners are recovered", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-stale-lock-"));
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(Number.isInteger(child.pid));
  const lockPath = path.join(recordsDir, ".write.lock");
  await fs.writeFile(lockPath, `${child.pid}-stale`, { mode: 0o600 });
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
});

test("aged empty write locks are recovered", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-empty-lock-"));
  const lockPath = path.join(recordsDir, ".write.lock");
  await fs.writeFile(lockPath, "", { mode: 0o600 });
  const old = new Date(Date.now() - 5000);
  await fs.utimes(lockPath, old, old);
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
});

test("receipt orphan recovery completes the index without losing attestation flags", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const originalRename = fs.rename;
  const indexPath = path.join(ctx.recordsDir, "index.jsonl");
  let failIndexRename = true;
  fs.rename = async (source, destination) => {
    if (failIndexRename && destination === indexPath) {
      failIndexRename = false;
      const error = new Error("simulated index publication crash");
      error.code = "EIO";
      throw error;
    }
    return originalRename(source, destination);
  };
  t.after(() => { fs.rename = originalRename; });

  const failed = await post(ctx.baseUrl, ratification);
  assert.equal(failed.status, 500);
  fs.rename = originalRename;

  const orphanName = (await fs.readdir(ctx.recordsDir))
    .find((name) => /^[0-9a-f]{64}\.json$/.test(name));
  assert.ok(orphanName);
  const orphanPath = path.join(ctx.recordsDir, orphanName);
  const orphan = JSON.parse(await fs.readFile(orphanPath, "utf8"));
  assert.equal(orphan.l3Execution, "not-authorized-by-this-api");
  assert.equal(orphan.approvalEvidence, false);

  const originalReadFile = fs.readFile;
  t.after(() => { fs.readFile = originalReadFile; });

  const snapshotPath = path.join(ctx.recordsDir, orphan.snapshot);
  let failSnapshotRead = true;
  fs.readFile = async (target, ...args) => {
    if (failSnapshotRead && target === snapshotPath) {
      failSnapshotRead = false;
      const error = new Error("simulated transient snapshot read failure");
      error.code = "ENOENT";
      throw error;
    }
    return originalReadFile(target, ...args);
  };
  const missingResponse = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(missingResponse.status, 500);
  fs.readFile = originalReadFile;
  await fs.lstat(orphanPath);

  let failOrphanRead = true;
  fs.readFile = async (target, ...args) => {
    if (failOrphanRead && target === orphanPath) {
      failOrphanRead = false;
      const error = new Error("simulated transient receipt read failure");
      error.code = "EIO";
      throw error;
    }
    return originalReadFile(target, ...args);
  };
  const transientResponse = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(transientResponse.status, 500);
  fs.readFile = originalReadFile;
  await fs.lstat(orphanPath);

  const response = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(response.status, 200);
  const records = await response.json();
  assert.equal(records.receipts.length, 1);
  assert.equal(records.receipts[0].receiptId, orphan.receiptId);
  assert.equal(records.receipts[0].l3Execution, "not-authorized-by-this-api");
  assert.equal(records.receipts[0].approvalEvidence, false);

  const second = await post(ctx.baseUrl, {
    ...ratification,
    signature: "typed test signature after recovery",
    signedAt: new Date().toISOString(),
  });
  assert.equal(second.status, 201);
  assert.equal(second.body.receipt.prevReceiptHash, orphan.receiptHash);
  const entries = (await fs.readFile(indexPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].receiptId, orphan.receiptId);
  assert.equal(entries[1].receiptId, second.body.receipt.receiptId);
});

test("reused PID with mismatched start identity cannot retain the write lock", {
  skip: process.platform !== "linux",
}, async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-pid-reuse-"));
  const lockPath = path.join(recordsDir, ".write.lock");
  await fs.writeFile(
    lockPath,
    `${process.pid}-deadbeef-00000000-0000-0000-0000-000000000000`,
    { mode: 0o600 },
  );
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
});

test("unknown owner identity is recovered after confirmed process death", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-unknown-owner-"));
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(Number.isInteger(child.pid));
  const lockPath = path.join(recordsDir, ".write.lock");
  await fs.writeFile(
    lockPath,
    `${child.pid}-0-00000000-0000-0000-0000-000000000000`,
    { mode: 0o600 },
  );
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(await fs.access(lockPath).then(() => true, () => false), false);
});

test("stale guard directories are recovered before signing", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-stale-guard-"));
  const guardDir = path.join(recordsDir, ".write.guard");
  await fs.mkdir(guardDir, { mode: 0o700 });
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(Number.isInteger(child.pid));
  await fs.writeFile(
    path.join(guardDir, `owner-${child.pid}-stale`),
    JSON.stringify({ pid: child.pid, startIdentity: "0", id: "stale" }),
    { mode: 0o600 },
  );
  let ctx;
  t.after(async () => {
    if (ctx) await ctx.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  ctx = await startApi({ recordsDir });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(await fs.access(guardDir).then(() => true, () => false), false);
});

test("orphan filename and internal ID mismatch is quarantined without blocking signing", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const orphanId = "a".repeat(64);
  const claimedId = "b".repeat(64);
  const orphanPath = path.join(ctx.recordsDir, `${orphanId}.json`);
  await fs.writeFile(orphanPath, JSON.stringify({
    receiptId: claimedId,
    receiptHash: claimedId,
    prevReceiptHash: "genesis",
  }));

  const response = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).receipts, []);
  assert.equal(await fs.access(orphanPath).then(() => true, () => false), false);
  const orphanDir = path.join(ctx.recordsDir, "orphans");
  assert.ok((await fs.readdir(orphanDir)).some((name) => name.startsWith(`${orphanId}.json`)));

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
});

test("non-local signing hosts are refused", async () => {
  await assert.rejects(
    createSigningApi({ token: "test-token", host: "0.0.0.0" }),
    /local-only/,
  );
});

test("ratification rejects a governance contract changed after API startup", async (t) => {
  const docsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-contract-change-"));
  for (const file of ["RATIFICATION-CHECKLIST.md", "L3-AUTHORIZATION-PACKET.md", "L3-GOVERNANCE-CONTRACT.md"]) {
    await fs.copyFile(path.join(documentsDir, file), path.join(docsDir, file));
  }
  const ctx = await startApi({ documentsDir: docsDir });
  t.after(async () => {
    await ctx.close();
    await rm(docsDir, { recursive: true, force: true });
  });
  assert.equal((await post(ctx.baseUrl, ratification)).status, 201);

  await fs.appendFile(path.join(docsDir, "L3-GOVERNANCE-CONTRACT.md"), "\nchanged contract\n");
  const authorizationResult = await post(ctx.baseUrl, authorization);
  assert.equal(authorizationResult.status, 409);
  assert.match(authorizationResult.body.error, /governance contract changed|current governance contract/);
  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 409);
  assert.match(result.body.error, /governance contract changed|current governance contract/);
});

test("interrupted index temporary files do not block later writes", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  assert.equal((await post(ctx.baseUrl, ratification)).status, 201);
  await fs.writeFile(path.join(ctx.recordsDir, "index.jsonl.tmp-interrupted"), '{"partial"');

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  const entries = (await fs.readFile(path.join(ctx.recordsDir, "index.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(entries.length, 2);
});

test("concurrent ratification cannot invalidate an authorization operator binding", async (t) => {
  const recordsDir = await mkdtemp(path.join(scratchRoot, "l3-signing-operator-race-"));
  let first;
  let second;
  t.after(async () => {
    if (first) await first.close();
    if (second) await second.close();
    await rm(recordsDir, { recursive: true, force: true });
  });
  first = await startApi({ recordsDir });
  second = await startApi({ recordsDir });
  assert.equal((await post(first.baseUrl, ratification)).status, 201);
  const otherRatification = {
    ...ratification,
    operator: "Other Operator",
    signedAt: new Date().toISOString(),
  };

  const [authorizationResult, otherResult] = await Promise.all([
    post(second.baseUrl, authorization),
    post(first.baseUrl, otherRatification),
  ]);
  assert.equal(otherResult.status, 201);
  assert.ok([201, 409].includes(authorizationResult.status));
  if (authorizationResult.status === 201) {
    const entries = (await fs.readFile(path.join(recordsDir, "index.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const authorizationEntry = entries.find((entry) => entry.action === "authorize");
    const authorizationReceipt = JSON.parse(await fs.readFile(
      path.join(recordsDir, `${authorizationEntry.receiptId}.json`), "utf8"
    ));
    const previousReceipt = JSON.parse(await fs.readFile(
      path.join(recordsDir, `${authorizationReceipt.prevReceiptHash}.json`), "utf8"
    ));
    assert.equal(previousReceipt.action, "ratify");
    assert.equal(previousReceipt.operator, "Test Operator");
  }
});

test("receipt verification rejects altered snapshots", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const ratified = await post(ctx.baseUrl, ratification);
  assert.equal(ratified.status, 201);
  await fs.writeFile(path.join(ctx.recordsDir, ratified.body.receipt.snapshot), "altered snapshot\n");

  const response = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(response.status, 409);
});

test("snapshot publication remains immutable across repeated ratifications", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const first = await post(ctx.baseUrl, ratification);
  assert.equal(first.status, 201);
  const snapshotPath = path.join(ctx.recordsDir, first.body.receipt.snapshot);
  const before = await fs.stat(snapshotPath);

  const second = await post(ctx.baseUrl, {
    ...ratification,
    signature: "typed test signature 2",
    signedAt: new Date().toISOString(),
  });
  assert.equal(second.status, 201);
  assert.equal(second.body.receipt.snapshot, first.body.receipt.snapshot);

  const after = await fs.stat(snapshotPath);
  assert.equal(after.ino, before.ino);
  assert.equal(
    await fs.readFile(snapshotPath, "utf8"),
    await fs.readFile(path.join(documentsDir, "RATIFICATION-CHECKLIST.md"), "utf8"),
  );
  const response = await fetch(`${ctx.baseUrl}/records`, {
    headers: { authorization: "Bearer test-token" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await fs.readdir(path.join(ctx.recordsDir, "snapshots"))).filter((name) => name.includes(".tmp-")),
    [],
  );
});

test("write lock publishes a complete owner token before acquisition", async (t) => {
  const ctx = await startApi();
  t.after(() => ctx.close());
  const originalLink = fs.link;
  const lockPath = path.join(ctx.recordsDir, ".write.lock");
  const observedOwners = [];
  fs.link = async (source, destination) => {
    if (destination === lockPath) {
      observedOwners.push(await fs.readFile(source, "utf8"));
    }
    return originalLink(source, destination);
  };
  t.after(() => { fs.link = originalLink; });

  const result = await post(ctx.baseUrl, ratification);
  assert.equal(result.status, 201);
  assert.equal(observedOwners.length, 1);
  assert.match(observedOwners[0], /^\d+-[0-9a-f-]+$/);
});

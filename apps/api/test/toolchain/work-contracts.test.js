import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTRACTS,
  normalizeWorkReference,
  normalizeDiscoveryEvidence,
  normalizePlanEnvelope,
  normalizeExecutionRequest,
  normalizeExecutionResult,
  normalizeReviewVerdict,
  projectTaskReference,
  projectCaseReference,
  projectJobReference,
  projectWorkItemReference,
  contractFingerprint,
} from "../../src/toolchain/dispatch/work-contracts.js";
const at = "2026-12-01T12:00:00.000Z";
const mkPlan = () =>
  normalizePlanEnvelope({
    planId: "PLAN-9",
    planner: { id: "planner-1", role: "planner" },
    binding: {
      schema: "swarm-build-plan/v1",
      workItemId: "WI-JOB-9",
      planRevision: 2,
      baseHeadSha: "a".repeat(40),
      allowlist: ["src/"],
      testTargets: ["npm test"],
      acceptance: ["tests pass"],
      createdAt: at,
    },
  });
test("work references bind kind to authoritative store", () => {
  assert.deepEqual(normalizeWorkReference({ kind: "task", id: "42" }), {
    schema: CONTRACTS.workReference,
    kind: "task",
    id: "42",
    sourceStore: "application-db.tasks",
    projectId: null,
    revision: null,
  });
  assert.throws(
    () =>
      normalizeWorkReference({
        kind: "task",
        id: "42",
        sourceStore: "swarm-state.job-registry",
      }),
    /store_mismatch/,
  );
  assert.throws(
    () => normalizeWorkReference({ kind: "work-item", id: "" }),
    /id_required/,
  );
});
test("read-only adapters preserve source identities", () => {
  assert.equal(projectTaskReference({ id: 42, project: "workspace" }).id, "42");
  assert.equal(
    projectCaseReference({
      case_id: "CORE-C-001",
      project_id: "core",
      version: 3,
    }).revision,
    3,
  );
  assert.equal(
    projectJobReference({ jobId: "JOB-9" }).sourceStore,
    "swarm-state.job-registry",
  );
  assert.equal(
    projectWorkItemReference({ workItemId: "WI-9" }).kind,
    "work-item",
  );
});
test("evidence captures provenance but grants no authority", () => {
  const e = normalizeDiscoveryEvidence({
    evidenceId: "EV-1",
    sourceType: "test_run",
    sourceRef: "ci://run/123",
    summary: "Tests passed",
    sha256: "b".repeat(64),
    trust: "verified",
    producer: { kind: "sibling", id: "codex", role: "discoverer" },
    observedAt: at,
  });
  assert.equal(e.grantsExecutionAuthority, false);
  assert.throws(
    () =>
      normalizeDiscoveryEvidence({
        evidenceId: "EV-2",
        sourceType: "test_run",
        sourceRef: "ci://124",
        summary: "Missing hash",
        trust: "verified",
        producer: { kind: "system", id: "ci" },
        observedAt: at,
      }),
    /verified_evidence_requires_sha256/,
  );
});
test("planner binding is monotonic and read-only", () => {
  const p = mkPlan();
  assert.equal(p.schema, CONTRACTS.plan);
  assert.equal(p.readOnly, true);
  assert.equal(p.revision, 2);
  assert.equal(p.grantsExecutionAuthority, false);
  assert.throws(
    () =>
      normalizePlanEnvelope({
        planId: "P",
        planner: { id: "w", role: "worker" },
        binding: {
          schema: "swarm-build-plan/v1",
          workItemId: "WI-1",
          planRevision: 1,
          baseHeadSha: "abc",
          createdAt: at,
        },
      }),
    /planner_role_required/,
  );
});
test("execution request requires authorization and exact work-plan binding", () => {
  const p = mkPlan(),
    r = normalizeExecutionRequest({
      requestId: "REQ-9",
      idempotencyKey: "REQ-9:1",
      work: { kind: "work-item", id: "WI-JOB-9" },
      plan: p,
      planRevision: 2,
      requester: { id: "parent-1", role: "parent" },
      authorizationRef: "operator-auth-77",
      requestedAt: at,
    });
  assert.equal(r.mode, "execute");
  assert.throws(
    () =>
      normalizeExecutionRequest({
        requestId: "R",
        idempotencyKey: "k",
        work: { kind: "task", id: "42" },
        plan: p,
        planRevision: 2,
        requester: { id: "planner", role: "planner" },
        authorizationRef: "auth",
        requestedAt: at,
      }),
    /requester_not_authorized/,
  );
  assert.throws(
    () =>
      normalizeExecutionRequest({
        requestId: "R",
        idempotencyKey: "k",
        work: { kind: "work-item", id: "WI-other" },
        plan: p,
        planRevision: 2,
        requester: { id: "parent", role: "parent" },
        authorizationRef: "auth",
        requestedAt: at,
      }),
    /plan_work_item_mismatch/,
  );
});
test("execution result and reviewer verdict are separate", () => {
  const r = normalizeExecutionResult({
    requestId: "REQ-9",
    work: { kind: "work-item", id: "WI-JOB-9" },
    attempt: 1,
    producer: { kind: "sibling", id: "codex", role: "sibling" },
    outcome: "succeeded",
    exitCode: 0,
    durationMs: 1250,
    summary: "Tests passed",
    artifactRefs: ["git:abc"],
    evidenceRefs: ["EV-1"],
    completedAt: at,
  });
  assert.equal(r.producer.kind, "sibling");
  const v = normalizeReviewVerdict({
    reviewId: "REV-1",
    requestId: "REQ-9",
    reviewer: { id: "reviewer-1", role: "reviewer" },
    verdict: "approved",
    summary: "Verified",
    evidenceRefs: ["EV-1"],
    reviewedAt: at,
  });
  assert.equal(v.grantsExecutionAuthority, false);
  assert.throws(
    () =>
      normalizeReviewVerdict({
        reviewId: "REV-2",
        requestId: "REQ-9",
        reviewer: { id: "worker", role: "worker" },
        verdict: "approved",
        summary: "No",
        reviewedAt: at,
      }),
    /reviewer_role_required/,
  );
});
test("fingerprint is deterministic and key-order independent", () => {
  assert.equal(
    contractFingerprint({ b: 2, a: 1 }),
    contractFingerprint({ a: 1, b: 2 }),
  );
  assert.notEqual(contractFingerprint({ a: 1 }), contractFingerprint({ a: 2 }));
});

test("registry bridge preview reports joins and orphans without planning writes", async () => {
  const { previewRegistryBridge } = await import(
    "../../src/toolchain/dispatch/work-contracts.js"
  );
  const preview = previewRegistryBridge({
    tasks: [{ id: 1 }, { id: 2, parent_task_id: 1 }],
    cases: [
      { case_id: "CORE-C-001", promotion: { records: [{ task_id: 1 }] } },
    ],
    jobs: [
      { jobId: "JOB-1", taskId: 2 },
      { jobId: "JOB-ORPHAN", taskId: 99 },
    ],
    workItems: [
      { workItemId: "WI-1", jobId: "JOB-1" },
      { workItemId: "WI-ORPHAN", jobId: "JOB-X" },
    ],
  });
  assert.equal(preview.mode, "dry-run");
  assert.equal(preview.writesPlanned, 0);
  assert.equal(preview.counts.links, 4);
  assert.equal(preview.counts.conflicts, 2);
  assert.deepEqual(
    preview.conflicts.map((x) => x.code),
    ["orphan_job_task", "orphan_work_item_job"],
  );
  assert.equal(preview.fingerprint.length, 64);
});

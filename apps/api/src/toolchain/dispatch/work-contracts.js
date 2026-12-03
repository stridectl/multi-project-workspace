import { createHash } from "node:crypto";
export const CONTRACTS = Object.freeze({
  workReference: "work-reference/v1",
  discoveryEvidence: "discovery-evidence/v1",
  plan: "swarm-plan-envelope/v1",
  executionRequest: "execution-request/v1",
  executionResult: "execution-result/v1",
  reviewVerdict: "review-verdict/v1",
});
export const WORK_KINDS = Object.freeze(["task", "case", "job", "work-item"]);
export const WORK_STORES = Object.freeze({
  task: "application-db.tasks",
  case: "application-db.cases",
  job: "swarm-state.job-registry",
  "work-item": "swarm-state.work-item-registry",
});
const SOURCES = new Set([
    "git_commit",
    "workspace_file",
    "test_run",
    "command_output",
    "sqlite_query",
    "audit_report",
    "external_reference",
  ]),
  TRUST = new Set([
    "verified",
    "unverified_claimed",
    "unhashed",
    "not_applicable",
  ]),
  OUTCOMES = new Set([
    "succeeded",
    "failed",
    "timed_out",
    "blocked",
    "cancelled",
    "unknown",
  ]);
const freeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
const obj = (v, c) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new TypeError(c);
  return v;
};
const str = (v, c, n = 500) => {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.length > n ||
    v.includes("\u0000")
  )
    throw new TypeError(c);
  return v.normalize("NFC").trim();
};
const opt = (v, c, n = 500) => (v == null ? null : str(v, c, n));
const int = (v, c, min = 0) => {
  if (!Number.isSafeInteger(v) || v < min) throw new TypeError(c);
  return v;
};
const time = (v, c) => {
  const s = str(v, c, 64);
  if (Number.isNaN(Date.parse(s))) throw new TypeError(c);
  return s;
};
const strings = (v, c, max = 100, len = 1000) => {
  if (!Array.isArray(v) || v.length > max) throw new TypeError(c);
  return v.map((x) => str(x, c, len));
};
export function normalizeWorkReference(input) {
  const v = obj(input, "work_reference_invalid"),
    kind = str(v.kind, "work_reference_kind_invalid", 20);
  if (!WORK_KINDS.includes(kind))
    throw new TypeError("work_reference_kind_invalid");
  const id = str(v.id, "work_reference_id_required", 200),
    sourceStore = v.sourceStore ?? WORK_STORES[kind];
  if (sourceStore !== WORK_STORES[kind])
    throw new TypeError("work_reference_store_mismatch");
  return freeze({
    schema: CONTRACTS.workReference,
    kind,
    id,
    sourceStore,
    projectId: opt(v.projectId, "work_reference_project_invalid", 100),
    revision:
      v.revision == null
        ? null
        : int(v.revision, "work_reference_revision_invalid", 1),
  });
}
export function normalizeDiscoveryEvidence(input) {
  const v = obj(input, "discovery_evidence_invalid"),
    p = obj(v.producer, "discovery_evidence_producer_required"),
    sourceType = str(v.sourceType, "discovery_evidence_source_invalid", 40),
    trust = v.trust ?? "unhashed";
  if (!SOURCES.has(sourceType))
    throw new TypeError("discovery_evidence_source_invalid");
  if (!["operator", "agent", "sibling", "system"].includes(p.kind))
    throw new TypeError("discovery_evidence_producer_kind_invalid");
  if (!TRUST.has(trust))
    throw new TypeError("discovery_evidence_trust_invalid");
  const sha = opt(v.sha256, "discovery_evidence_hash_invalid", 64);
  if (sha !== null && !/^[a-f0-9]{64}$/i.test(sha))
    throw new TypeError("discovery_evidence_hash_invalid");
  if (trust === "verified" && sha === null)
    throw new TypeError("verified_evidence_requires_sha256");
  return freeze({
    schema: CONTRACTS.discoveryEvidence,
    evidenceId: str(v.evidenceId, "discovery_evidence_id_required", 200),
    sourceType,
    sourceRef: str(v.sourceRef, "discovery_evidence_source_ref_required", 2000),
    summary: str(v.summary, "discovery_evidence_summary_required", 4000),
    sha256: sha?.toLowerCase() ?? null,
    trust,
    producer: {
      kind: p.kind,
      id: str(p.id, "discovery_evidence_producer_id_required", 200),
      role: opt(p.role, "discovery_evidence_producer_role_invalid", 40),
    },
    observedAt: time(v.observedAt, "discovery_evidence_observed_at_invalid"),
    recordedAt: time(
      v.recordedAt ?? v.observedAt,
      "discovery_evidence_recorded_at_invalid",
    ),
    authority: "evidence-only",
    grantsExecutionAuthority: false,
  });
}
export function normalizePlanEnvelope(input) {
  const v = obj(input, "plan_envelope_invalid"),
    b = obj(v.binding, "plan_binding_required"),
    p = obj(v.planner, "plan_planner_required");
  if (b.schema !== "swarm-build-plan/v1")
    throw new TypeError("plan_binding_schema_unsupported");
  if (p.role !== "planner") throw new TypeError("plan_planner_role_required");
  return freeze({
    schema: CONTRACTS.plan,
    planId: str(v.planId, "plan_id_required", 200),
    workItem: normalizeWorkReference({ kind: "work-item", id: b.workItemId }),
    revision: int(b.planRevision, "plan_revision_invalid", 1),
    baseHeadSha: str(b.baseHeadSha, "plan_base_head_required", 128),
    planner: {
      id: str(p.id, "plan_planner_id_required", 200),
      role: "planner",
    },
    createdAt: time(b.createdAt ?? v.createdAt, "plan_created_at_invalid"),
    allowlist: strings(b.allowlist ?? [], "plan_allowlist_invalid"),
    testTargets: strings(b.testTargets ?? [], "plan_test_targets_invalid"),
    acceptance: strings(b.acceptance ?? [], "plan_acceptance_invalid"),
    readOnly: true,
    grantsExecutionAuthority: false,
  });
}
export function normalizeExecutionRequest(input) {
  const v = obj(input, "execution_request_invalid"),
    p = obj(v.requester, "execution_requester_required"),
    plan = obj(v.plan, "execution_plan_required");
  if (!["operator", "parent"].includes(p.role))
    throw new TypeError("execution_requester_not_authorized");
  if (plan.schema !== CONTRACTS.plan || plan.readOnly !== true)
    throw new TypeError("execution_plan_contract_invalid");
  const work = normalizeWorkReference(v.work);
  if (work.kind !== "work-item")
    throw new TypeError("execution_requires_scheduled_work_item");
  if (plan.workItem?.id !== work.id)
    throw new TypeError("execution_plan_work_item_mismatch");
  const revision = int(v.planRevision, "execution_plan_revision_invalid", 1);
  if (revision !== plan.revision)
    throw new TypeError("execution_plan_revision_mismatch");
  return freeze({
    schema: CONTRACTS.executionRequest,
    requestId: str(v.requestId, "execution_request_id_required", 200),
    idempotencyKey: str(
      v.idempotencyKey,
      "execution_idempotency_key_required",
      200,
    ),
    work,
    plan: {
      id: str(plan.planId, "execution_plan_id_required", 200),
      revision,
      baseHeadSha: plan.baseHeadSha,
    },
    requester: {
      id: str(p.id, "execution_requester_id_required", 200),
      role: p.role,
    },
    authorizationRef: str(
      v.authorizationRef,
      "execution_authorization_ref_required",
      500,
    ),
    requestedAt: time(v.requestedAt, "execution_requested_at_invalid"),
    mode: "execute",
  });
}
export function normalizeExecutionResult(input) {
  const v = obj(input, "execution_result_invalid"),
    p = obj(v.producer, "execution_result_producer_required");
  if (
    !["agent", "sibling", "system"].includes(p.kind) ||
    !["worker", "parent", "sibling"].includes(p.role)
  )
    throw new TypeError("execution_result_producer_invalid");
  if (!OUTCOMES.has(v.outcome))
    throw new TypeError("execution_result_outcome_invalid");
  const work = normalizeWorkReference(v.work);
  if (work.kind !== "work-item")
    throw new TypeError("execution_result_requires_work_item");
  return freeze({
    schema: CONTRACTS.executionResult,
    requestId: str(v.requestId, "execution_result_request_id_required", 200),
    work,
    attempt: int(v.attempt, "execution_result_attempt_invalid", 1),
    producer: {
      kind: p.kind,
      id: str(p.id, "execution_result_producer_id_required", 200),
      role: p.role,
    },
    outcome: v.outcome,
    exitCode:
      v.exitCode == null
        ? null
        : int(v.exitCode, "execution_result_exit_code_invalid"),
    signal: opt(v.signal, "execution_result_signal_invalid", 40),
    durationMs:
      v.durationMs == null
        ? null
        : int(v.durationMs, "execution_result_duration_invalid"),
    summary: str(v.summary, "execution_result_summary_required", 4000),
    artifactRefs: strings(
      v.artifactRefs ?? [],
      "execution_result_artifacts_invalid",
      20,
      500,
    ),
    evidenceRefs: strings(
      v.evidenceRefs ?? [],
      "execution_result_evidence_invalid",
      100,
      500,
    ),
    completedAt: time(v.completedAt, "execution_result_completed_at_invalid"),
  });
}
export function normalizeReviewVerdict(input) {
  const v = obj(input, "review_verdict_invalid"),
    p = obj(v.reviewer, "reviewer_required");
  if (p.role !== "reviewer") throw new TypeError("reviewer_role_required");
  if (
    !["approved", "rejected", "changes_requested", "inconclusive"].includes(
      v.verdict,
    )
  )
    throw new TypeError("review_verdict_invalid");
  return freeze({
    schema: CONTRACTS.reviewVerdict,
    reviewId: str(v.reviewId, "review_id_required", 200),
    requestId: str(v.requestId, "review_request_id_required", 200),
    reviewer: { id: str(p.id, "reviewer_id_required", 200), role: "reviewer" },
    verdict: v.verdict,
    summary: str(v.summary, "review_summary_required", 4000),
    evidenceRefs: strings(
      v.evidenceRefs ?? [],
      "review_evidence_invalid",
      100,
      500,
    ),
    reviewedAt: time(v.reviewedAt, "review_timestamp_invalid"),
    grantsExecutionAuthority: false,
  });
}
export const projectTaskReference = (t) =>
  normalizeWorkReference({
    kind: "task",
    id: String(t?.id ?? ""),
    projectId: t?.project ?? null,
  });
export const projectCaseReference = (c) =>
  normalizeWorkReference({
    kind: "case",
    id: c?.case_id ?? "",
    projectId: c?.project_id ?? null,
    revision: c?.version ?? null,
  });
export const projectJobReference = (j) =>
  normalizeWorkReference({ kind: "job", id: j?.jobId ?? "" });
export const projectWorkItemReference = (w) =>
  normalizeWorkReference({ kind: "work-item", id: w?.workItemId ?? "" });
export function contractFingerprint(value) {
  const canonical = (x) =>
    x === null || typeof x !== "object"
      ? JSON.stringify(x)
      : Array.isArray(x)
        ? "[" + x.map(canonical).join(",") + "]"
        : "{" +
          Object.keys(x)
            .sort()
            .map((k) => JSON.stringify(k) + ":" + canonical(x[k]))
            .join(",") +
          "}";
  return createHash("sha256").update(canonical(value), "utf8").digest("hex");
}

/**
 * Read-only cross-registry reconciliation preview. It emits links/conflicts only;
 * it never proposes writes, chooses winners, promotes records or changes stores.
 */
export function previewRegistryBridge({
  tasks = [],
  cases = [],
  jobs = [],
  workItems = [],
} = {}) {
  for (const [name, rows] of Object.entries({
    tasks,
    cases,
    jobs,
    workItems,
  })) {
    if (!Array.isArray(rows))
      throw new TypeError("bridge_" + name + "_must_be_array");
  }
  const conflicts = [];
  const links = [];
  const index = (rows, field, kind) => {
    const map = new Map();
    for (const row of rows) {
      const raw = row?.[field];
      if (raw === undefined || raw === null || String(raw).trim() === "") {
        conflicts.push({ code: "missing_identity", kind, field });
        continue;
      }
      const id = String(raw);
      if (map.has(id)) conflicts.push({ code: "duplicate_identity", kind, id });
      else map.set(id, row);
    }
    return map;
  };
  const taskMap = index(tasks, "id", "task");
  const caseMap = index(cases, "case_id", "case");
  const jobMap = index(jobs, "jobId", "job");
  const workMap = index(workItems, "workItemId", "work-item");
  for (const task of tasks) {
    const parentId = task?.parent_task_id ?? task?.parentTaskId;
    if (parentId !== undefined && parentId !== null) {
      if (!taskMap.has(String(parentId)))
        conflicts.push({
          code: "orphan_task_parent",
          taskId: String(task.id),
          parentTaskId: String(parentId),
        });
      else
        links.push({
          relation: "parent-task",
          from: String(task.id),
          to: String(parentId),
        });
    }
  }
  for (const job of jobs) {
    const taskId = job?.taskId;
    if (taskId === undefined || taskId === null || !taskMap.has(String(taskId)))
      conflicts.push({
        code: "orphan_job_task",
        jobId: String(job?.jobId ?? ""),
        taskId: taskId == null ? null : String(taskId),
      });
    else
      links.push({
        relation: "job-task",
        from: String(job.jobId),
        to: String(taskId),
      });
  }
  for (const item of workItems) {
    const jobId = item?.jobId;
    if (jobId === undefined || jobId === null || !jobMap.has(String(jobId)))
      conflicts.push({
        code: "orphan_work_item_job",
        workItemId: String(item?.workItemId ?? ""),
        jobId: jobId == null ? null : String(jobId),
      });
    else
      links.push({
        relation: "work-item-job",
        from: String(item.workItemId),
        to: String(jobId),
      });
  }
  for (const kase of cases) {
    const promotions = kase?.promotion?.records ?? kase?.promotionRecords ?? [];
    if (!Array.isArray(promotions)) {
      conflicts.push({
        code: "case_promotions_invalid",
        caseId: String(kase?.case_id ?? ""),
      });
      continue;
    }
    for (const promotion of promotions) {
      const taskId = promotion?.task_id ?? promotion?.taskId;
      if (
        taskId === undefined ||
        taskId === null ||
        !taskMap.has(String(taskId))
      ) {
        conflicts.push({
          code: "orphan_case_promotion_task",
          caseId: String(kase?.case_id ?? ""),
          taskId: taskId == null ? null : String(taskId),
        });
      } else {
        links.push({
          relation: "case-promotion-task",
          from: String(kase.case_id),
          to: String(taskId),
        });
      }
    }
  }
  links.sort(
    (a, b) =>
      a.relation.localeCompare(b.relation) ||
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to),
  );
  conflicts.sort(
    (a, b) =>
      a.code.localeCompare(b.code) ||
      String(
        a.kind ?? a.caseId ?? a.jobId ?? a.workItemId ?? a.taskId ?? "",
      ).localeCompare(
        String(b.kind ?? b.caseId ?? b.jobId ?? b.workItemId ?? b.taskId ?? ""),
      ),
  );
  const result = {
    schema: "registry-bridge-preview/v1",
    mode: "dry-run",
    writesPlanned: 0,
    counts: {
      tasks: taskMap.size,
      cases: caseMap.size,
      jobs: jobMap.size,
      workItems: workMap.size,
      links: links.length,
      conflicts: conflicts.length,
    },
    links,
    conflicts,
  };
  return freeze({ ...result, fingerprint: contractFingerprint(result) });
}

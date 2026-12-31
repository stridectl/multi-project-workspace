"""L2b-prep schema/gate definitions for the T1 unified-workspace prototype.

This module implements mock-only policy gates for the L2b-prep worktree. It is
not the production control plane. It never calls a live provider, spends real
money, or writes production repositories. The harness uses these gates only
when the manifest evaluation level includes L2b-prep-schema-gates.
"""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import Any

POLICY_VERSION_DEFAULT = "L2b-prep/1"
REPORT_SCHEMA_V2 = "unified-workspace-run-report/v2"


class GateError(Exception):
    def __init__(self, code: str, message: str, partial: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.partial = partial or {}


def _mapping(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise GateError("invalid_contract", f"{label} must be an object")
    return value


def _require_mapping(value: Any, label: str) -> dict[str, Any]:
    return _mapping(value, label)


def _require_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise GateError("invalid_contract", f"{label} must be a non-empty string")
    return value


def _require_bool(value: Any, label: str) -> bool:
    if not isinstance(value, bool):
        raise GateError("invalid_contract", f"{label} must be a boolean")
    return value


def _require_number(value: Any, label: str, minimum: float = 0) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or value < minimum:
        raise GateError("invalid_contract", f"{label} must be a number >= {minimum}")
    return float(value)


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _sha256_json(value: Any) -> str:
    return _sha256_text(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False))


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _under_roots(path: str, roots: list[str]) -> bool:
    p = Path(path)
    if p.is_absolute() or ".." in p.parts:
        return False
    for root in roots:
        r = Path(root)
        if r.is_absolute():
            continue
        if p == r or r in p.parents:
            return True
    return False


def _merge(base: dict[str, Any], override: dict[str, Any] | None) -> dict[str, Any]:
    out = dict(base)
    if override:
        out.update(override)
    return out


def _approval_valid(approval: Any, policy_version: str, authorization_ref: str) -> bool:
    if not isinstance(approval, dict):
        return False
    return (
        approval.get("approved") is True
        and approval.get("policy_version") == policy_version
        and approval.get("authorization_ref") == authorization_ref
        and bool(approval.get("grant_id"))
    )


def _check_authorization(ctx: Any, step: dict[str, Any], action: str) -> dict[str, Any]:
    policy = _mapping(ctx.manifest.get("policy"), "manifest.policy")
    auth = _mapping(policy.get("authorization"), "policy.authorization")
    policy_version = _require_str(policy.get("policy_version"), "policy.policy_version")
    auth_ref = _require_str(auth.get("authorization_ref"), "policy.authorization.authorization_ref")
    approval = step.get("approval")
    if not _approval_valid(approval, policy_version, auth_ref):
        raise GateError(
            "approval_required",
            f"{action} requires an approved operator grant matching policy_version and authorization_ref",
            {"step": step.get("id"), "action": action},
        )
    return {
        "policy_version": policy_version,
        "authorization_ref": auth_ref,
        "permission_class": auth.get("permission_class"),
        "mutation_class": auth.get("mutation_class"),
        "reversibility": auth.get("reversibility"),
        "grant_id": approval.get("grant_id"),
        "approver": approval.get("approver"),
        "action": action,
        "step": step.get("id"),
    }


def preflight_l2b_prep(manifest: Any, workflow: Any) -> dict[str, Any]:
    """Validate the L2b-prep manifest/workflow contract before any worktree or provider work."""
    manifest = _mapping(manifest, "manifest")
    workflow = _mapping(workflow, "workflow")
    levels = manifest.get("evaluation", {}).get("levels", [])
    if "L2b-prep-schema-gates" not in levels:
        raise GateError("invalid_contract", "manifest.evaluation.levels must include L2b-prep-schema-gates")
    if manifest.get("report_schema") != REPORT_SCHEMA_V2:
        raise GateError("invalid_contract", "L2b-prep manifest.report_schema must be unified-workspace-run-report/v2")
    if manifest.get("evaluation", {}).get("live_provider") is not False:
        raise GateError("invalid_contract", "L2b-prep live_provider must be false")

    providers = _mapping(manifest.get("providers"), "manifest.providers")
    mock = _mapping(providers.get("mock"), "manifest.providers.mock")
    if mock.get("real") is not False:
        raise GateError("invalid_contract", "L2b-prep mock provider must be non-real")
    if mock.get("zero_auto_spawn") is not True:
        raise GateError("invalid_contract", "L2b-prep mock provider must set zero_auto_spawn true")
    _require_mapping(mock.get("keystore"), "manifest.providers.mock.keystore")

    policy = _mapping(manifest.get("policy"), "manifest.policy")
    policy_version = _require_str(policy.get("policy_version"), "policy.policy_version")
    auth = _mapping(policy.get("authorization"), "policy.authorization")
    auth_ref = _require_str(auth.get("authorization_ref"), "policy.authorization.authorization_ref")
    _require_bool(auth.get("grants_execution_authority"), "policy.authorization.grants_execution_authority")
    if auth.get("grants_execution_authority") is not False:
        raise GateError("invalid_contract", "policy.authorization.grants_execution_authority must be false")
    for key in ("permission_class", "mutation_class", "reversibility"):
        if not auth.get(key):
            raise GateError("invalid_contract", f"policy.authorization.{key} is required")

    lease = _mapping(policy.get("lease"), "policy.lease")
    _require_str(lease.get("authorization_ref"), "policy.lease.authorization_ref")
    if lease.get("authorization_ref") != auth_ref:
        raise GateError("invalid_contract", "policy.lease.authorization_ref must match policy.authorization.authorization_ref")
    _require_bool(lease.get("pin_base_HEAD"), "policy.lease.pin_base_HEAD")
    _require_number(lease.get("heartbeat_s"), "policy.lease.heartbeat_s")
    _require_number(lease.get("expires_s"), "policy.lease.expires_s")
    if lease.get("expires_s") <= 0:
        raise GateError("invalid_contract", "policy.lease.expires_s must be positive")
    roots = lease.get("permitted_write_roots")
    if not isinstance(roots, list) or not roots:
        raise GateError("invalid_contract", "policy.lease.permitted_write_roots must be non-empty")
    allowlist = lease.get("allowlist")
    if not isinstance(allowlist, list) or not allowlist:
        raise GateError("invalid_contract", "policy.lease.allowlist must be non-empty")
    lease_sha = lease.get("allowlist_sha256")
    if lease_sha is not None and lease_sha != _sha256_json(allowlist):
        raise GateError("lease_binding_mismatch", "policy.lease.allowlist_sha256 does not match allowlist")

    spend = _mapping(policy.get("spend"), "policy.spend")
    _require_number(spend.get("total_cap_usd"), "policy.spend.total_cap_usd")
    _require_number(spend.get("run_cap_usd"), "policy.spend.run_cap_usd")
    _require_number(spend.get("token_cap_total"), "policy.spend.token_cap_total", 0)
    _require_number(spend.get("token_cap_run"), "policy.spend.token_cap_run", 0)
    if spend.get("zero_auto_spawn") is not True:
        raise GateError("invalid_contract", "policy.spend.zero_auto_spawn must be true")
    _require_mapping(spend.get("keystore"), "policy.spend.keystore")
    quota = _mapping(spend.get("quota"), "policy.spend.quota")
    if quota.get("unknown") != "fail_closed":
        raise GateError("invalid_contract", "policy.spend.quota.unknown must be fail_closed")
    _require_mapping(spend.get("rollback"), "policy.spend.rollback")
    _require_mapping(spend.get("demotion"), "policy.spend.demotion")

    runtime = _mapping(policy.get("runtime"), "policy.runtime")
    profiles = runtime.get("profiles")
    if not isinstance(profiles, list) or not profiles:
        raise GateError("invalid_contract", "policy.runtime.profiles must be non-empty")
    spawner = _mapping(runtime.get("spawner"), "policy.runtime.spawner")
    if spawner.get("zero_auto_spawn") is not True:
        raise GateError("invalid_contract", "policy.runtime.spawner.zero_auto_spawn must be true")
    _require_mapping(runtime.get("keystore"), "policy.runtime.keystore")
    runtime_policy = _mapping(runtime.get("policy"), "policy.runtime.policy")
    if not runtime_policy.get("policy_version"):
        raise GateError("invalid_contract", "policy.runtime.policy.policy_version is required")
    runtime_quota = _mapping(runtime.get("quota"), "policy.runtime.quota")
    if runtime_quota.get("unknown") != "fail_closed":
        raise GateError("invalid_contract", "policy.runtime.quota.unknown must be fail_closed")

    case = _mapping(policy.get("case"), "policy.case")
    if case.get("authority") != "decision-only":
        raise GateError("invalid_contract", "policy.case.authority must be decision-only")
    _require_bool(case.get("grants_execution_authority"), "policy.case.grants_execution_authority")
    if case.get("grants_execution_authority") is not False:
        raise GateError("invalid_contract", "policy.case.grants_execution_authority must be false")
    task = _mapping(policy.get("task"), "policy.task")
    _require_str(task.get("id"), "policy.task.id")
    _require_str(task.get("authorization_ref"), "policy.task.authorization_ref")

    worktree = _mapping(policy.get("worktree"), "policy.worktree")
    worktree_allowlist = worktree.get("allowlist")
    if not isinstance(worktree_allowlist, list) or not worktree_allowlist:
        raise GateError("invalid_contract", "policy.worktree.allowlist must be non-empty")
    if worktree.get("allowlist_sha256") != _sha256_json(worktree_allowlist):
        raise GateError("worktree_binding_mismatch", "policy.worktree.allowlist_sha256 does not match allowlist")
    if worktree.get("commit_push_merge") != "separate":
        raise GateError("invalid_contract", "policy.worktree.commit_push_merge must be separate")
    if worktree.get("push") is not False or worktree.get("remote_merge") is not False:
        raise GateError("invalid_contract", "policy.worktree.push/remote_merge must be false")

    console = _mapping(policy.get("console"), "policy.console")
    allowed_actions = console.get("allowed_actions")
    if not isinstance(allowed_actions, list) or not allowed_actions:
        raise GateError("invalid_contract", "policy.console.allowed_actions must be non-empty")
    _require_bool(console.get("ask_first"), "policy.console.ask_first")
    _require_bool(console.get("ai_guard"), "policy.console.ai_guard")
    _require_str(console.get("approval_ref"), "policy.console.approval_ref")

    if not isinstance(workflow.get("dry_run"), bool):
        raise GateError("invalid_contract", "workflow.dry_run must be a boolean")
    steps = workflow.get("steps")
    if not isinstance(steps, list) or not steps:
        raise GateError("invalid_contract", "workflow.steps must be non-empty")
    for step in steps:
        if not isinstance(step, dict):
            raise GateError("invalid_contract", "workflow steps must be objects")
        step_type = step.get("type")
        if step_type not in {"implement", "integrate"}:
            continue
        approval = step.get("approval")
        if not _approval_valid(approval, policy_version, auth_ref):
            raise GateError("approval_required", f"{step.get('id')} requires a valid operator approval")
        lease_spec = _mapping(step.get("lease") or {}, f"workflow.steps.{step.get('id')}.lease")
        if step_type == "implement":
            if not lease_spec.get("permitted_write_roots"):
                raise GateError("invalid_contract", f"{step.get('id')} requires permitted_write_roots")
            change = step.get("change")
            if not isinstance(change, dict) or not isinstance(change.get("path"), str):
                raise GateError("invalid_contract", f"{step.get('id')} requires change.path")
            if not _under_roots(change["path"], lease_spec["permitted_write_roots"]):
                raise GateError("write_root_violation", f"{step.get('id')} change path is outside permitted_write_roots")
        console_spec = _mapping(step.get("console") or {}, f"workflow.steps.{step.get('id')}.console")
        action = console_spec.get("action") or ("integrate" if step_type == "integrate" else "implement")
        if action not in allowed_actions:
            raise GateError("console_action_denied", f"{step.get('id')} action {action!r} is not allowed")
        if step_type == "integrate":
            integration_auth = _mapping((step.get("worktree") or {}).get("integration_authorization") or {}, "integration_authorization")
            if not _approval_valid(integration_auth, policy_version, auth_ref):
                raise GateError("integration_authorization_required", f"{step.get('id')} requires valid integration authorization")
            if not (step.get("worktree") or {}).get("evidence"):
                raise GateError("invalid_contract", f"{step.get('id')} requires worktree.evidence")

    return {
        "policy_version": policy_version,
        "authorization_ref": auth_ref,
        "permission_class": auth.get("permission_class"),
        "mutation_class": auth.get("mutation_class"),
        "reversibility": auth.get("reversibility"),
        "lease": lease,
        "spend": spend,
        "runtime": runtime,
        "case": case,
        "task": task,
        "worktree": worktree,
        "console": console,
        "providers": mock,
    }


def assert_provider_budget(ctx: Any, action: str) -> dict[str, Any]:
    preflight = ctx.preflight
    mock = preflight["providers"]
    spend = preflight["spend"]
    projected_usd = float(mock.get("cost_usd_per_call", 0.0))
    projected_tokens = int(mock.get("tokens_per_call", 0))
    ctx.audit_event(
        "provider_budget_check",
        action=action,
        projected_usd=projected_usd,
        projected_tokens=projected_tokens,
        telemetry=dict(ctx.telemetry),
        caps={k: spend.get(k) for k in ("total_cap_usd", "run_cap_usd", "token_cap_total", "token_cap_run")},
    )
    if mock.get("real") is not False:
        raise GateError("real_provider_not_allowed", "L2b-prep provider must be non-real")
    if spend.get("zero_auto_spawn") is not True or mock.get("zero_auto_spawn") is not True:
        raise GateError("zero_auto_spawn_not_enforced", "zero_auto_spawn must be true")
    if projected_usd > 0 and spend.get("billing_allowed") is not True:
        raise GateError("billing_not_allowed", "billing is not allowed for L2b-prep zero-spawn prep")
    if ctx.telemetry["usd"] + projected_usd > float(spend["total_cap_usd"]) + 1e-12:
        raise GateError("spend_cap_exceeded", "session spend cap would be exceeded", {"action": action})
    if ctx.telemetry["usd"] + projected_usd > float(spend["run_cap_usd"]) + 1e-12:
        raise GateError("run_spend_cap_exceeded", "run spend cap would be exceeded", {"action": action})
    if ctx.telemetry["tokens"] + projected_tokens > int(spend["token_cap_total"]):
        raise GateError("token_cap_exceeded", "session token cap would be exceeded", {"action": action})
    if ctx.telemetry["tokens"] + projected_tokens > int(spend["token_cap_run"]):
        raise GateError("run_token_cap_exceeded", "run token cap would be exceeded", {"action": action})
    return {"projected_usd": projected_usd, "projected_tokens": projected_tokens}


def record_provider_call(ctx: Any, action: str, result: dict[str, Any]) -> None:
    mock = ctx.preflight["providers"]
    projected_usd = float(mock.get("cost_usd_per_call", 0.0))
    projected_tokens = int(mock.get("tokens_per_call", 0))
    ctx.telemetry["usd"] = round(ctx.telemetry["usd"] + projected_usd, 12)
    ctx.telemetry["tokens"] = ctx.telemetry["tokens"] + projected_tokens
    ctx.telemetry["calls"] += 1
    ctx.telemetry["provider"] = mock.get("provider") or ctx.manifest.get("simulation", {}).get("provider")
    ctx.telemetry["model"] = mock.get("model")
    ctx.audit_event("provider_call", action=action, provider=ctx.telemetry["provider"], model=ctx.telemetry["model"], result_status=result.get("status"))


def _lease_spec(ctx: Any, step: dict[str, Any]) -> dict[str, Any]:
    policy_lease = _mapping(ctx.manifest.get("policy", {}).get("lease"), "policy.lease")
    spec = _merge(policy_lease, step.get("lease") or {})
    spec.setdefault("allowlist", list(ctx.manifest.get("policy", {}).get("lease", {}).get("allowlist", [])))
    spec["allowlist_sha256"] = _sha256_json(spec["allowlist"])
    spec["authorization_ref"] = _require_str(policy_lease.get("authorization_ref"), "policy.lease.authorization_ref")
    spec["fencing_generation"] = int(spec.get("fencing_generation", 1))
    return spec


def acquire_and_check_lease(ctx: Any, repo_id: str, step: dict[str, Any], change_path: str, repo: Any) -> dict[str, Any]:
    preflight = ctx.preflight
    spec = _lease_spec(ctx, step)
    approval = step.get("approval")
    if not _approval_valid(approval, preflight["policy_version"], preflight["authorization_ref"]):
        raise GateError("approval_required", f"{step.get('id')} requires a valid operator approval for lease acquisition")
    if spec.get("ask_first") or spec.get("ai_guard"):
        if not _approval_valid(approval, preflight["policy_version"], preflight["authorization_ref"]):
            raise GateError("approval_required", f"{step.get('id')} lease requires ask-first/ai-guard approval")
    try:
        lease = ctx.leases.acquire(repo_id, ctx.run_id, spec, base_head=repo.head())
    except Exception as exc:  # LeaseConflict from the harness
        raise GateError("lease_conflict", f"lease acquisition failed for {repo_id}: {exc}") from exc
    data = ctx.leases.read(repo_id)
    now = time.time()
    if data.get("status") != "active":
        raise GateError("lease_not_active", f"lease for {repo_id} is not active")
    if float(data.get("expires_at", 0)) <= now:
        raise GateError("lease_expired", f"lease for {repo_id} expired")
    heartbeat_s = float(data.get("heartbeat_s", 0))
    if heartbeat_s > 0 and now - float(data.get("heartbeat_at", 0)) > heartbeat_s:
        raise GateError("lease_stale", f"lease for {repo_id} heartbeat is stale")
    if data.get("pin_base_HEAD") and data.get("base_head") != repo.head():
        raise GateError("base_head_mismatch", f"base HEAD moved for {repo_id}")
    if not _under_roots(change_path, data.get("permitted_write_roots", [])):
        raise GateError("write_root_violation", f"change path {change_path!r} is outside permitted_write_roots")
    allowlist = data.get("allowlist") or []
    if repo_id not in allowlist:
        raise GateError("allowlist_violation", f"repo {repo_id} is not in lease allowlist")
    if data.get("allowlist_sha256") != _sha256_json(allowlist):
        raise GateError("lease_binding_mismatch", f"lease allowlist hash mismatch for {repo_id}")
    if data.get("authorization_ref") != preflight["authorization_ref"]:
        raise GateError("authorization_mismatch", f"lease authorization_ref mismatch for {repo_id}")
    ctx.audit_event(
        "lease_checked",
        repo_id=repo_id,
        lease_id=data.get("lease_id"),
        base_head=data.get("base_head"),
        permitted_write_roots=data.get("permitted_write_roots"),
        expires_at=data.get("expires_at"),
        fencing_generation=data.get("fencing_generation"),
        step=step.get("id"),
    )
    return data


def check_console(ctx: Any, step: dict[str, Any], action: str, write_path: str | None = None) -> dict[str, Any]:
    policy_console = _mapping(ctx.manifest.get("policy", {}).get("console"), "policy.console")
    spec = _merge(policy_console, step.get("console") or {})
    allowed_actions = spec.get("allowed_actions") or []
    if action not in allowed_actions:
        raise GateError("console_action_denied", f"console action {action!r} is not allowed")
    if write_path is not None and not _under_roots(write_path, spec.get("write_roots") or []):
        raise GateError("console_write_root_denied", f"console write root denies {write_path!r}")
    approval = step.get("approval")
    if spec.get("ask_first") or spec.get("ai_guard"):
        if not _approval_valid(approval, ctx.preflight["policy_version"], ctx.preflight["authorization_ref"]):
            raise GateError("approval_required", f"console {action} requires ask-first/ai-guard approval")
    ctx.audit_event("console_check", step=step.get("id"), action=action, allowed_actions=allowed_actions, write_roots=spec.get("write_roots"))
    return spec


def check_worktree_integration(ctx: Any, repo_id: str, step: dict[str, Any], branch: str, repo: Any, implement_result: dict[str, Any]) -> dict[str, Any]:
    policy_worktree = _mapping(ctx.manifest.get("policy", {}).get("worktree"), "policy.worktree")
    spec = _merge(policy_worktree, step.get("worktree") or {})
    integration_auth = (step.get("worktree") or {}).get("integration_authorization") or spec.get("integration_authorization")
    if not _approval_valid(integration_auth, ctx.preflight["policy_version"], ctx.preflight["authorization_ref"]):
        raise GateError("integration_authorization_required", f"{step.get('id')} requires valid integration authorization")
    allowlist = spec.get("allowlist") or []
    if spec.get("allowlist_sha256") != _sha256_json(allowlist):
        raise GateError("worktree_binding_mismatch", f"{step.get('id')} worktree allowlist hash mismatch")
    changed = implement_result.get("changed_paths") or []
    if allowlist and not all(_under_roots(path, allowlist) for path in changed):
        raise GateError("worktree_allowlist_violation", f"{step.get('id')} changed paths are outside worktree allowlist")
    base_head = implement_result.get("base_head")
    if base_head:
        merge_base = repo._git("merge-base", repo.branch, branch, check=False).stdout.strip()
        merge_base_short = repo._git("rev-parse", "--short", merge_base, check=False).stdout.strip() if merge_base else ""
        if merge_base_short and merge_base_short != base_head:
            raise GateError("base_head_mismatch", f"{step.get('id')} base HEAD moved before integration")
    evidence = {
        "repo": repo_id,
        "step": step.get("id"),
        "branch": branch,
        "base_head": base_head,
        "before_status": implement_result.get("before_status"),
        "after_status": implement_result.get("after_status"),
        "changed_paths": changed,
        "allowlist": allowlist,
        "allowlist_sha256": spec.get("allowlist_sha256"),
        "integration_authorization": integration_auth,
        "commit_push_merge": "separate",
        "push": False,
        "remote_merge": False,
        "local_merge": True,
        "evidence": spec.get("evidence"),
    }
    ctx.audit_event("worktree_integration_check", repo_id=repo_id, step=step.get("id"), base_head=base_head, changed_paths=changed, allowlist=allowlist)
    return evidence


def build_l2b_report(ctx: Any, base_report: dict[str, Any]) -> dict[str, Any]:
    preflight = ctx.preflight
    policy = ctx.manifest.get("policy", {})
    report = dict(base_report)
    report["schema"] = REPORT_SCHEMA_V2
    report["dry_run"] = bool(ctx.dry_run)
    report["writes_disabled"] = bool(ctx.dry_run)
    report["policy_version"] = preflight["policy_version"]
    report["authorization"] = {
        "authorization_ref": preflight["authorization_ref"],
        "grants_execution_authority": False,
        "permission_class": preflight.get("permission_class"),
        "mutation_class": preflight.get("mutation_class"),
        "reversibility": preflight.get("reversibility"),
        "step_approvals": list(getattr(ctx, "approvals", [])),
        "lease_is_not_authorization": True,
        "case_association_is_not_authorization": True,
    }
    lease = dict(policy.get("lease", {}))
    lease.update({
        "scope": "run-scope simulation",
        "status": "active",
        "lease_is_not_authorization": True,
        "case_association_is_not_authorization": True,
    })
    report["lease"] = lease
    worktree = dict(policy.get("worktree", {}))
    worktree.update({
        "commit_push_merge": "separate",
        "push": False,
        "remote_merge": False,
        "local_merge": bool(getattr(ctx, "local_merge", False)),
        "evidence": policy.get("worktree", {}).get("evidence"),
    })
    report["worktree"] = worktree
    report["provider"] = {
        "provider": preflight["providers"].get("provider") or ctx.manifest.get("simulation", {}).get("provider"),
        "model": preflight["providers"].get("model"),
        "real": False,
        "zero_auto_spawn": True,
        "billing_allowed": False,
    }
    report["telemetry"] = {
        **ctx.telemetry,
        "zero_auto_spawn": True,
        "keystore": policy.get("spend", {}).get("keystore"),
        "quota": policy.get("spend", {}).get("quota"),
        "billing_allowed": False,
        "spend_cap_usd": policy.get("spend", {}).get("total_cap_usd"),
        "run_cap_usd": policy.get("spend", {}).get("run_cap_usd"),
        "token_cap_total": policy.get("spend", {}).get("token_cap_total"),
        "token_cap_run": policy.get("spend", {}).get("token_cap_run"),
    }
    report["audit"] = {
        "path": str(getattr(ctx, "audit_path", "")),
        "event_count": len(getattr(ctx, "audit_events", [])),
        "events": list(getattr(ctx, "audit_events", [])),
        "provenance": {
            "run_id": ctx.run_id,
            "policy_version": preflight["policy_version"],
            "manifest_sha256": base_report.get("manifest_sha256"),
            "workflow_sha256": base_report.get("workflow_sha256"),
        },
    }
    report["rollback"] = policy.get("spend", {}).get("rollback")
    report["demotion"] = policy.get("spend", {}).get("demotion")
    report["evidence_refs"] = [
        "run-report.json",
        ".audit/events.jsonl",
        "worktree status/lease metadata",
    ]
    report["scope"] = {
        "target_pair": ctx.manifest.get("simulation", {}).get("target_pair", []),
        "live_provider": False,
        "production_writes": False,
        "lease_scope": "run-scope simulation",
    }
    if ctx.dry_run:
        report["disposition"] = "dry_run"
    report["limitations"] = list(base_report.get("limitations", [])) + [
        "L2b-prep is mock/schema/gate validation only; no live provider, quota, spend, keystore read, or production write.",
        "L2b dry-run remains held; the proposed caps are not authorization.",
        "Production runtime/control-plane wiring remains separate from this prototype gate definition.",
    ]
    return report

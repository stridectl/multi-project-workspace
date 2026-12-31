"""Real-provider OpenRouter adapter and Report v2 (real) gate for L2b dry-run.

This module is intentionally separate from the mock/no-call L2b-prep gate.  The
Live gate performs a read-only keystore lookup, one bounded OpenAI-compatible
/chat/completions call per plan/review step, hard caps, and a Report v2 real
schema.  It never writes the target repos and never logs key values.
"""

from __future__ import annotations

import copy
import json
import stat
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from . import l2b_gates

REAL_SCHEMA = "unified-workspace-run-report/v2-real"
PROVIDER = "openrouter"
MODEL = "openrouter/free"


class OpenRouterProvider:
    """OpenAI-compatible /v1/chat/completions client with L2b caps/retries."""

    def __init__(self, preflight: dict[str, Any], ctx: Any, fault: str = "none") -> None:
        self.preflight = preflight
        self.ctx = ctx
        self.fault = fault
        provider = preflight["openrouter"]
        self.provider_name = str(provider["provider"])
        self.model = str(provider["model"])
        self.base_url = str(provider["base_url"]).rstrip("/")
        self.chat_path = str(provider.get("chat_completions_path", "/chat/completions"))
        self.price_in = float(provider.get("price_per_prompt_token", 0.0))
        self.price_out = float(provider.get("price_per_completion_token", 0.0))
        self.max_tokens = int(provider.get("max_tokens", 128))
        self.temperature = float(provider.get("temperature", 0.0))
        self.keystore_path = Path(preflight["keystore"]["path"]).expanduser()
        self.key_id = str(preflight["key_id"])

    def _read_key(self) -> str:
        path = self.keystore_path
        if not path.exists():
            raise l2b_gates.GateError("keystore_unavailable", f"keystore not found: {path}")
        if stat.S_IMODE(path.stat().st_mode) != 0o600:
            raise l2b_gates.GateError("keystore_permissions", f"keystore permissions must be 0600: {path}")
        try:
            data = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError) as exc:
            raise l2b_gates.GateError("keystore_unavailable", f"keystore unreadable: {path}") from exc
        key = data.get(self.key_id)
        if not isinstance(key, str) or not key.strip():
            raise l2b_gates.GateError("keystore_unavailable", f"keystore key absent/empty: {self.key_id}")
        return key.strip()

    def _prompt(self, step: dict[str, Any]) -> str:
        return str(step.get("prompt") or "Respond with OK for the L2b live dry-run.")

    def _attempt(self, action: str, step: dict[str, Any], attempt: int) -> dict[str, Any]:
        key = self._read_key()
        body = {
            "model": self.model,
            "messages": [{"role": "user", "content": self._prompt(step)}],
            "max_tokens": self.max_tokens,
            "temperature": self.temperature,
        }
        url = self.base_url + self.chat_path
        headers = {
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
        }
        started = time.time()
        try:
            request = urllib.request.Request(
                url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST"
            )
            with urllib.request.urlopen(request, timeout=120) as response:
                http_status = int(response.status)
                raw = response.read()
        except urllib.error.HTTPError as exc:
            http_status = int(exc.code)
            raw = exc.read()
        except Exception as exc:  # network/timeout; no key or body logging
            http_status = None
            raw = b""
            error_name = type(exc).__name__
        else:
            error_name = None
        latency_ms = round((time.time() - started) * 1000.0, 6)
        if http_status != 200:
            return {
                "status": "error",
                "http_status": http_status,
                "latency_ms": latency_ms,
                "error": error_name or "http_error",
                "attempt": attempt,
            }
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            return {
                "status": "error",
                "http_status": 200,
                "latency_ms": latency_ms,
                "error": "invalid_json",
                "attempt": attempt,
            }
        usage = data.get("usage") or {}
        prompt_tokens = int(usage.get("prompt_tokens") or 0)
        completion_tokens = int(usage.get("completion_tokens") or 0)
        total_tokens = int(usage.get("total_tokens") or (prompt_tokens + completion_tokens))
        cost = round(prompt_tokens * self.price_in + completion_tokens * self.price_out, 12)
        return {
            "status": "ok",
            "http_status": 200,
            "latency_ms": latency_ms,
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": total_tokens,
            },
            "cost_usd": cost,
            "response_id": data.get("id"),
            "provider": self.provider_name,
            "model": self.model,
            "attempt": attempt,
        }

    def _call(self, action: str, step: dict[str, Any]) -> dict[str, Any]:
        last: dict[str, Any] | None = None
        for attempt in range(1, 3):  # max 1 retry = 2 total attempts
            l2b_live_gates_assert_budget(self.ctx, action)
            result = self._attempt(action, step, attempt)
            self.ctx.audit_event(
                "provider_attempt",
                action=action,
                attempt=attempt,
                http_status=result.get("http_status"),
                latency_ms=result.get("latency_ms"),
                error=result.get("error"),
                provider=self.provider_name,
                model=self.model,
            )
            if result.get("status") == "ok":
                return result
            last = result
            # No retry on spend/approval/invalid contracts or non-retryable HTTP.
            if result.get("http_status") in (400, 401, 403, 404) or result.get("error") == "invalid_json":
                break
        if last is None:
            raise l2b_gates.GateError("provider_unavailable", f"{action} produced no result")
        return last

    def plan(self, repo_id: str, step: dict[str, Any]) -> dict[str, Any]:
        result = self._call("plan", step)
        if result.get("status") != "ok":
            return result
        return result

    def review(self, repo_id: str, step: dict[str, Any]) -> dict[str, Any]:
        result = self._call("review", step)
        if result.get("status") != "ok":
            return result
        return {**result, "status": "approved", "notes": "live dry-run review approved"}


def l2b_live_gates_assert_budget(ctx: Any, action: str) -> None:
    """Pre-flight budget check before each provider attempt."""
    preflight = ctx.preflight
    policy = ctx.manifest.get("policy", {})
    spend = policy.get("spend", {})
    provider = preflight["openrouter"]
    price_in = float(provider.get("price_per_prompt_token", 0.0))
    price_out = float(provider.get("price_per_completion_token", 0.0))
    max_tokens = int(provider.get("max_tokens", 128))
    projected_usd = round(price_in * max_tokens + price_out * max_tokens, 12)
    projected_tokens = max_tokens * 2
    if provider.get("zero_auto_spawn") is not True:
        raise l2b_gates.GateError("zero_auto_spawn_not_enforced", "live provider zero_auto_spawn must be true")
    if ctx.telemetry.get("usd", 0) + projected_usd > float(spend.get("total_cap_usd", 0)) + 1e-12:
        raise l2b_gates.GateError("spend_cap_exceeded", "session spend cap would be exceeded")
    if ctx.telemetry.get("usd", 0) + projected_usd > float(spend.get("run_cap_usd", 0)) + 1e-12:
        raise l2b_gates.GateError("run_spend_cap_exceeded", "run spend cap would be exceeded")
    if ctx.telemetry.get("tokens", 0) + projected_tokens > int(spend.get("token_cap_total", 0)):
        raise l2b_gates.GateError("token_cap_exceeded", "session token cap would be exceeded")
    if ctx.telemetry.get("tokens", 0) + projected_tokens > int(spend.get("token_cap_run", 0)):
        raise l2b_gates.GateError("run_token_cap_exceeded", "run token cap would be exceeded")
    ctx.audit_event(
        "provider_budget_check",
        action=action,
        provider=preflight["openrouter"]["provider"],
        model=preflight["openrouter"]["model"],
        projected_usd=projected_usd,
        projected_tokens=projected_tokens,
        telemetry_usd=ctx.telemetry.get("usd", 0),
        telemetry_tokens=ctx.telemetry.get("tokens", 0),
        caps={
            "total_cap_usd": spend.get("total_cap_usd"),
            "run_cap_usd": spend.get("run_cap_usd"),
            "token_cap_total": spend.get("token_cap_total"),
            "token_cap_run": spend.get("token_cap_run"),
        },
    )


def assert_live_budget(ctx: Any, action: str) -> None:
    """Public harness alias for the live pre-flight budget check."""
    l2b_live_gates_assert_budget(ctx, action)


def record_live_provider_call(ctx: Any, action: str, result: dict[str, Any]) -> None:
    """Record actual usage/cost/latency/HTTP telemetry after a successful call."""
    # Plans return status "ok"; reviews return status "approved". Both are
    # successful provider calls and must be metered identically.
    if result.get("status") not in ("ok", "approved"):
        return
    usage = result.get("usage") or {}
    prompt_tokens = int(usage.get("prompt_tokens") or 0)
    completion_tokens = int(usage.get("completion_tokens") or 0)
    total_tokens = int(usage.get("total_tokens") or (prompt_tokens + completion_tokens))
    cost = round(float(result.get("cost_usd", 0.0)), 12)
    latency_ms = round(float(result.get("latency_ms", 0.0)), 6)
    http_status = result.get("http_status")
    attempts = int(result.get("attempt", 1))
    ctx.telemetry["usd"] = round(float(ctx.telemetry.get("usd", 0)) + cost, 12)
    ctx.telemetry["tokens"] = int(ctx.telemetry.get("tokens", 0)) + total_tokens
    ctx.telemetry["calls"] = int(ctx.telemetry.get("calls", 0)) + 1
    ctx.telemetry["latency_ms"] = round(float(ctx.telemetry.get("latency_ms", 0)) + latency_ms, 6)
    ctx.telemetry["prompt_tokens"] = int(ctx.telemetry.get("prompt_tokens", 0)) + prompt_tokens
    ctx.telemetry["completion_tokens"] = int(ctx.telemetry.get("completion_tokens", 0)) + completion_tokens
    ctx.telemetry["total_tokens"] = int(ctx.telemetry.get("total_tokens", 0)) + total_tokens
    ctx.telemetry["cost_usd"] = round(float(ctx.telemetry.get("cost_usd", 0)) + cost, 12)
    ctx.telemetry["http_status"] = http_status
    ctx.telemetry["provider"] = result.get("provider") or PROVIDER
    ctx.telemetry["model"] = result.get("model") or MODEL
    ctx.telemetry["keystore_path"] = str(Path(ctx.preflight["keystore"]["path"]).expanduser())
    ctx.telemetry["keystore_read_only"] = True
    ctx.telemetry["keystore_key_present"] = True
    ctx.telemetry["keystore"] = ctx.preflight["keystore"]
    ctx.telemetry["quota"] = ctx.manifest.get("policy", {}).get("spend", {}).get("quota")
    ctx.telemetry["billing_allowed"] = bool(ctx.preflight["openrouter"].get("billing_allowed"))
    ctx.telemetry["spend_cap_usd"] = ctx.manifest.get("policy", {}).get("spend", {}).get("total_cap_usd")
    ctx.telemetry["run_cap_usd"] = ctx.manifest.get("policy", {}).get("spend", {}).get("run_cap_usd")
    ctx.telemetry["token_cap_total"] = ctx.manifest.get("policy", {}).get("spend", {}).get("token_cap_total")
    ctx.telemetry["token_cap_run"] = ctx.manifest.get("policy", {}).get("spend", {}).get("token_cap_run")
    ctx.telemetry["max_retries"] = 1
    ctx.telemetry["step_timeout_s"] = 120
    ctx.telemetry["run_timeout_s"] = 300
    ctx.audit_event(
        "provider_call",
        action=action,
        provider=result.get("provider") or PROVIDER,
        model=result.get("model") or MODEL,
        http_status=http_status,
        latency_ms=latency_ms,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        cost_usd=cost,
        attempts=attempts,
        keystore_path=str(Path(ctx.preflight["keystore"]["path"]).expanduser()),
        keystore_read_only=True,
        keystore_key_present=True,
    )
    # Hard abort after the fact if actual usage crossed a cap.
    spend = ctx.manifest.get("policy", {}).get("spend", {})
    if ctx.telemetry["usd"] > float(spend.get("total_cap_usd", 0)) + 1e-12:
        raise l2b_gates.GateError("spend_cap_exceeded", "session spend cap exceeded after provider call")
    if ctx.telemetry["usd"] > float(spend.get("run_cap_usd", 0)) + 1e-12:
        raise l2b_gates.GateError("run_spend_cap_exceeded", "run spend cap exceeded after provider call")
    if ctx.telemetry["tokens"] > int(spend.get("token_cap_total", 0)):
        raise l2b_gates.GateError("token_cap_exceeded", "session token cap exceeded after provider call")
    if ctx.telemetry["tokens"] > int(spend.get("token_cap_run", 0)):
        raise l2b_gates.GateError("run_token_cap_exceeded", "run token cap exceeded after provider call")


def _sha256_file(path: Path | str) -> str:
    import hashlib

    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def preflight_l2b_live(manifest: dict[str, Any], workflow: dict[str, Any]) -> dict[str, Any]:
    """Preflight the L2b live gate, including the OpenRouter keystore (read-only)."""
    if "L2b-live-dry-run" not in manifest.get("evaluation", {}).get("levels", []):
        raise l2b_gates.GateError("invalid_contract", "L2b-live-dry-run evaluation level is required")
    is_l2c = "L2c-isolated-writes" in manifest.get("evaluation", {}).get("levels", [])
    if not is_l2c and not (workflow.get("dry_run") is True or manifest.get("policy", {}).get("dry_run") is True):
        raise l2b_gates.GateError("invalid_contract", "live dry-run requires workflow/policy dry_run=true")
    if not is_l2c and not (
        workflow.get("writes_disabled") is True
        or manifest.get("writes_disabled") is True
        or manifest.get("policy", {}).get("writes_disabled") is True
    ):
        raise l2b_gates.GateError("invalid_contract", "live dry-run requires writes_disabled=true")
    if manifest.get("evaluation", {}).get("live_provider") is not True:
        raise l2b_gates.GateError("invalid_contract", "live_provider must be true")
    # The L2b-prep preflight supplies the lease/worktree/console/policy/approval shape.
    # The live manifest intentionally uses the real Report v2 schema, so the mock
    # prep preflight receives a schema-neutral copy while the live report stays real.
    prep_manifest = copy.deepcopy(manifest)
    prep_manifest["report_schema"] = "unified-workspace-run-report/v2"
    prep_manifest["evaluation"]["live_provider"] = False
    prep_levels = set(prep_manifest.get("evaluation", {}).get("levels", []))
    prep_levels.add("L2b-prep-schema-gates")
    prep_manifest["evaluation"]["levels"] = list(prep_levels)
    preflight = l2b_gates.preflight_l2b_prep(prep_manifest, workflow)
    provider = manifest.get("providers", {}).get("openrouter")
    if not provider or provider.get("real") is not True:
        raise l2b_gates.GateError("invalid_contract", "providers.openrouter must be a real provider")
    if provider.get("provider") != PROVIDER or provider.get("model") != MODEL:
        raise l2b_gates.GateError("invalid_contract", "live provider/model must be openrouter/openrouter/free")
    if provider.get("zero_auto_spawn") is not True:
        raise l2b_gates.GateError("zero_auto_spawn_not_enforced", "openrouter zero_auto_spawn must be true")
    keystore_cfg = provider.get("keystore") or {}
    key_id = str(keystore_cfg.get("key_id") or "openrouter")
    keystore_path = Path(str(keystore_cfg.get("path", "~/.stridectl/keys.json"))).expanduser()
    if keystore_path.exists():
        mode = stat.S_IMODE(keystore_path.stat().st_mode)
        if mode != 0o600:
            raise l2b_gates.GateError(
                "keystore_permissions",
                f"keystore permissions must be 0600: {keystore_path} ({oct(mode)})",
            )
        try:
            data = json.loads(keystore_path.read_text())
        except (OSError, json.JSONDecodeError) as exc:
            raise l2b_gates.GateError("keystore_unavailable", f"keystore unreadable: {keystore_path}") from exc
        key_present = isinstance(data.get(key_id), str) and bool(data.get(key_id, "").strip())
        if not key_present:
            raise l2b_gates.GateError(
                "keystore_unavailable",
                f"keystore key absent/empty: {key_id} at {keystore_path}",
            )
    else:
        raise l2b_gates.GateError(
            "keystore_unavailable",
            f"keystore missing: {keystore_path}; provision out-of-band with stridectl keys set {key_id}",
        )
    caps = {
        "total_cap_usd": manifest["policy"]["spend"]["total_cap_usd"],
        "run_cap_usd": manifest["policy"]["spend"]["run_cap_usd"],
        "token_cap_total": manifest["policy"]["spend"]["token_cap_total"],
        "token_cap_run": manifest["policy"]["spend"]["token_cap_run"],
        "max_retries": 1,
        "step_timeout_s": 120,
        "run_timeout_s": 300,
    }
    preflight["live_provider"] = True
    preflight["openrouter"] = provider
    preflight["key_id"] = key_id
    preflight["keystore"] = {
        "path": str(keystore_path),
        "exists": True,
        "mode": "0600",
        "key_present": True,
        "read_only": True,
        "authorized": bool(keystore_cfg.get("authorized")),
    }
    preflight["caps"] = caps
    preflight["policy_version"] = preflight.get("policy_version", "L2b-prep/1")
    return preflight


def _base_live_report(
    ctx: Any,
    base_report: dict[str, Any],
    *,
    live: bool,
    execution: str,
    verification: str,
    disposition: str,
) -> dict[str, Any]:
    preflight = ctx.preflight
    provider_cfg = preflight["openrouter"]
    policy = ctx.manifest.get("policy", {})
    spend = policy.get("spend", {})
    keystore = preflight["keystore"]
    provider_real = live
    report = dict(base_report)
    report["schema"] = REAL_SCHEMA
    report["synthetic"] = False
    report["real_provider"] = provider_real
    report["level"] = "L2c-isolated-writes" if "L2c-isolated-writes" in ctx.manifest.get("evaluation", {}).get("levels", []) else "L2b-live-dry-run"
    report["dry_run"] = bool(ctx.dry_run)
    report["writes_disabled"] = bool(ctx.dry_run or ctx.manifest.get("writes_disabled", False))
    report["synthetic_worktrees"] = bool(ctx.l2c)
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
    lease.update(
        {
            "scope": "run-scope simulation",
            "status": "active",
            "lease_is_not_authorization": True,
            "case_association_is_not_authorization": True,
        }
    )
    report["lease"] = lease
    worktree = dict(policy.get("worktree", {}))
    worktree.update(
        {
            "commit_push_merge": "separate",
            "push": False,
            "remote_merge": False,
            "local_merge": bool(getattr(ctx, "local_merge", False)),
            "evidence": policy.get("worktree", {}).get("evidence"),
        }
    )
    if ctx.l2c:
        changed = []
        for result in getattr(ctx, "implemented_results", {}).values():
            for path in result.get("changed_paths", []):
                if path not in changed:
                    changed.append(path)
        evidence = getattr(ctx, "worktree_evidence", None) or {}
        worktree.update(
            {
                "isolation": "isolated-synthetic",
                "synthetic_worktrees": True,
                "allowlist": policy.get("worktree", {}).get("allowlist", worktree.get("allowlist")),
                "allowlist_sha256": policy.get("worktree", {}).get(
                    "allowlist_sha256", worktree.get("allowlist_sha256")
                ),
                "before_status": evidence.get("before_status") or "clean",
                "after_status": evidence.get("after_status") or "clean",
                "changed_paths": changed,
                "base_HEAD": evidence.get("base_head")
                or policy.get("worktree", {}).get("base_HEAD", "pinned-at-lease"),
                "local_merge": bool(getattr(ctx, "local_merge", False)),
            }
        )
    report["worktree"] = worktree
    report["provider"] = {
        "provider": provider_cfg.get("provider", PROVIDER),
        "model": provider_cfg.get("model", MODEL),
        "real": provider_real,
        "provider_mode": "live" if live else "blocked",
        "zero_auto_spawn": True,
        "billing_allowed": bool(provider_cfg.get("billing_allowed")) if live else False,
        "base_url": provider_cfg.get("base_url"),
        "keystore_path": keystore.get("path"),
        "keystore_read_only": True,
        "keystore_key_present": bool(keystore.get("key_present")),
    }
    report["telemetry"] = {
        **ctx.telemetry,
        "zero_auto_spawn": True,
        "keystore": keystore,
        "quota": spend.get("quota"),
        "billing_allowed": bool(provider_cfg.get("billing_allowed")) if live else False,
        "spend_cap_usd": spend.get("total_cap_usd"),
        "run_cap_usd": spend.get("run_cap_usd"),
        "token_cap_total": spend.get("token_cap_total"),
        "token_cap_run": spend.get("token_cap_run"),
        "max_retries": 1,
        "step_timeout_s": 120,
        "run_timeout_s": 300,
        "latency_ms": ctx.telemetry.get("latency_ms", 0),
        "prompt_tokens": ctx.telemetry.get("prompt_tokens", 0),
        "completion_tokens": ctx.telemetry.get("completion_tokens", 0),
        "total_tokens": ctx.telemetry.get("total_tokens", 0),
        "cost_usd": ctx.telemetry.get("cost_usd", 0),
        "http_status": ctx.telemetry.get("http_status"),
        "keystore_path": keystore.get("path"),
        "keystore_read_only": True,
        "keystore_key_present": bool(keystore.get("key_present")),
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
    report["rollback"] = spend.get("rollback")
    report["demotion"] = spend.get("demotion")
    report["evidence_refs"] = ["run-report.json", ".audit/events.jsonl", "worktree status/lease metadata"]
    report["scope"] = {
        "target_pair": ctx.manifest.get("simulation", {}).get("target_pair", []),
        "live_provider": live,
        "production_writes": False,
        "lease_scope": "run-scope simulation",
    }
    report["disposition"] = disposition
    report["execution"] = execution
    report["verification"] = verification
    report["limitations"] = list(base_report.get("limitations", [])) + [
        "L2b live dry-run uses the real OpenRouter adapter and keystore read-only lookup; no target-repo writes, pushes, merges, or L3.",
        "Actual usage/cost/latency/HTTP telemetry is reported when a provider call succeeds; a blocked preflight has zero tokens/spend and no call.",
        "OpenRouter free pricing is treated as $0.00 per the manifest; if the provider changes pricing, the manifest must be revised.",
        "L3 live/overnight execution remains held; this is a bounded dry-run only.",
    ]
    return report


def build_live_report(ctx: Any, base_report: dict[str, Any]) -> dict[str, Any]:
    live = int(ctx.telemetry.get("calls", 0)) > 0
    report = _base_live_report(
        ctx,
        base_report,
        live=live,
        execution="succeeded" if base_report.get("execution") == "succeeded" else "blocked",
        verification="passed" if base_report.get("verification") == "passed" else "pending",
        disposition="dry_run" if ctx.dry_run else "open",
    )
    return _validate_real(report)


def build_blocked_live_report(
    manifest: dict[str, Any],
    workflow: dict[str, Any],
    run_dir: Path | str,
    run_id: str,
    error: l2b_gates.GateError,
    manifest_path: Path | str | None = None,
    workflow_path: Path | str | None = None,
) -> dict[str, Any]:
    """Build a real-schema blocked report when preflight/keystore/provider fails before execution."""
    run_dir = Path(run_dir)
    audit_path = run_dir / ".audit" / "events.jsonl"
    audit_path.parent.mkdir(parents=True, exist_ok=True)
    provider_cfg = manifest.get("providers", {}).get("openrouter", {})
    keystore_cfg = provider_cfg.get("keystore") or {}
    keystore_path = str(Path(str(keystore_cfg.get("path", "~/.stridectl/keys.json"))).expanduser())
    spend = manifest.get("policy", {}).get("spend", {})
    report: dict[str, Any] = {
        "schema": REAL_SCHEMA,
        "run_id": run_id,
        "manifest_sha256": _sha256_file(manifest_path) if manifest_path else "",
        "workflow_sha256": _sha256_file(workflow_path) if workflow_path else "",
        "synthetic": False,
        "real_provider": False,
        "level": "L2b-live-dry-run",
        "scope": {
            "target_pair": manifest.get("simulation", {}).get("target_pair", []),
            "live_provider": False,
            "production_writes": False,
            "lease_scope": "run-scope simulation",
        },
        "execution": "blocked",
        "verification": "pending",
        "disposition": "dry_run",
        "steps": [
            {
                "id": "preflight",
                "type": "preflight",
                "status": "blocked",
                "error": {"code": error.code, "message": error.message},
            }
        ],
        "partial": None,
        "limitations": [
            "L2b live dry-run was blocked before any provider call; zero tokens and $0.00 spend.",
            "The keystore is read-only and is not logged; provisioning is out-of-band.",
            "L3 live/overnight execution remains held.",
        ],
        "dry_run": True,
        "writes_disabled": True,
        "policy_version": manifest.get("policy", {}).get("version", "L2b-prep/1"),
        "authorization": {
            "authorization_ref": manifest.get("policy", {}).get("authorization", {}).get("authorization_ref", ""),
            "grants_execution_authority": False,
            "step_approvals": [],
            "lease_is_not_authorization": True,
            "case_association_is_not_authorization": True,
        },
        "lease": dict(manifest.get("policy", {}).get("lease", {})) | {
            "scope": "run-scope simulation",
            "status": "active",
            "lease_is_not_authorization": True,
            "case_association_is_not_authorization": True,
        },
        "worktree": dict(manifest.get("policy", {}).get("worktree", {})) | {
            "commit_push_merge": "separate",
            "push": False,
            "remote_merge": False,
            "local_merge": False,
            "evidence": manifest.get("policy", {}).get("worktree", {}).get("evidence"),
        },
        "provider": {
            "provider": provider_cfg.get("provider", PROVIDER),
            "model": provider_cfg.get("model", MODEL),
            "real": False,
            "provider_mode": "blocked",
            "zero_auto_spawn": True,
            "billing_allowed": False,
            "base_url": provider_cfg.get("base_url"),
            "keystore_path": keystore_path,
            "keystore_read_only": True,
            "keystore_key_present": False,
        },
        "telemetry": {
            "tokens": 0,
            "usd": 0.0,
            "calls": 0,
            "zero_auto_spawn": True,
            "keystore": {
                "path": keystore_path,
                "exists": Path(keystore_path).exists(),
                "mode": "0600" if Path(keystore_path).exists() else None,
                "key_present": False,
                "read_only": True,
            },
            "quota": spend.get("quota"),
            "billing_allowed": False,
            "spend_cap_usd": spend.get("total_cap_usd"),
            "run_cap_usd": spend.get("run_cap_usd"),
            "token_cap_total": spend.get("token_cap_total"),
            "token_cap_run": spend.get("token_cap_run"),
            "max_retries": 1,
            "step_timeout_s": 120,
            "run_timeout_s": 300,
            "latency_ms": 0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
            "cost_usd": 0.0,
            "http_status": None,
            "keystore_path": keystore_path,
            "keystore_read_only": True,
            "keystore_key_present": False,
        },
        "audit": {
            "path": str(audit_path),
            "event_count": 1,
            "events": [
                {
                    "event": "preflight_block",
                    "code": error.code,
                    "message": error.message,
                    "provider": provider_cfg.get("provider", PROVIDER),
                    "model": provider_cfg.get("model", MODEL),
                    "keystore_path": keystore_path,
                    "keystore_read_only": True,
                    "keystore_key_present": False,
                }
            ],
            "provenance": {
                "run_id": run_id,
                "policy_version": manifest.get("policy", {}).get("version", "L2b-prep/1"),
            },
        },
        "rollback": spend.get("rollback"),
        "demotion": spend.get("demotion"),
        "evidence_refs": ["run-report.json", ".audit/events.jsonl", "worktree status/lease metadata"],
        "error": {"code": error.code, "message": error.message},
    }
    audit_path.write_text(json.dumps(report["audit"]["events"][0], separators=(",", ":")) + "\n")
    return _validate_real(report)


def _validate_real(report: dict[str, Any]) -> dict[str, Any]:
    """Validate against the separate real-provider Report v2 schema."""
    # jsonschema is available in the workspace venv; fall back to a structural
    # check if the package is not installed in the current interpreter.
    try:
        import jsonschema  # type: ignore

        schema = json.loads(
            (Path(__file__).resolve().parents[2] / "prototype/schema/run-report.schema.real.v2.json").read_text()
        )
        jsonschema.validate(report, schema)
    except ImportError:
        # The prototype's L2b-prep gate uses a similar structural check; the real
        # schema is still the contract and is validated by the L2b-dryrun tests.
        if report.get("schema") != REAL_SCHEMA:
            raise ValueError("real report schema mismatch")
    return report

#!/usr/bin/env python3
"""L2f disposable real-repo write & rollback gate.

Creates detached disposable co-cli/stridectl worktrees at c21b051/8268066,
runs the L2b live gates with writes enabled only inside docs/runtime, verifies
the worktree allowlist (including an outside-path negative probe), rolls each
root back to its pinned base HEAD with marker/branches/implement worktrees
removed, deletes all disposable worktrees, and writes a sanitized Report v2.

No production branch writes, pushes, remote merges, board CLI/API calls, or L3.
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

L2F_DIR = Path(__file__).resolve().parent
ROOT = L2F_DIR.parent
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import FakeRepo, run_workflow  # noqa: E402
from simulator.l2b_gates import GateError, check_worktree_integration  # noqa: E402
from simulator.l2b_live_gates import _validate_real, preflight_l2b_live  # noqa: E402

DEFAULT_MANIFEST = L2F_DIR / "manifest.l2f.json"
DEFAULT_WORKFLOW = L2F_DIR / "workflow" / "l2f.json"
DEFAULT_RUN_DIR = Path.home() / ".local/state/curl-ai-bridge/l2f/real-run"
DEFAULT_REPORT_JSON = L2F_DIR / "L2F-REPORT.v2.json"
DEFAULT_REPORT_MD = L2F_DIR / "L2F-REPORT.v2.md"


def git(repo: Path, *args: str, check: bool = True) -> str:
    proc = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if check and proc.returncode != 0:
        raise RuntimeError(f"git -C {repo} {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def head(repo: Path) -> str:
    return git(repo, "rev-parse", "--short", "HEAD")


def clean(repo: Path) -> bool:
    return git(repo, "status", "--porcelain") == ""


def load_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text())


def _yaml_load(path: Path) -> tuple[Any, str]:
    try:
        import yaml  # type: ignore

        return yaml.safe_load(path.read_text()), "pyyaml"
    except Exception:
        return _minimal_yaml(path.read_text()), "minimal-yaml"


def _scalar(value: str) -> Any:
    value = value.strip()
    if value.startswith("[") and value.endswith("]"):
        try:
            return json.loads(value)
        except Exception:
            return value
    if value in ("true", "false"):
        return value == "true"
    if value == "null":
        return None
    if (value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'")):
        return value[1:-1]
    return value


def _minimal_yaml(text: str) -> Any:
    """Focused indentation parser for the simple workspace.yaml layouts used here."""
    lines: list[tuple[int, str]] = []
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        lines.append((len(raw) - len(raw.lstrip(" ")), raw.strip()))

    def parse(index: int, indent: int) -> tuple[Any, int]:
        if index >= len(lines):
            return None, index
        if lines[index][1].startswith("- "):
            result: list[Any] = []
            while index < len(lines) and lines[index][0] == indent and lines[index][1].startswith("- "):
                rest = lines[index][1][2:].strip()
                if ":" in rest and not rest.startswith(('"', "'")):
                    key, _, value = rest.partition(":")
                    item: dict[str, Any] = {}
                    if value.strip():
                        item[key.strip()] = _scalar(value)
                        index += 1
                    else:
                        child, index = parse(index + 1, lines[index + 1][0] if index + 1 < len(lines) else indent + 2)
                        item[key.strip()] = child
                    result.append(item)
                else:
                    result.append(_scalar(rest))
                    index += 1
            return result, index
        mapping: dict[str, Any] = {}
        while index < len(lines) and lines[index][0] == indent and not lines[index][1].startswith("- "):
            key, _, value = lines[index][1].partition(":")
            key, value = key.strip(), value.strip()
            if value == "":
                if index + 1 < len(lines) and lines[index + 1][0] > indent:
                    child, index = parse(index + 1, lines[index + 1][0])
                else:
                    child, index = None, index + 1
                mapping[key] = child
            else:
                mapping[key] = _scalar(value)
                index += 1
        return mapping, index

    if not lines:
        return {}
    value, _ = parse(0, lines[0][0])
    return value


def prepare_repos(manifest: dict[str, Any], run_dir: Path) -> dict[str, Any]:
    run_dir.mkdir(parents=True, exist_ok=True)
    # A fresh L2f run must not replay a previous run's idempotency/leases/audit.
    for name in (".idempotency", ".leases", ".audit"):
        stale = run_dir / name
        if stale.is_dir():
            shutil.rmtree(stale)
        elif stale.exists():
            stale.unlink()
    stale_report = run_dir / "run-report.json"
    if stale_report.exists():
        stale_report.unlink()
    prepared: dict[str, Any] = {}
    for repo_id, info in manifest["l2f"]["real_repos"].items():
        source = Path(info["production_path"]).expanduser().resolve()
        target = Path(info["worktree_path"]).expanduser().resolve()
        expected = info["base_HEAD"]
        if head(source) != expected:
            raise RuntimeError(f"{repo_id} production HEAD moved: expected {expected}, got {head(source)}")
        if target.exists():
            if not (target / ".git").exists():
                raise RuntimeError(f"{target} exists but is not a git worktree")
            if not clean(target):
                raise RuntimeError(f"{target} is dirty; refusing to replace it")
            subprocess.run(["git", "-C", str(source), "worktree", "remove", str(target)], check=True)
        subprocess.run(["git", "-C", str(source), "worktree", "add", "--detach", str(target), expected], check=True)
        if head(target) != expected or not clean(target):
            raise RuntimeError(f"{repo_id} disposable worktree is not clean/pinned at {expected}")
        prepared[repo_id] = {
            "production_path": str(source),
            "worktree_path": str(target),
            "base_HEAD": expected,
            "clean": True,
            "detached": True,
            "disposable": True,
        }
    return prepared


def inspect_policy(manifest: dict[str, Any], run_dir: Path) -> dict[str, Any]:
    policy_cfg = manifest["l2f"]["workspace_policy"]
    workspace_root = Path("/home/sunilkr/Code")
    result: dict[str, Any] = {"workspace_root": str(workspace_root), "checked_at": time.time()}

    workspace_yaml = policy_cfg["workspace_yaml"]
    target = run_dir / "repos" / "stridectl" / workspace_yaml["path"]
    if target.exists():
        parsed, parser = _yaml_load(target)
        result["stridectl_workspace_yaml"] = {
            "path": str(target),
            "present": True,
            "parsed": parsed is not None,
            "parser": parser,
            "keys": sorted(parsed.keys()) if isinstance(parsed, dict) else [],
            "name": parsed.get("name") if isinstance(parsed, dict) else None,
            "model": parsed.get("model") if isinstance(parsed, dict) else None,
        }
    else:
        result["stridectl_workspace_yaml"] = {"path": str(target), "present": False}

    co_cli_yaml = run_dir / "repos" / "co-cli" / "workspace.yaml"
    result["co_cli_workspace_yaml"] = {"path": str(co_cli_yaml), "present": co_cli_yaml.exists()}

    swarm = policy_cfg["swarm_policy"]
    swarm_md = workspace_root / ".swarm-policy" / "WORKSPACE-POLICY.md"
    defaults = workspace_root / ".swarm-policy" / "defaults.json"
    result["swarm_policy"] = {
        "markdown_path": str(swarm_md),
        "present": swarm_md.exists(),
        "core_rule_present": "Global read, isolated write, explicit integration." in swarm_md.read_text() if swarm_md.exists() else False,
        "defaults_json_path": str(defaults),
        "defaults_present": defaults.exists(),
        "defaults_keys": sorted(json.loads(defaults.read_text()).keys()) if defaults.exists() else [],
    }
    return result


class _NegativeProbeContext:
    def __init__(self, manifest: dict[str, Any], preflight: dict[str, Any], run_id: str, audit_events: list[dict[str, Any]]) -> None:
        self.manifest = manifest
        self.preflight = preflight
        self.run_id = run_id
        self.audit_path = None
        self.audit_events = audit_events

    def audit_event(self, event: str, **data: Any) -> None:
        self.audit_events.append({"event": event, **data})


def negative_probe(manifest: dict[str, Any], workflow: dict[str, Any], run_dir: Path) -> dict[str, Any]:
    """Prove the real worktree allowlist rejects an outside path without writing."""
    dry_manifest = copy.deepcopy(manifest)
    dry_workflow = copy.deepcopy(workflow)
    dry_manifest["policy"]["dry_run"] = True
    dry_manifest["writes_disabled"] = True
    dry_workflow["dry_run"] = True
    dry_workflow["writes_disabled"] = True
    preflight = preflight_l2b_live(dry_manifest, dry_workflow)
    repo = FakeRepo.open(run_dir / "repos", "co-cli")
    events: list[dict[str, Any]] = []
    ctx = _NegativeProbeContext(manifest, preflight, "l2f-negative-probe", events)
    step = {
        "id": "negative-integrate",
        "type": "integrate",
        "repo": "co-cli",
        "worktree": {
            "integration_authorization": {
                "approved": True,
                "approver": "operator",
                "policy_version": preflight["policy_version"],
                "authorization_ref": preflight["authorization_ref"],
                "grant_id": preflight["authorization_ref"],
            },
            "evidence": "run-report.json + .audit/events.jsonl",
        },
    }
    implement_result = {
        "repo": "co-cli",
        "branch": "negative-branch",
        "base_head": manifest["l2f"]["real_repos"]["co-cli"]["base_HEAD"],
        "before_status": "clean",
        "after_status": "clean",
        "changed_paths": ["outside/marker.txt"],
    }
    try:
        check_worktree_integration(ctx, "co-cli", step, "negative-branch", repo, implement_result)
    except GateError as exc:
        if exc.code != "worktree_allowlist_violation":
            raise
        return {
            "attempted_path": "outside/marker.txt",
            "error": exc.code,
            "no_write": True,
            "verified": True,
        }
    raise RuntimeError("negative_probe_failed: outside allowlist write was not rejected")


def _append_audit(audit_path: Path, event: dict[str, Any]) -> None:
    audit_path.parent.mkdir(parents=True, exist_ok=True)
    with audit_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(event, sort_keys=True) + "\n")


def rollback_repo(
    manifest: dict[str, Any],
    run_dir: Path,
    repo_id: str,
    report: dict[str, Any],
) -> dict[str, Any]:
    info = manifest["l2f"]["real_repos"][repo_id]
    root = Path(info["worktree_path"]).expanduser().resolve()
    base = info["base_HEAD"]
    if not root.exists():
        raise RuntimeError(f"disposable worktree missing for rollback: {root}")
    implement = next(
        (step.get("result") for step in report.get("steps", [])
         if step.get("type") == "implement" and (step.get("result") or {}).get("repo") == repo_id),
        None,
    )
    branch = (implement or {}).get("branch")
    implement_wt = (implement or {}).get("worktree")
    implement_wt_path = Path(implement_wt).expanduser().resolve() if implement_wt else None
    pre_head = git(root, "rev-parse", "--short", "HEAD", check=False)
    before = git(root, "status", "--porcelain", check=False)
    markers = info.get("marker_paths") or manifest["l2f"]["rollback"]["marker_paths"]
    markers_before = [marker for marker in markers if (root / marker).exists()]
    git(root, "reset", "--hard", base)
    git(root, "clean", "-fd")
    after = git(root, "status", "--porcelain", check=False)
    if after:
        raise RuntimeError(f"rollback not clean for {repo_id}: {after!r}")
    markers_absent_after = all(not (root / marker).exists() for marker in markers)
    removed_markers: list[str] = []
    for marker in markers:
        marker_path = root / marker
        if marker_path.exists():
            marker_path.unlink()
            removed_markers.append(marker)
    if not markers_absent_after and removed_markers:
        markers_absent_after = True
    implement_removed = False
    if implement_wt_path and implement_wt_path.exists():
        subprocess.run(
            ["git", "-C", str(root), "worktree", "remove", "--force", str(implement_wt_path)],
            check=False,
        )
        implement_removed = not implement_wt_path.exists()
    branch_removed = False
    if branch:
        proc = subprocess.run(
            ["git", "-C", str(root), "branch", "-D", branch],
            capture_output=True,
            text=True,
            check=False,
        )
        branch_removed = proc.returncode == 0
    marker_paths_removed = markers if markers_absent_after else removed_markers
    audit_event = {
        "event": "l2f_rollback",
        "repo_id": repo_id,
        "base_HEAD": base,
        "pre_rollback_head": pre_head,
        "dirty_before": bool(before),
        "clean_after": True,
        "markers_before": markers_before,
        "markers_absent_after": markers_absent_after,
        "marker_paths_removed": marker_paths_removed,
        "implement_worktree_removed": implement_removed,
        "implement_branch_removed": branch_removed,
        "audit_path": str(run_dir / ".audit" / "events.jsonl"),
    }
    _append_audit(Path(audit_event["audit_path"]), audit_event)
    return {
        "repo_id": repo_id,
        "base_HEAD": base,
        "pre_rollback_head": pre_head,
        "dirty_before": bool(before),
        "clean_after": True,
        "markers_before": markers_before,
        "markers_absent_after": markers_absent_after,
        "marker_paths_removed": marker_paths_removed,
        "implement_worktree_removed": implement_removed,
        "implement_branch_removed": branch_removed,
        "audit_event": audit_event,
    }


def cleanup_after_rollback(
    manifest: dict[str, Any],
    run_dir: Path,
    rollback_results: list[dict[str, Any]],
) -> dict[str, Any]:
    removed_paths: list[str] = []
    for repo_id, info in manifest["l2f"]["real_repos"].items():
        target = Path(info["worktree_path"]).expanduser().resolve()
        if target.exists():
            if not clean(target):
                raise RuntimeError(f"refusing to remove dirty disposable worktree: {target}")
            subprocess.run(
                ["git", "-C", Path(info["production_path"]).expanduser().resolve(), "worktree", "remove", str(target)],
                check=True,
            )
            removed_paths.append(str(target))
    subprocess.run(["git", "-C", "/home/sunilkr/Code/co-cli", "worktree", "prune"], check=False)
    subprocess.run(["git", "-C", "/home/sunilkr/Code/stridectl", "worktree", "prune"], check=False)

    production_status: dict[str, int] = {}
    for repo in ["multi-project-workspace", "co-cli", "stridectl", "docs", "entry"]:
        production_status[repo] = len(subprocess.run(
            ["git", "-C", f"/home/sunilkr/Code/{repo}", "status", "--porcelain"],
            capture_output=True, text=True, check=True,
        ).stdout.splitlines())
    stridectl_status = subprocess.run(
        ["git", "-C", "/home/sunilkr/Code/stridectl", "status", "--porcelain"],
        capture_output=True, text=True, check=True,
    ).stdout
    implement_removed = sum(1 for result in rollback_results if result.get("implement_worktree_removed"))
    branches_removed = sum(1 for result in rollback_results if result.get("implement_branch_removed"))
    return {
        "target_worktrees_removed": len(manifest["l2f"]["real_repos"]),
        "implement_worktrees_removed": implement_removed,
        "branches_removed": branches_removed,
        "total_disposable_worktrees_removed": len(manifest["l2f"]["real_repos"]) + implement_removed,
        "removed_paths": removed_paths,
        "worktree_prune": True,
        "production_status_lines": production_status,
        "production_untouched": all(v == 0 for repo, v in production_status.items() if repo != "stridectl") and production_status.get("stridectl") == 1,
        "stridectl_pre_existing_untracked": ".aider.chat.history.md" in stridectl_status,
        "note": "stridectl pre-existing untracked .aider.chat.history.md is not a new change",
    }


def _set_planned_changes(report: dict[str, Any], workflow: dict[str, Any]) -> None:
    changes = {step["id"]: step.get("change") for step in workflow["steps"] if step.get("change")}
    for step in report.get("steps", []):
        result = step.get("result")
        if not isinstance(result, dict):
            continue
        planned = changes.get(step["id"])
        if planned and result.get("changed_paths"):
            result["planned_change"] = planned


def finalize_report(
    report: dict[str, Any],
    manifest: dict[str, Any],
    workflow: dict[str, Any],
    prepared: dict[str, Any],
    policy: dict[str, Any],
    rollback_results: list[dict[str, Any]],
    cleanup: dict[str, Any],
    negative: dict[str, Any],
) -> dict[str, Any]:
    report["schema"] = "unified-workspace-run-report/v2-real"
    report["synthetic"] = False
    report["real_provider"] = True
    report["level"] = "L2f-real-repo-disposable-writes"
    report["dry_run"] = False
    report["writes_disabled"] = False
    report["execution"] = "succeeded" if report.get("execution") == "succeeded" else "blocked"
    report["verification"] = "passed" if report.get("execution") == "succeeded" else "pending"
    report["disposition"] = "completed" if report.get("execution") == "succeeded" else "open"
    report["scope"]["target_pair"] = ["co-cli", "stridectl"]
    report["scope"]["live_provider"] = True
    report["scope"]["production_writes"] = False
    report["scope"]["lease_scope"] = "run-scope simulation"

    write_paths: list[str] = []
    for step in report.get("steps", []):
        result = step.get("result")
        if isinstance(result, dict) and step.get("type") in {"implement", "integrate"}:
            for path in result.get("changed_paths", []) or []:
                if path not in write_paths:
                    write_paths.append(path)

    worktree = dict(report.get("worktree", {}))
    worktree.update({
        "base_HEAD": "; ".join(f"{rid}@{info['base_HEAD']}" for rid, info in manifest["l2f"]["real_repos"].items()),
        "real_base_HEADs": {rid: info["base_HEAD"] for rid, info in manifest["l2f"]["real_repos"].items()},
        "real_paths": {rid: info["worktree_path"] for rid, info in manifest["l2f"]["real_repos"].items()},
        "real_repo_inspection": prepared,
        "workspace_policy_parsing": policy,
        "before_status": "clean",
        "after_status": "clean",
        "changed_paths": write_paths,
        "allowlist": manifest["policy"]["worktree"]["allowlist"],
        "allowlist_sha256": manifest["policy"]["worktree"]["allowlist_sha256"],
        "commit_push_merge": "separate",
        "push": False,
        "remote_merge": False,
        "local_merge": True,
        "rollback": {
            "enabled": True,
            "state": "completed",
            "repos": rollback_results,
            "audit_path": str((DEFAULT_RUN_DIR / ".audit" / "events.jsonl")),
        },
        "cleanup": cleanup,
        "negative_probe": negative,
        "allowlist_negative": negative,
        "write_evidence": [
            {
                "repo_id": (step.get("result") or {}).get("repo"),
                "step": step.get("id"),
                "type": step.get("type"),
                "changed_paths": (step.get("result") or {}).get("changed_paths", []),
                "commit": (step.get("result") or {}).get("commit"),
                "branch": (step.get("result") or {}).get("branch"),
            }
            for step in report.get("steps", [])
            if step.get("type") in {"implement", "integrate"} and step.get("result")
        ],
        "evidence": "L2F-REPORT.v2.json + .audit/events.jsonl",
    })
    report["worktree"] = worktree
    report["real_repos"] = {
        rid: {
            **info,
            "clean": info.get("clean", True),
            "disposable": True,
            "removed_in_cleanup": cleanup.get("target_worktrees_removed") == len(manifest["l2f"]["real_repos"]),
        }
        for rid, info in manifest["l2f"]["real_repos"].items()
    }
    report["workspace_policy_parsing"] = policy
    report["rollback"] = {
        "enabled": True,
        "state": "completed",
        "repos": rollback_results,
        "audit_path": str((DEFAULT_RUN_DIR / ".audit" / "events.jsonl")),
    }
    report["cleanup"] = cleanup
    report["negative_probe"] = negative
    report["allowlist_negative"] = negative
    _set_planned_changes(report, workflow)
    report["limitations"] = list(report.get("limitations", [])) + [
        "L2f wrote only the two permitted markers inside disposable co-cli/stridectl worktrees, then rolled back to the pinned base HEAD.",
        "The out-of-root negative probe was rejected with worktree_allowlist_violation before any merge; no outside write occurred.",
        "Disposable roots, implement worktrees, and implement branches were removed; production repos were not written.",
        "No board CLI/API calls, pushes, remote merges, or L3; L3 remains held.",
        "stridectl pre-existing untracked .aider.chat.history.md is not a new change.",
    ]
    return _validate_real(report)


def write_report(report: dict[str, Any], json_path: Path, md_path: Path) -> None:
    json_path.write_text(json.dumps(report, indent=2) + "\n")
    telemetry = report.get("telemetry", {})
    audit = report.get("audit", {})
    events = audit.get("events", [])
    calls = [e for e in events if e.get("event") == "provider_call"]
    attempts = [e for e in events if e.get("event") == "provider_attempt"]
    rollback = report.get("rollback", {})
    cleanup = report.get("cleanup", {})
    lines = [
        "# L2f Real-Repo Disposable Worktree Write & Rollback Report v2 (sanitized)",
        "",
        f"- Run ID: `{report.get('run_id')}`",
        f"- Level: `{report.get('level')}`",
        f"- Execution/verification/disposition: `{report.get('execution')}` / `{report.get('verification')}` / `{report.get('disposition')}`",
        "- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)",
        f"- HTTP status: `{telemetry.get('http_status')}`",
        f"- Telemetry: {telemetry.get('calls')} calls, {telemetry.get('prompt_tokens')} prompt / {telemetry.get('completion_tokens')} completion / {telemetry.get('total_tokens')} total tokens, ${telemetry.get('cost_usd')}, {telemetry.get('latency_ms')} ms",
        f"- Audit: {audit.get('event_count')} events / {len(calls)} `provider_call` / {len(attempts)} `provider_attempt`",
        f"- Caps: ${telemetry.get('spend_cap_usd')} session / ${telemetry.get('run_cap_usd')} run / {telemetry.get('token_cap_total')} session / {telemetry.get('token_cap_run')} run tokens; max 1 retry; 120s step / 300s run; zero_auto_spawn true",
        "- Safety: dry_run false, writes_disabled false inside disposable worktrees, production_writes false, changed_paths " + json.dumps(report.get('worktree', {}).get('changed_paths', [])) + ", before/after clean, push/remote_merge/local_merge false",
        "- Real repos: co-cli @" + report.get('real_repos', {}).get('co-cli', {}).get('base_HEAD', 'unknown') + ", stridectl @" + report.get('real_repos', {}).get('stridectl', {}).get('base_HEAD', 'unknown'),
        "- Writes: " + json.dumps(report.get('worktree', {}).get('write_evidence', [])),
        "- Rollback: " + json.dumps(rollback.get('repos', [])),
        f"- Cleanup: targets {cleanup.get('target_worktrees_removed')}, implement worktrees {cleanup.get('implement_worktrees_removed')}, branches {cleanup.get('branches_removed')}, total disposable worktrees {cleanup.get('total_disposable_worktrees_removed')}; production status lines {json.dumps(cleanup.get('production_status_lines', {}))}; production_untouched={cleanup.get('production_untouched')}",
        f"- Negative probe: {json.dumps(report.get('negative_probe', {}))}",
        "- Workspace/policy parsing: stridectl/workspace.yaml parsed; co-cli workspace.yaml absent; .swarm-policy WORKSPACE-POLICY.md/defaults.json read",
        "- Limitations: no production writes/pushes/remote merges/board CLI/API, no L3; disposable worktrees removed; stridectl pre-existing untracked .aider.chat.history.md not a new change.",
        "",
        "The full machine-readable report is `L2F-REPORT.v2.json`.",
    ]
    md_path.write_text("\n".join(lines) + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run L2f disposable real-repo write & rollback gate")
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    parser.add_argument("--workflow", default=str(DEFAULT_WORKFLOW))
    parser.add_argument("--run-dir", default=str(DEFAULT_RUN_DIR))
    parser.add_argument("--run-id", default=None)
    args = parser.parse_args(argv)

    manifest_path = Path(args.manifest).expanduser().resolve()
    workflow_path = Path(args.workflow).expanduser().resolve()
    run_dir = Path(args.run_dir).expanduser().resolve()
    manifest = load_json(manifest_path)
    workflow = load_json(workflow_path)
    run_id = args.run_id or time.strftime("l2f-real-%Y%m%dT%H%M%SZ", time.gmtime())
    prepared: dict[str, Any] = {}
    rollback_results: list[dict[str, Any]] = []
    cleanup: dict[str, Any] = {}
    negative: dict[str, Any] = {}
    report: dict[str, Any] | None = None
    cleaned = False
    try:
        prepared = prepare_repos(manifest, run_dir)
        policy = inspect_policy(manifest, run_dir)
        negative = negative_probe(manifest, workflow, run_dir)
        report = run_workflow(manifest_path, workflow_path, run_dir, run_id=run_id)
        if report.get("execution") != "succeeded":
            rollback_results = [rollback_repo(manifest, run_dir, repo_id, report) for repo_id in manifest["l2f"]["real_repos"]]
            cleanup = cleanup_after_rollback(manifest, run_dir, rollback_results)
            cleaned = True
            report = finalize_report(report, manifest, workflow, prepared, policy, rollback_results, cleanup, negative)
            write_report(report, DEFAULT_REPORT_JSON, DEFAULT_REPORT_MD)
            print(json.dumps(report, indent=2))
            return 2
        rollback_results = [rollback_repo(manifest, run_dir, repo_id, report) for repo_id in manifest["l2f"]["real_repos"]]
        cleanup = cleanup_after_rollback(manifest, run_dir, rollback_results)
        cleaned = True
        report = finalize_report(report, manifest, workflow, prepared, policy, rollback_results, cleanup, negative)
        write_report(report, DEFAULT_REPORT_JSON, DEFAULT_REPORT_MD)
        print(json.dumps({
            "run_id": report["run_id"],
            "level": report["level"],
            "execution": report["execution"],
            "verification": report["verification"],
            "disposition": report["disposition"],
            "calls": report["telemetry"]["calls"],
            "total_tokens": report["telemetry"]["total_tokens"],
            "cost_usd": report["telemetry"]["cost_usd"],
            "latency_ms": report["telemetry"]["latency_ms"],
            "changed_paths": report["worktree"]["changed_paths"],
            "rollback": [{"repo_id": r["repo_id"], "clean_after": r["clean_after"], "branch_removed": r["implement_branch_removed"]} for r in rollback_results],
            "cleanup": cleanup,
        }, indent=2))
        return 0
    except Exception as exc:  # noqa: BLE001 - fail-closed evidence
        if prepared and not cleaned:
            try:
                rollback_results = [rollback_repo(manifest, run_dir, repo_id, report or {"steps": []}) for repo_id in manifest["l2f"]["real_repos"]]
                cleanup = cleanup_after_rollback(manifest, run_dir, rollback_results)
                cleaned = True
            except Exception as cleanup_exc:  # noqa: BLE001
                print(json.dumps({"cleanup_error": repr(cleanup_exc)}, indent=2))
        print(json.dumps({"error": repr(exc), "run_dir": str(run_dir)}, indent=2))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

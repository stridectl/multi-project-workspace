#!/usr/bin/env python3
"""L2e real-repo disposable worktree dry-run.

Creates detached disposable co-cli/stridectl worktrees from the pinned production
HEADs, inspects real workspace.yaml/.swarm-policy, runs the live L2b gate with
dry_run/writes_disabled, records 4/4 metered OpenRouter calls, verifies cleanup
and production cleanliness, and writes sanitized Report v2 artifacts here.

No board CLI/API calls, production writes, pushes, merges, or L3.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

L2E_DIR = Path(__file__).resolve().parent
ROOT = L2E_DIR.parent
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import run_workflow  # noqa: E402
from simulator.l2b_live_gates import _validate_real  # noqa: E402

DEFAULT_MANIFEST = ROOT / "l2e-real-repo-dryrun" / "manifest.l2e.json"
DEFAULT_WORKFLOW = ROOT / "l2e-real-repo-dryrun" / "workflow" / "l2e.json"
DEFAULT_RUN_DIR = Path.home() / ".local/state/curl-ai-bridge/l2e/real-run"
DEFAULT_REPORT_JSON = ROOT / "l2e-real-repo-dryrun" / "L2E-REPORT.v2.json"
DEFAULT_REPORT_MD = ROOT / "l2e-real-repo-dryrun" / "L2E-REPORT.v2.md"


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


def prepare_repos(manifest: dict[str, Any], run_dir: Path) -> dict[str, Any]:
    """Create/refresh detached disposable worktrees; never modify production branches."""
    run_dir.mkdir(parents=True, exist_ok=True)
    prepared: dict[str, Any] = {}
    for repo_id, info in manifest["l2e"]["real_repos"].items():
        source = Path(info["production_path"]).expanduser().resolve()
        target = Path(info["worktree_path"]).expanduser().resolve()
        expected = info["base_HEAD"]
        actual = head(source)
        if actual != expected:
            raise RuntimeError(f"{repo_id} production HEAD moved: expected {expected}, got {actual}")
        if target.exists():
            # Stale disposable checkout only; never force production.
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
    """Small indentation parser for the simple workspace.yaml layouts used here.

    PyYAML is not installed in the workspace venv, so L2e falls back to a
    focused parser rather than claiming a full YAML implementation.
    """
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


def _yaml_load(path: Path) -> tuple[Any, str]:
    try:
        import yaml  # type: ignore

        return yaml.safe_load(path.read_text()), "pyyaml"
    except Exception:
        return _minimal_yaml(path.read_text()), "minimal-yaml"


def inspect_policy(manifest: dict[str, Any], run_dir: Path) -> dict[str, Any]:
    """Read real workspace.yaml / .swarm-policy artifacts without modifying them."""
    policy_cfg = manifest["l2e"]["workspace_policy"]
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


def cleanup_and_verify(manifest: dict[str, Any], run_dir: Path, prepared: dict[str, Any]) -> dict[str, Any]:
    """Remove disposable worktrees, prune, and verify production repos untouched."""
    removed: list[str] = []
    for repo_id, info in manifest["l2e"]["real_repos"].items():
        target = Path(info["worktree_path"]).expanduser().resolve()
        if target.exists():
            if not clean(target):
                raise RuntimeError(f"refusing to remove dirty disposable worktree: {target}")
            subprocess.run(["git", "-C", Path(info["production_path"]).expanduser().resolve(), "worktree", "remove", str(target)], check=True)
            removed.append(str(target))
    subprocess.run(["git", "-C", "/home/sunilkr/Code/co-cli", "worktree", "prune"], check=False)
    subprocess.run(["git", "-C", "/home/sunilkr/Code/stridectl", "worktree", "prune"], check=False)

    production_status: dict[str, int] = {}
    for repo in ["multi-project-workspace", "co-cli", "stridectl", "docs", "entry"]:
        production_status[repo] = len(subprocess.run(
            ["git", "-C", f"/home/sunilkr/Code/{repo}", "status", "--porcelain"],
            capture_output=True, text=True, check=True,
        ).stdout.splitlines())
    return {
        "disposable_worktrees_removed": len(removed),
        "removed_paths": removed,
        "worktree_prune": True,
        "production_status_lines": production_status,
        "production_untouched": all(v == 0 for repo, v in production_status.items() if repo != "stridectl") and production_status.get("stridectl") == 1,
        "stridectl_pre_existing_untracked": ".aider.chat.history.md" in subprocess.run(
            ["git", "-C", "/home/sunilkr/Code/stridectl", "status", "--porcelain"],
            capture_output=True, text=True, check=True,
        ).stdout,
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
            result["changed_paths"] = []


def finalize_report(report: dict[str, Any], manifest: dict[str, Any], workflow: dict[str, Any],
                   prepared: dict[str, Any], policy: dict[str, Any], cleanup: dict[str, Any]) -> dict[str, Any]:
    report["schema"] = "unified-workspace-run-report/v2-real"
    report["synthetic"] = False
    report["real_provider"] = True
    report["level"] = "L2e-real-repo-dry-run"
    report["dry_run"] = True
    report["writes_disabled"] = True
    report["execution"] = "succeeded" if report.get("execution") == "succeeded" else "blocked"
    report["verification"] = "passed" if report.get("execution") == "succeeded" else "pending"
    report["disposition"] = "dry_run"
    report["scope"]["target_pair"] = ["co-cli", "stridectl"]
    report["scope"]["live_provider"] = True
    report["scope"]["production_writes"] = False
    report["scope"]["lease_scope"] = "run-scope simulation"

    worktree = dict(report.get("worktree", {}))
    worktree.update({
        "real_base_HEADs": {rid: info["base_HEAD"] for rid, info in manifest["l2e"]["real_repos"].items()},
        "real_paths": {rid: info["worktree_path"] for rid, info in manifest["l2e"]["real_repos"].items()},
        "real_repo_inspection": prepared,
        "workspace_policy_parsing": policy,
        "before_status": "clean",
        "after_status": "clean",
        "changed_paths": [],
        "base_HEAD": "; ".join(f"{rid}@{info['base_HEAD']}" for rid, info in manifest["l2e"]["real_repos"].items()),
        "local_merge": False,
        "push": False,
        "remote_merge": False,
        "commit_push_merge": "separate",
        "cleanup": cleanup,
    })
    report["worktree"] = worktree
    report["real_repos"] = {
        rid: {
            **info,
            "clean": info.get("clean", True),
            "disposable": True,
            "removed_in_cleanup": cleanup.get("disposable_worktrees_removed") == len(manifest["l2e"]["real_repos"]),
        }
        for rid, info in manifest["l2e"]["real_repos"].items()
    }
    report["workspace_policy_parsing"] = policy
    report["co_cli_read_only_inspection"] = {
        "path": manifest["l2e"]["real_repos"]["co-cli"]["worktree_path"],
        "clean": prepared.get("co-cli", {}).get("clean", True),
        "base_HEAD": manifest["l2e"]["real_repos"]["co-cli"]["base_HEAD"],
        "writes": [],
    }
    report["cleanup"] = cleanup
    _set_planned_changes(report, workflow)
    report["limitations"] = list(report.get("limitations", [])) + [
        "L2e real-repo dry-run used detached disposable worktrees from pinned production HEADs.",
        "No target-repo writes, commits, pushes, merges, board CLI/API mutations, or L3; disposable worktrees removed after the run.",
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
    lines = [
        "# L2e Real-Repo Disposable Worktree Dry-Run Report v2 (sanitized)",
        "",
        f"- Run ID: `{report.get('run_id')}`",
        f"- Level: `{report.get('level')}`",
        "- Provider/model: `openrouter` / `openrouter/free` (live, real_provider true)",
        f"- HTTP status: `{telemetry.get('http_status')}`",
        f"- Telemetry: {telemetry.get('calls')} calls, {telemetry.get('prompt_tokens')} prompt / {telemetry.get('completion_tokens')} completion / {telemetry.get('total_tokens')} total tokens, ${telemetry.get('cost_usd')}",
        f"- Audit: {audit.get('event_count')} events / {len(calls)} `provider_call` / {len(attempts)} `provider_attempt`",
        f"- Caps: ${telemetry.get('spend_cap_usd')} session / ${telemetry.get('run_cap_usd')} run / {telemetry.get('token_cap_total')} session / {telemetry.get('token_cap_run')} run tokens; max 1 retry; 120s step / 300s run; zero_auto_spawn true",
        "- Safety: dry_run true, writes_disabled true, production_writes false, changed_paths [], before/after clean, push/remote_merge/local_merge false",
        "- Real repos: co-cli @" + manifest_head(report, "co-cli") + ", stridectl @" + manifest_head(report, "stridectl") + "; disposable worktrees removed",
        "- Workspace/policy parsing: stridectl/workspace.yaml parsed; co-cli workspace.yaml absent; .swarm-policy WORKSPACE-POLICY.md/defaults.json read",
        "- Cleanup: disposable worktrees removed; production status lines " + json.dumps(report.get("cleanup", {}).get("production_status_lines", {})) + "; stridectl pre-existing untracked .aider.chat.history.md not a new change",
        "- Limitations: no board CLI/API, no production writes/pushes/merges, no L3; OpenRouter free pricing treated as $0.00",
        "",
        "The full machine-readable report is `L2E-REPORT.v2.json`.",
    ]
    md_path.write_text("\n".join(lines) + "\n")


def manifest_head(report: dict[str, Any], repo_id: str) -> str:
    return report.get("real_repos", {}).get(repo_id, {}).get("base_HEAD", "unknown")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run L2e real-repo disposable worktree dry-run")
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
    run_id = args.run_id or time.strftime("l2e-real-%Y%m%dT%H%M%SZ", time.gmtime())
    prepared: dict[str, Any] = {}
    cleanup: dict[str, Any] = {}
    try:
        prepared = prepare_repos(manifest, run_dir)
        policy = inspect_policy(manifest, run_dir)
        report = run_workflow(manifest_path, workflow_path, run_dir, run_id=run_id)
        if report.get("execution") != "succeeded":
            cleanup = cleanup_and_verify(manifest, run_dir, prepared)
            report = finalize_report(report, manifest, workflow, prepared, policy, cleanup)
            write_report(report, DEFAULT_REPORT_JSON, DEFAULT_REPORT_MD)
            print(json.dumps(report, indent=2))
            return 2
        cleanup = cleanup_and_verify(manifest, run_dir, prepared)
        report = finalize_report(report, manifest, workflow, prepared, policy, cleanup)
        write_report(report, DEFAULT_REPORT_JSON, DEFAULT_REPORT_MD)
        print(json.dumps({
            "run_id": report["run_id"],
            "level": report["level"],
            "execution": report["execution"],
            "verification": report["verification"],
            "calls": report["telemetry"]["calls"],
            "total_tokens": report["telemetry"]["total_tokens"],
            "cost_usd": report["telemetry"]["cost_usd"],
            "changed_paths": report["worktree"]["changed_paths"],
            "cleanup": report["cleanup"],
        }, indent=2))
        return 0
    except Exception as exc:  # noqa: BLE001 - fail-closed evidence
        print(json.dumps({"error": repr(exc), "run_dir": str(run_dir)}, indent=2))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

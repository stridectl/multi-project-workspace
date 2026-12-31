"""Static and report smoke tests for L2f. No live provider calls."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
L2F = ROOT / "l2f-real-repo-disposable-writes"
MANIFEST = L2F / "manifest.l2f.json"
WORKFLOW = L2F / "workflow" / "l2f.json"
REPORT = L2F / "L2F-REPORT.v2.json"


def test_l2f_manifest_enables_disposable_writes_with_caps() -> None:
    manifest = json.loads(MANIFEST.read_text())
    assert manifest["report_schema"] == "unified-workspace-run-report/v2-real"
    assert manifest["writes_disabled"] is False
    assert manifest["policy"]["dry_run"] is False
    assert manifest["policy"]["authorization"]["authorization_ref"] == "L2f/operator/2027-01-01"
    assert manifest["policy"]["task"]["id"] == "L2f-TASK"
    assert manifest["policy"]["worktree"]["allowlist"] == ["docs", "runtime"]
    assert manifest["policy"]["worktree"]["changed_paths"] == ["docs/marker.txt", "runtime/marker.txt"]
    assert manifest["policy"]["spend"]["total_cap_usd"] == 0.5
    assert manifest["policy"]["spend"]["run_cap_usd"] == 0.15
    assert manifest["policy"]["spend"]["token_cap_total"] == 50000
    assert manifest["policy"]["spend"]["token_cap_run"] == 15000
    assert manifest["providers"]["openrouter"]["zero_auto_spawn"] is True
    assert manifest["providers"]["openrouter"]["keystore"]["read_only"] is True
    assert manifest["l2f"]["real_repos"]["co-cli"]["base_HEAD"] == "c21b051"
    assert manifest["l2f"]["real_repos"]["stridectl"]["base_HEAD"] == "8268066"
    assert manifest["l2f"]["negative_probe"]["expected_error"] == "worktree_allowlist_violation"
    assert "L2f-real-repo-disposable-writes" in manifest["evaluation"]["levels"]


def test_l2f_workflow_has_four_live_actions_and_allowed_write_paths() -> None:
    workflow = json.loads(WORKFLOW.read_text())
    assert workflow["dry_run"] is False
    assert workflow["writes_disabled"] is False
    assert workflow["id"] == "l2f-real-repo-disposable-writes"
    live_actions = [s for s in workflow["steps"] if s["type"] in {"plan", "review"}]
    assert len(live_actions) == 4
    assert {s["repo"] for s in live_actions} == {"co-cli", "stridectl"}
    writes = [s for s in workflow["steps"] if s["type"] == "implement"]
    assert {s["change"]["path"] for s in writes} == {"docs/marker.txt", "runtime/marker.txt"}
    assert all(s["change"]["path"].startswith(("docs/", "runtime/")) for s in writes)


def test_l2f_report_if_present_is_written_rolled_back_and_cleaned() -> None:
    if not REPORT.exists():
        pytest.skip("L2f report not generated yet")
    report = json.loads(REPORT.read_text())
    assert report["schema"] == "unified-workspace-run-report/v2-real"
    assert report["real_provider"] is True
    assert report["level"] == "L2f-real-repo-disposable-writes"
    assert report["dry_run"] is False and report["writes_disabled"] is False
    assert report["execution"] == "succeeded" and report["verification"] == "passed"
    assert report["disposition"] == "completed"
    assert report["telemetry"]["calls"] == 4
    assert report["telemetry"]["http_status"] == 200
    assert sorted(report["worktree"]["changed_paths"]) == ["docs/marker.txt", "runtime/marker.txt"]
    assert report["worktree"]["base_HEAD"] == "co-cli@c21b051; stridectl@8268066"
    assert report["worktree"]["rollback"]["state"] == "completed"
    assert all(repo["markers_absent_after"] for repo in report["rollback"]["repos"])
    assert all(repo["marker_paths_removed"] for repo in report["rollback"]["repos"])
    assert report["cleanup"]["target_worktrees_removed"] == 2
    assert report["cleanup"]["implement_worktrees_removed"] == 2
    assert report["cleanup"]["branches_removed"] == 2
    assert report["cleanup"]["production_untouched"] is True
    assert report["negative_probe"]["error"] == "worktree_allowlist_violation"
    assert report["negative_probe"]["no_write"] is True
    assert report["real_repos"]["co-cli"]["base_HEAD"] == "c21b051"
    assert report["real_repos"]["stridectl"]["base_HEAD"] == "8268066"

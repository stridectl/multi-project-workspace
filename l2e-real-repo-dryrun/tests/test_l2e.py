"""Static L2e configuration/report smoke tests. No live provider calls."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
L2E = ROOT / "l2e-real-repo-dryrun"
MANIFEST = L2E / "manifest.l2e.json"
WORKFLOW = L2E / "workflow" / "l2e.json"
REPORT = L2E / "L2E-REPORT.v2.json"


def test_l2e_manifest_is_dry_run_with_caps_and_real_repos() -> None:
    manifest = json.loads(MANIFEST.read_text())
    assert manifest["report_schema"] == "unified-workspace-run-report/v2-real"
    assert manifest["writes_disabled"] is True
    assert manifest["evaluation"]["live_provider"] is True
    assert "L2e-real-repo-dry-run" in manifest["evaluation"]["levels"]
    assert manifest["policy"]["spend"]["total_cap_usd"] == 0.5
    assert manifest["policy"]["spend"]["run_cap_usd"] == 0.15
    assert manifest["policy"]["spend"]["token_cap_total"] == 50000
    assert manifest["policy"]["spend"]["token_cap_run"] == 15000
    assert manifest["providers"]["openrouter"]["zero_auto_spawn"] is True
    assert manifest["providers"]["openrouter"]["keystore"]["read_only"] is True
    assert manifest["l2e"]["real_repos"]["co-cli"]["base_HEAD"] == "c21b051"
    assert manifest["l2e"]["real_repos"]["stridectl"]["base_HEAD"] == "8268066"
    assert manifest["l2e"]["real_repos"]["co-cli"]["disposable"] is True
    assert manifest["l2e"]["real_repos"]["stridectl"]["disposable"] is True


def test_l2e_workflow_is_dry_run_with_four_live_actions() -> None:
    workflow = json.loads(WORKFLOW.read_text())
    assert workflow["dry_run"] is True
    assert workflow["writes_disabled"] is True
    assert workflow["id"] == "l2e-real-repo-dryrun"
    live_actions = [s for s in workflow["steps"] if s["type"] in {"plan", "review"}]
    assert len(live_actions) == 4
    assert {s["repo"] for s in live_actions} == {"co-cli", "stridectl"}


def test_l2e_report_if_present_is_sanitized_and_cleaned() -> None:
    if not REPORT.exists():
        pytest.skip("L2e report not generated yet")
    report = json.loads(REPORT.read_text())
    assert report["schema"] == "unified-workspace-run-report/v2-real"
    assert report["real_provider"] is True
    assert report["level"] == "L2e-real-repo-dry-run"
    assert report["dry_run"] is True and report["writes_disabled"] is True
    assert report["execution"] == "succeeded" and report["verification"] == "passed"
    assert report["telemetry"]["calls"] == 4
    assert report["telemetry"]["http_status"] == 200
    assert report["worktree"]["changed_paths"] == []
    assert report["cleanup"]["disposable_worktrees_removed"] == 2
    assert report["cleanup"]["production_untouched"] is True
    assert report["real_repos"]["co-cli"]["base_HEAD"] == "c21b051"
    assert report["real_repos"]["stridectl"]["base_HEAD"] == "8268066"

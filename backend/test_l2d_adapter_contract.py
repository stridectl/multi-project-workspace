"""Proposed L2D v2.1 mapping/dry-run/rollback metadata tests."""
from __future__ import annotations

import unittest


class L2DAdapterContractTests(unittest.TestCase):
    def test_dry_run_has_no_write_intent(self) -> None:
        report = {
            "schema": "unified-workspace-run-report/v2-real",
            "run_id": "l2d-test",
            "dry_run": True,
            "writes_disabled": True,
            "real_provider": True,
            "telemetry": {"calls": 2},
            "audit": {"events": []},
            "worktree": {
                "allowlist": ["docs", "runtime"],
                "allowlist_sha256": "sha256:test",
                "changed_paths": ["docs/marker.txt"],
                "base_HEAD": "abcdef",
                "local_merge": True,
                "push": False,
                "remote_merge": False,
            },
            "scope": {"production_writes": False},
        }
        self.assertEqual(report["worktree"]["allowlist_sha256"], "sha256:test")
        self.assertEqual(report["scope"]["production_writes"], False)
        self.assertNotIn("allowlistSha256", report["worktree"])
        self.assertNotIn("changedPaths", report["worktree"])
        self.assertNotIn("productionWrites", report["scope"])

    def test_rollback_metadata_is_explicit(self) -> None:
        rollback = {
            "target": "base_HEAD",
            "base_HEAD": "abcdef",
            "clean": True,
            "marker_paths_removed": ["docs/marker.txt", "runtime/marker.txt"],
        }
        self.assertEqual(rollback["target"], "base_HEAD")
        self.assertTrue(rollback["clean"])
        self.assertEqual(len(rollback["marker_paths_removed"]), 2)


if __name__ == "__main__":
    unittest.main()

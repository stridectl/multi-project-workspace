import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from simulator.harness import ContractError, run_workflow  # noqa: E402

MANIFEST = ROOT / "manifest.json"
WORKFLOW = ROOT / "workflow" / "pilot.json"


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def commit_count(repo: Path) -> int:
    return int(git(repo, "rev-list", "--count", "HEAD"))


class PrototypeTests(unittest.TestCase):
    def run_case(self, fault: str = "none", run_id: str = "r1"):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        run_dir = Path(td.name) / "run"
        report = run_workflow(MANIFEST, WORKFLOW, run_dir, fault=fault, run_id=run_id)
        return report, run_dir

    def test_happy_path_l1(self):
        report, run_dir = self.run_case()
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "completed")
        self.assertEqual(len(report["steps"]), 7)
        repo = run_dir / "repos" / "alpha"
        self.assertEqual(git(repo, "show", "HEAD:docs/marker.txt"), "unified-workspace")
        self.assertFalse(report.get("error"))

    def test_idempotent_rerun(self):
        first, run_dir = self.run_case(run_id="idem")
        self.assertEqual(first["execution"], "succeeded")
        before = commit_count(run_dir / "repos" / "alpha")
        second = run_workflow(MANIFEST, WORKFLOW, run_dir, fault="none", run_id="idem")
        self.assertEqual(second["execution"], "succeeded")
        self.assertEqual(commit_count(run_dir / "repos" / "alpha"), before)
        implement = next(step for step in second["steps"] if step["id"] == "implement")
        self.assertTrue(implement["result"]["idempotent_replay"])

    def test_fault_injection(self):
        cases = {
            "missing_dependency": ("blocked", 1),
            "lease_conflict": ("blocked", 1),
            "kill_switch": ("blocked", 1),
            "review_reject": ("failed", 1),
            "partial_failure": ("failed", 1),
            "test_fail": ("failed", None),
        }
        for fault, (expected_execution, expected_main_count) in cases.items():
            with self.subTest(fault=fault):
                report, run_dir = self.run_case(fault=fault)
                self.assertEqual(report["execution"], expected_execution)
                repo = run_dir / "repos" / "alpha"
                if expected_main_count is not None:
                    self.assertEqual(commit_count(repo), expected_main_count)

                if fault == "kill_switch":
                    self.assertFalse((run_dir / "repos" / "alpha-prototype-implement").exists())
                if fault == "review_reject":
                    self.assertTrue(report.get("partial"))
                    implement = next(step for step in report["steps"] if step["id"] == "implement")
                    self.assertTrue(implement["result"]["commit"])
                    self.assertEqual(commit_count(repo), 1)
                if fault == "partial_failure":
                    self.assertTrue(report.get("partial"))
                    worktree = Path(report["partial"]["worktree"])
                    self.assertTrue(worktree.exists())
                    self.assertTrue((worktree / "docs" / "marker.txt").exists())
                    self.assertNotEqual(git(worktree, "status", "--porcelain"), "")
                    self.assertEqual(commit_count(repo), 1)
                if fault == "test_fail":
                    self.assertTrue((repo / "docs" / "marker.txt").exists())
                    self.assertGreater(commit_count(repo), 1)
                    self.assertEqual(report["verification"], "failed")

    def test_invalid_contracts(self):
        manifest = json.loads(MANIFEST.read_text())
        manifest["repositories"].append(dict(manifest["repositories"][0]))
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "manifest.json"
            bad.write_text(json.dumps(manifest))
            with self.assertRaises(ContractError):
                run_workflow(bad, WORKFLOW, Path(td) / "run")

        manifest2 = json.loads(MANIFEST.read_text())
        manifest2["repositories"][0]["path_hint"] = "/tmp/absolute"
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "manifest.json"
            bad.write_text(json.dumps(manifest2))
            with self.assertRaises(ContractError):
                run_workflow(bad, WORKFLOW, Path(td) / "run")

        workflow = json.loads(WORKFLOW.read_text())
        workflow["steps"][0]["depends_on"] = ["handoff"]
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "workflow.json"
            bad.write_text(json.dumps(workflow))
            with self.assertRaises(ContractError):
                run_workflow(MANIFEST, bad, Path(td) / "run")

    def test_portability_copied_tree_temp_home(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "prototype"
            shutil.copytree(
                ROOT,
                root,
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".pytest_cache"),
            )
            home = Path(td) / "home"
            home.mkdir()
            run = Path(td) / "run"
            env = os.environ.copy()
            env["HOME"] = str(home)
            env.pop("PYTHONPATH", None)
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "simulator.harness",
                    "--manifest",
                    "manifest.json",
                    "--workflow",
                    "workflow/pilot.json",
                    "--run-dir",
                    str(run),
                    "--run-id",
                    "portability",
                ],
                cwd=str(root),
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            report = json.loads((run / "run-report.json").read_text())
            self.assertEqual(report["execution"], "succeeded")


if __name__ == "__main__":
    unittest.main()

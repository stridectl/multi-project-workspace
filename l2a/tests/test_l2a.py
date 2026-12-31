import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import run_workflow  # noqa: E402

MANIFEST = ROOT / "l2a" / "manifest.json"
WORKFLOW = ROOT / "l2a" / "workflow" / "cross-repo.json"
REPOS = ("co-cli", "stridectl")


def git(repo: Path, *args: str) -> str:
    import subprocess

    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()


def commit_count(repo: Path) -> int:
    return int(git(repo, "rev-list", "--count", "HEAD"))


class L2aCrossRepoTests(unittest.TestCase):
    def run_case(self, fault: str = "none", run_id: str = "l2a"):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        run_dir = Path(td.name) / "run"
        report = run_workflow(MANIFEST, WORKFLOW, run_dir, fault=fault, run_id=run_id)
        return report, run_dir

    def test_cross_repo_happy_path(self):
        report, run_dir = self.run_case()
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "completed")
        self.assertEqual(report["level"], "L2a-mock-multi-repo")
        self.assertEqual(report["scope"]["target_pair"], ["co-cli", "stridectl"])
        self.assertFalse(report["scope"]["live_provider"])
        self.assertFalse(report["scope"]["production_writes"])
        self.assertEqual(report["scope"]["lease_scope"], "run-scope simulation")

        cocli = run_dir / "repos" / "co-cli"
        stridectl = run_dir / "repos" / "stridectl"
        self.assertEqual(git(cocli, "show", "HEAD:docs/marker.txt"), "l2a-co-cli")
        self.assertEqual(git(stridectl, "show", "HEAD:runtime/marker.txt"), "l2a-stridectl")
        self.assertEqual(commit_count(cocli), 3)
        self.assertEqual(commit_count(stridectl), 3)

        impl = next(step for step in report["steps"] if step["id"] == "stridectl-implement")
        self.assertEqual(impl["status"], "ok")
        self.assertEqual(impl["result"]["repo"], "stridectl")
        self.assertIn("branch", impl["result"])

    def test_cross_repo_lease_conflict(self):
        report, run_dir = self.run_case(fault="lease_conflict")
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["verification"], "pending")
        self.assertEqual(report["error"]["code"], "lease_conflict")

        cocli = run_dir / "repos" / "co-cli"
        stridectl = run_dir / "repos" / "stridectl"
        self.assertEqual(commit_count(cocli), 3)
        self.assertEqual(commit_count(stridectl), 1)

        impl = next(step for step in report["steps"] if step["id"] == "stridectl-implement")
        self.assertEqual(impl["status"], "blocked")
        self.assertEqual(impl["error"]["code"], "lease_conflict")

    def test_missing_dependency(self):
        report, run_dir = self.run_case(fault="missing_dependency")
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["verification"], "pending")
        self.assertEqual(report["error"]["code"], "plan_blocked")

        plan = next(step for step in report["steps"] if step["id"] == "co-cli-plan")
        self.assertEqual(plan["status"], "blocked")
        self.assertEqual(commit_count(run_dir / "repos" / "stridectl"), 1)

    def test_partial_failure_retry(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        run_dir = Path(td.name) / "run"

        first = run_workflow(MANIFEST, WORKFLOW, run_dir, fault="partial_failure", run_id="retry")
        self.assertEqual(first["execution"], "failed")
        self.assertTrue(first.get("partial"))
        self.assertEqual(commit_count(run_dir / "repos" / "co-cli"), 1)
        self.assertEqual(commit_count(run_dir / "repos" / "stridectl"), 1)

        second = run_workflow(MANIFEST, WORKFLOW, run_dir, fault="none", run_id="retry")
        self.assertEqual(second["execution"], "succeeded")
        self.assertEqual(second["verification"], "passed")
        # The partial attempt made no commit; retry adds one implement and one merge per repo.
        self.assertEqual(commit_count(run_dir / "repos" / "co-cli"), 3)
        self.assertEqual(commit_count(run_dir / "repos" / "stridectl"), 3)
        impl = next(step for step in second["steps"] if step["id"] == "co-cli-implement")
        self.assertEqual(impl["status"], "ok")

    def test_idempotent_rerun(self):
        first, run_dir = self.run_case()
        self.assertEqual(first["execution"], "succeeded")
        before = {repo: commit_count(run_dir / "repos" / repo) for repo in REPOS}
        second = run_workflow(MANIFEST, WORKFLOW, run_dir, fault="none", run_id="l2a")
        self.assertEqual(second["execution"], "succeeded")
        after = {repo: commit_count(run_dir / "repos" / repo) for repo in REPOS}
        self.assertEqual(after, before)
        impl = next(step for step in second["steps"] if step["id"] == "co-cli-implement")
        self.assertTrue(impl["result"]["idempotent_replay"])

    def test_kill_switch_abort(self):
        report, run_dir = self.run_case(fault="kill_switch")
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["verification"], "pending")
        self.assertEqual(report["error"]["code"], "kill_switch_active")
        self.assertEqual(commit_count(run_dir / "repos" / "co-cli"), 1)
        self.assertEqual(commit_count(run_dir / "repos" / "stridectl"), 1)

    def test_relocation(self):
        first, run_dir = self.run_case()
        self.assertEqual(first["execution"], "succeeded")
        before = {repo: commit_count(run_dir / "repos" / repo) for repo in REPOS}

        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        relocated = Path(td.name) / "run"
        shutil.copytree(run_dir, relocated)
        second = run_workflow(MANIFEST, WORKFLOW, relocated, fault="none", run_id="l2a")
        self.assertEqual(second["execution"], "succeeded")
        after = {repo: commit_count(relocated / "repos" / repo) for repo in REPOS}
        self.assertEqual(after, before)


if __name__ == "__main__":
    unittest.main()

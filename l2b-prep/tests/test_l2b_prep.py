import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import jsonschema

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import FakeRepo, LeaseStore, run_workflow  # noqa: E402
from simulator import l2b_gates  # noqa: E402

MANIFEST = ROOT / "l2b-prep" / "manifest.json"
WORKFLOW = ROOT / "l2b-prep" / "workflow" / "cross-repo.json"
DRY_WORKFLOW = ROOT / "l2b-prep" / "workflow" / "dry-run.json"
MANIFEST_SCHEMA = ROOT / "prototype" / "schema" / "manifest.schema.json"
WORKFLOW_SCHEMA = ROOT / "prototype" / "schema" / "workflow.schema.json"
REPORT_SCHEMA_V2 = ROOT / "prototype" / "schema" / "run-report.schema.v2.json"


def load_json(path: Path):
    return json.loads(path.read_text())


def commit_count(run_dir: Path, repo: str) -> int:
    result = subprocess.run(
        ["git", "-C", str(run_dir / "repos" / repo), "rev-list", "--count", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    )
    return int(result.stdout.strip())


def clean_status(run_dir: Path, repo: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(run_dir / "repos" / repo), "status", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


class L2bPrepTests(unittest.TestCase):
    def run_case(self, manifest_obj, workflow_obj, dry=False, run_id="l2b-prep-test"):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        manifest_path = root / "manifest.json"
        workflow_path = root / "workflow.json"
        run_dir = root / "run"
        manifest_path.write_text(json.dumps(manifest_obj, indent=2))
        workflow = copy.deepcopy(workflow_obj)
        if dry:
            workflow["dry_run"] = True
        workflow_path.write_text(json.dumps(workflow, indent=2))
        report = run_workflow(manifest_path, workflow_path, run_dir, run_id=run_id)
        return report, run_dir

    def test_manifest_workflow_and_report_schemas(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)
        jsonschema.validate(manifest, load_json(MANIFEST_SCHEMA))
        jsonschema.validate(workflow, load_json(WORKFLOW_SCHEMA))
        self.assertIn("L2b-prep-schema-gates", manifest["evaluation"]["levels"])
        self.assertEqual(manifest["report_schema"], "unified-workspace-run-report/v2")

    def test_happy_path_report_v2_and_lease_worktree_evidence(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)
        report, run_dir = self.run_case(manifest, workflow)
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "completed")
        self.assertEqual(report["schema"], "unified-workspace-run-report/v2")
        jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))
        self.assertEqual(report["policy_version"], "L2b-prep/1")
        self.assertFalse(report["authorization"]["grants_execution_authority"])
        self.assertEqual(report["lease"]["scope"], "run-scope simulation")
        self.assertIn("docs", report["lease"]["permitted_write_roots"])
        self.assertEqual(report["worktree"]["commit_push_merge"], "separate")
        self.assertFalse(report["worktree"]["push"])
        self.assertFalse(report["worktree"]["remote_merge"])
        self.assertTrue(report["worktree"]["local_merge"])
        self.assertEqual(report["telemetry"]["tokens"], 0)
        self.assertEqual(report["telemetry"]["usd"], 0.0)
        self.assertTrue(report["telemetry"]["zero_auto_spawn"])
        self.assertFalse(report["telemetry"]["billing_allowed"])
        self.assertEqual(report["telemetry"]["calls"], 4)
        self.assertGreater(report["audit"]["event_count"], 0)
        self.assertTrue(report["rollback"]["enabled"])
        self.assertTrue(report["demotion"]["enabled"])
        self.assertTrue(report["evidence_refs"])
        self.assertEqual(commit_count(run_dir, "co-cli"), 3)
        self.assertEqual(commit_count(run_dir, "stridectl"), 3)
        self.assertEqual(clean_status(run_dir, "co-cli"), "")
        self.assertEqual(clean_status(run_dir, "stridectl"), "")

    def test_dry_run_no_write_and_audit(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(DRY_WORKFLOW)
        report, run_dir = self.run_case(manifest, workflow, dry=True)
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "dry_run")
        self.assertTrue(report["dry_run"])
        self.assertTrue(report["writes_disabled"])
        jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))
        self.assertEqual(commit_count(run_dir, "co-cli"), 1)
        self.assertEqual(commit_count(run_dir, "stridectl"), 1)
        self.assertEqual(clean_status(run_dir, "co-cli"), "")
        self.assertEqual(clean_status(run_dir, "stridectl"), "")
        events = [event["event"] for event in report["audit"]["events"]]
        self.assertIn("dry_run_implement", events)
        self.assertIn("dry_run_integrate", events)
        self.assertIn("provider_budget_check", events)
        self.assertGreater(report["audit"]["event_count"], 0)

    def test_low_spend_cap_blocks_before_write(self):
        manifest = load_json(MANIFEST)
        manifest["providers"]["mock"]["cost_usd_per_call"] = 0.01
        manifest["providers"]["mock"]["billing_allowed"] = True
        manifest["policy"]["spend"]["billing_allowed"] = True
        manifest["policy"]["spend"]["run_cap_usd"] = 0.005
        manifest["policy"]["spend"]["total_cap_usd"] = 0.005
        workflow = load_json(WORKFLOW)
        report, run_dir = self.run_case(manifest, workflow, dry=True)
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["error"]["code"], "spend_cap_exceeded")
        self.assertTrue(report["dry_run"])
        self.assertTrue(report["writes_disabled"])
        self.assertEqual(commit_count(run_dir, "co-cli"), 1)
        self.assertEqual(commit_count(run_dir, "stridectl"), 1)
        events = [event["event"] for event in report["audit"]["events"]]
        self.assertIn("provider_budget_check", events)
        check = next(event for event in report["audit"]["events"] if event["event"] == "provider_budget_check")
        self.assertEqual(check["projected_usd"], 0.01)
        self.assertEqual(check["caps"]["run_cap_usd"], 0.005)
        jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))

    def test_lease_expiry_blocks_write(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)
        step = next(step for step in workflow["steps"] if step["id"] == "co-cli-implement")
        step["lease"]["expires_s"] = 0
        report, run_dir = self.run_case(manifest, workflow)
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["error"]["code"], "lease_expired")
        self.assertEqual(commit_count(run_dir, "co-cli"), 1)
        self.assertEqual(commit_count(run_dir, "stridectl"), 1)
        jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))

    def test_write_root_and_approval_and_console_fail_closed(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)

        write_root_workflow = copy.deepcopy(workflow)
        write_root_workflow["steps"][2]["change"]["path"] = "README.md"
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, write_root_workflow)
        self.assertEqual(ctx.exception.code, "write_root_violation")

        approval_workflow = copy.deepcopy(workflow)
        approval_workflow["steps"][2]["approval"]["approved"] = False
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, approval_workflow)
        self.assertEqual(ctx.exception.code, "approval_required")

        console_workflow = copy.deepcopy(workflow)
        console_workflow["steps"][2]["console"]["action"] = "delete"
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, console_workflow)
        self.assertEqual(ctx.exception.code, "console_action_denied")

    def test_worktree_allowlist_violation_blocks_integration(self):
        manifest = load_json(MANIFEST)
        manifest["policy"]["worktree"]["allowlist"] = ["runtime"]
        manifest["policy"]["worktree"]["allowlist_sha256"] = l2b_gates._sha256_json(["runtime"])
        workflow = load_json(WORKFLOW)
        report, run_dir = self.run_case(manifest, workflow)
        self.assertEqual(report["execution"], "blocked")
        self.assertEqual(report["error"]["code"], "worktree_allowlist_violation")
        self.assertEqual(commit_count(run_dir, "co-cli"), 1)
        self.assertEqual(commit_count(run_dir, "stridectl"), 1)
        jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))

    def test_runtime_and_zero_auto_spawn_preflight(self):
        manifest = load_json(MANIFEST)
        manifest["policy"]["runtime"]["profiles"] = []
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, load_json(WORKFLOW))
        self.assertEqual(ctx.exception.code, "invalid_contract")

        manifest = load_json(MANIFEST)
        manifest["providers"]["mock"]["zero_auto_spawn"] = False
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, load_json(WORKFLOW))
        self.assertEqual(ctx.exception.code, "invalid_contract")

        manifest = load_json(MANIFEST)
        manifest["providers"]["mock"].pop("keystore")
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, load_json(WORKFLOW))
        self.assertEqual(ctx.exception.code, "invalid_contract")

    def test_case_task_authority_false_guard(self):
        manifest = load_json(MANIFEST)
        manifest["policy"]["case"]["grants_execution_authority"] = True
        with self.assertRaises(l2b_gates.GateError) as ctx:
            self.run_case(manifest, load_json(WORKFLOW))
        self.assertEqual(ctx.exception.code, "invalid_contract")

    def test_base_head_pin_rejects_stale_lease(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)
        preflight = l2b_gates.preflight_l2b_prep(manifest, workflow)
        step = next(step for step in workflow["steps"] if step["id"] == "co-cli-implement")
        spec = copy.deepcopy(manifest["policy"]["lease"])
        spec.update(step["lease"])
        spec["allowlist_sha256"] = l2b_gates._sha256_json(spec["allowlist"])
        spec["authorization_ref"] = manifest["policy"]["authorization"]["authorization_ref"]
        spec["fencing_generation"] = 1
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            leases = LeaseStore(root, manifest)
            repo = FakeRepo(root / "repos", "co-cli", manifest["simulation"]["repos"]["co-cli"]["initial_files"])
            leases.acquire("co-cli", "lease-test", spec, base_head=repo.head())
            lease_path = leases.dir / "co-cli.lease"
            lease = json.loads(lease_path.read_text())
            lease["base_head"] = "0" * 40
            lease_path.write_text(json.dumps(lease, indent=2))
            ctx = SimpleNamespace(
                manifest=manifest,
                preflight=preflight,
                leases=leases,
                run_id="lease-test",
                audit_event=lambda **kwargs: None,
            )
            with self.assertRaises(l2b_gates.GateError) as ctx_error:
                l2b_gates.acquire_and_check_lease(ctx, "co-cli", step, "docs/marker.txt", repo)
            self.assertEqual(ctx_error.exception.code, "base_head_mismatch")

    def test_report_v2_rejects_missing_telemetry(self):
        manifest = load_json(MANIFEST)
        workflow = load_json(WORKFLOW)
        report, _ = self.run_case(manifest, workflow)
        self.assertEqual(report["execution"], "succeeded")
        del report["telemetry"]
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(report, load_json(REPORT_SCHEMA_V2))


if __name__ == "__main__":
    unittest.main()

"""L2c isolated synthetic worktree write gates.

Verifies: happy-path writes/commits in docs/runtime, out-of-allowlist
rejection with worktree_allowlist_violation, and rollback-to-base_HEAD.
The happy/negative paths use a local OpenRouter-compatible stub; the real
run uses the provisioned keystore and is reported separately.
"""

from __future__ import annotations

import copy
import json
import os
import stat
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import FakeRepo, run_workflow  # noqa: E402
from simulator.l2b_gates import GateError  # noqa: E402
from simulator.l2b_live_gates import preflight_l2b_live  # noqa: E402
from simulator.l2b_gates import check_worktree_integration  # noqa: E402


class _StubHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/chat/completions":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        body = {
            "id": "stub-l2c",
            "object": "chat.completion",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
        }
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, format: str, *args: object) -> None:
        return


class _FakeRepo:
    def __init__(self, root: Path, base: str) -> None:
        self.root = root
        self._base = base

    def head(self) -> str:
        return self._base

    def _git(self, *args: str, check: bool = True, cwd: Path | None = None):
        p = subprocess.run(["git", "-C", str(cwd or self.root), *args], capture_output=True, text=True)
        if check and p.returncode != 0:
            raise RuntimeError(p.stderr.strip() or p.stdout.strip())
        return p


class L2cTests(unittest.TestCase):
    def setUp(self) -> None:
        self.manifest = json.loads((ROOT / "l2c-isolated-writes" / "manifest.l2c.json").read_text())
        self.workflow = json.loads((ROOT / "l2c-isolated-writes" / "workflow" / "l2c.json").read_text())
        self.tmp = Path(self.tmp_path())
        self.keystore = self.tmp / "keys.json"
        self.keystore.write_text(json.dumps({"openrouter": "test-key"}) + "\n")
        os.chmod(self.keystore, 0o600)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)

    def tmp_path(self) -> str:
        import tempfile

        return tempfile.mkdtemp(prefix="l2c-test-")

    def _manifest(self, keystore: Path, base_url: str | None = None) -> dict:
        manifest = copy.deepcopy(self.manifest)
        manifest["providers"]["openrouter"]["keystore"]["path"] = str(keystore)
        manifest["providers"]["openrouter"]["keystore"]["key_id"] = "openrouter"
        if base_url:
            manifest["providers"]["openrouter"]["base_url"] = base_url
        manifest["policy"]["runtime"]["keystore"]["path_hint"] = str(keystore)
        manifest["policy"]["runtime"]["keystore"]["authorized"] = True
        return manifest

    def _run(self, run_dir: Path, manifest: dict, workflow: dict, run_id: str) -> dict:
        manifest_path = run_dir / "manifest.json"
        workflow_path = run_dir / "workflow.json"
        run_dir.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        workflow_path.write_text(json.dumps(workflow, indent=2) + "\n")
        return run_workflow(manifest_path, workflow_path, run_dir, run_id=run_id)

    def test_happy_path_fenced_write_and_report(self) -> None:
        manifest = self._manifest(self.keystore, f"http://127.0.0.1:{self.server.server_port}")
        run_dir = self.tmp / "run-happy"
        report = self._run(run_dir, manifest, self.workflow, "l2c-happy")
        self.assertEqual(report["schema"], "unified-workspace-run-report/v2-real")
        self.assertEqual(report["real_provider"], True)
        self.assertEqual(report["level"], "L2c-isolated-writes")
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "open")
        self.assertFalse(report["dry_run"])
        self.assertFalse(report["writes_disabled"])
        self.assertTrue(report["synthetic_worktrees"])
        self.assertEqual(report["provider"]["provider"], "openrouter")
        self.assertEqual(report["provider"]["model"], "openrouter/free")
        self.assertEqual(report["telemetry"]["calls"], 4)
        self.assertEqual(report["telemetry"]["prompt_tokens"], 44)
        self.assertEqual(report["telemetry"]["completion_tokens"], 28)
        self.assertEqual(report["telemetry"]["total_tokens"], 72)
        self.assertEqual(report["telemetry"]["http_status"], 200)
        self.assertEqual(
            len([event for event in report["audit"]["events"] if event["event"] == "provider_call"]),
            4,
        )
        worktree = report["worktree"]
        self.assertEqual(worktree["isolation"], "isolated-synthetic")
        self.assertEqual(worktree["allowlist"], ["docs", "runtime"])
        self.assertEqual(
            sorted(worktree["changed_paths"]),
            ["docs/marker.txt", "runtime/marker.txt"],
        )
        self.assertEqual(worktree["before_status"], "clean")
        self.assertEqual(worktree["after_status"], "clean")
        self.assertTrue(worktree["local_merge"])
        self.assertFalse(worktree["push"])
        self.assertFalse(worktree["remote_merge"])
        self.assertFalse(report["scope"]["production_writes"])

    def test_out_of_allowlist_write_is_blocked(self) -> None:
        manifest = self._manifest(self.keystore, f"http://127.0.0.1:{self.server.server_port}")
        preflight = preflight_l2b_live(manifest, self.workflow)
        repo = _FakeRepo(self.tmp / "repo", "abc123")
        ctx = type(
            "Ctx",
            (),
            {
                "manifest": manifest,
                "preflight": preflight,
                "run_id": "l2c-negative",
                "audit_path": self.tmp / ".audit" / "events.jsonl",
                "audit_events": [],
                "audit_event": lambda self, event, **data: self.audit_events.append(
                    {"event": event, **data}
                ),
            },
        )()
        step = {
            "id": "negative-integrate",
            "type": "integrate",
            "repo": "co-cli",
            "worktree": {
                "integration_authorization": {
                    "approved": True,
                    "approver": "operator",
                    "policy_version": "L2b-prep/1",
                    "authorization_ref": "L2b-prep/operator/2026-12-31",
                    "grant_id": "L2b-prep/operator/2026-12-31",
                },
                "evidence": "run-report.json + .audit/events.jsonl",
            },
        }
        implement_result = {
            "repo": "co-cli",
            "branch": "negative-branch",
            "base_head": "abc123",
            "before_status": "clean",
            "after_status": "clean",
            "changed_paths": ["outside/marker.txt"],
        }
        with self.assertRaises(GateError) as ctx_error:
            check_worktree_integration(ctx, "co-cli", step, "negative-branch", repo, implement_result)
        self.assertEqual(ctx_error.exception.code, "worktree_allowlist_violation")

    def test_rollback_to_base_HEAD(self) -> None:
        manifest = self._manifest(self.keystore, f"http://127.0.0.1:{self.server.server_port}")
        run_dir = self.tmp / "run-rollback"
        repos = run_dir / "repos"
        initial: dict[str, str] = {}
        for repo_id, spec in manifest["simulation"]["repos"].items():
            FakeRepo(repos, repo_id, spec["initial_files"])
            initial[repo_id] = subprocess.run(
                ["git", "-C", str(repos / repo_id), "rev-parse", "HEAD"],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
        report = self._run(run_dir, manifest, self.workflow, "l2c-rollback")
        self.assertEqual(report["execution"], "succeeded")
        for repo_id, base in initial.items():
            repo = repos / repo_id
            subprocess.run(["git", "-C", str(repo), "reset", "--hard", base], check=True)
            subprocess.run(["git", "-C", str(repo), "worktree", "prune"], check=True)
            status = subprocess.run(
                ["git", "-C", str(repo), "status", "--porcelain"], check=True, capture_output=True, text=True
            ).stdout
            self.assertEqual(status, "")
        self.assertFalse((repos / "co-cli" / "docs" / "marker.txt").exists())
        self.assertFalse((repos / "stridectl" / "runtime" / "marker.txt").exists())


if __name__ == "__main__":
    unittest.main()

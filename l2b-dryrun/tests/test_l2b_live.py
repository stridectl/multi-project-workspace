"""L2b live OpenRouter adapter/gate tests.

The happy path uses a local OpenRouter-compatible stub so the test is
deterministic and makes no external spend; the blocked path proves fail-closed
when the keystore key is absent.  Neither test writes target repos.
"""

from __future__ import annotations

import copy
import json
import os
import stat
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import run_workflow  # noqa: E402
from simulator.l2b_gates import GateError  # noqa: E402
from simulator.l2b_live_gates import build_blocked_live_report  # noqa: E402


class _StubHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/chat/completions":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        body = {
            "id": "stub-chatcmpl-1",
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


class L2bLiveTests(unittest.TestCase):
    def setUp(self) -> None:
        self.manifest = json.loads((ROOT / "l2b-dryrun" / "manifest.live.json").read_text())
        self.workflow = json.loads((ROOT / "l2b-dryrun" / "workflow" / "live.json").read_text())
        self.tmp = self.tmp_path()
        self.keystore = Path(self.tmp) / "keys.json"
        self.keystore.write_text(json.dumps({"openrouter": "test-key"}) + "\n")
        os.chmod(self.keystore, 0o600)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)

    def tmp_path(self) -> str:
        import tempfile

        return tempfile.mkdtemp(prefix="l2b-live-test-")

    def _live_manifest(self, keystore_path: Path, base_url: str | None = None) -> dict:
        manifest = copy.deepcopy(self.manifest)
        manifest["providers"]["openrouter"]["keystore"]["path"] = str(keystore_path)
        manifest["providers"]["openrouter"]["keystore"]["key_id"] = "openrouter"
        if base_url:
            manifest["providers"]["openrouter"]["base_url"] = base_url
        manifest["policy"]["runtime"]["keystore"]["path_hint"] = str(keystore_path)
        manifest["policy"]["runtime"]["keystore"]["authorized"] = True
        return manifest

    def test_live_happy_path_real_report_v2(self) -> None:
        manifest = self._live_manifest(self.keystore, f"http://127.0.0.1:{self.server.server_port}")
        manifest_path = Path(self.tmp) / "manifest.live.json"
        workflow_path = Path(self.tmp) / "workflow.live.json"
        run_dir = Path(self.tmp) / "run"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        workflow_path.write_text(json.dumps(self.workflow, indent=2) + "\n")
        report = run_workflow(manifest_path, workflow_path, run_dir, run_id="l2b-live-stub-test")
        self.assertEqual(report["schema"], "unified-workspace-run-report/v2-real")
        self.assertEqual(report["real_provider"], True)
        self.assertEqual(report["execution"], "succeeded")
        self.assertEqual(report["verification"], "passed")
        self.assertEqual(report["disposition"], "dry_run")
        self.assertEqual(report["provider"]["provider"], "openrouter")
        self.assertEqual(report["provider"]["model"], "openrouter/free")
        self.assertEqual(report["provider"]["provider_mode"], "live")
        self.assertTrue(report["provider"]["real"])
        self.assertTrue(report["dry_run"])
        self.assertTrue(report["writes_disabled"])
        self.assertEqual(report["telemetry"]["calls"], 4)
        self.assertEqual(len([event for event in report["audit"]["events"] if event["event"] == "provider_call"]), 4)
        self.assertEqual(report["telemetry"]["prompt_tokens"], 44)
        self.assertEqual(report["telemetry"]["completion_tokens"], 28)
        self.assertEqual(report["telemetry"]["total_tokens"], 72)
        self.assertEqual(report["telemetry"]["cost_usd"], 0.0)
        self.assertEqual(report["telemetry"]["usd"], 0.0)
        self.assertEqual(report["telemetry"]["http_status"], 200)
        self.assertGreater(report["telemetry"]["latency_ms"], 0)
        self.assertTrue(report["telemetry"]["keystore_read_only"])
        self.assertTrue(report["telemetry"]["keystore_key_present"])
        self.assertEqual(report["scope"]["live_provider"], True)
        self.assertFalse(report["worktree"]["push"])
        self.assertFalse(report["worktree"]["remote_merge"])
        self.assertTrue((run_dir / "run-report.json").exists())

    def test_live_blocked_missing_key_is_fail_closed(self) -> None:
        missing_keystore = Path(self.tmp) / "missing-keys.json"
        manifest = self._live_manifest(missing_keystore)
        manifest_path = Path(self.tmp) / "manifest.blocked.json"
        workflow_path = Path(self.tmp) / "workflow.blocked.json"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        workflow_path.write_text(json.dumps(self.workflow, indent=2) + "\n")
        run_dir = Path(self.tmp) / "run-blocked"
        with self.assertRaises(GateError) as ctx:
            run_workflow(manifest_path, workflow_path, run_dir, run_id="l2b-live-blocked-test")
        blocked = build_blocked_live_report(
            manifest,
            self.workflow,
            run_dir,
            "l2b-live-blocked-test",
            ctx.exception,
            manifest_path,
            workflow_path,
        )
        self.assertEqual(blocked["schema"], "unified-workspace-run-report/v2-real")
        self.assertEqual(blocked["execution"], "blocked")
        self.assertEqual(blocked["provider"]["provider_mode"], "blocked")
        self.assertFalse(blocked["provider"]["real"])
        self.assertEqual(blocked["telemetry"]["tokens"], 0)
        self.assertEqual(blocked["telemetry"]["usd"], 0.0)
        self.assertEqual(blocked["telemetry"]["calls"], 0)
        self.assertIsNone(blocked["telemetry"]["http_status"])
        self.assertEqual(blocked["audit"]["event_count"], 1)
        self.assertTrue(blocked["dry_run"])
        self.assertTrue(blocked["writes_disabled"])


if __name__ == "__main__":
    unittest.main()

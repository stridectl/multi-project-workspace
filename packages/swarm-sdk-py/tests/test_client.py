import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from swarm_sdk import SwarmClient, SwarmError, normalize_base_url


class _MockSwarmHandler(BaseHTTPRequestHandler):
    kill_switch = "clear"

    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/api/swarm/env":
            return self._send_json(200, {"ok": True, "schema": "swarm.env/v1", "data": {"SWARM_WINDOW_SEC": 300}})
        if self.path == "/api/swarm/status":
            return self._send_json(
                200,
                {"ok": True, "schema": "swarm.status/v1", "data": {"killSwitch": self.kill_switch, "workflows": 1}},
            )
        if self.path == "/api/swarm/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            frame = f"event: connected\ndata: {json.dumps({'killSwitch': self.kill_switch})}\n\n".encode("utf-8")
            self.wfile.write(frame)
            self.wfile.flush()
            return
        return self._send_json(404, {"ok": False, "schema": "swarm.api/v1", "error": {"code": "not_found"}})

    def do_POST(self):
        if self.path == "/api/swarm/stop":
            type(self).kill_switch = "ARMED"
            return self._send_json(200, {"ok": True, "schema": "swarm.killSwitch/v1", "data": {"killSwitch": "ARMED"}})
        if self.path == "/api/swarm/resume":
            type(self).kill_switch = "clear"
            return self._send_json(200, {"ok": True, "schema": "swarm.killSwitch/v1", "data": {"killSwitch": "clear"}})
        return self._send_json(404, {"ok": False, "schema": "swarm.api/v1", "error": {"code": "not_found"}})


class SwarmClientTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), _MockSwarmHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_normalize_base_url(self):
        self.assertEqual(normalize_base_url("http://127.0.0.1:4100"), "http://127.0.0.1:4100/api/swarm")
        self.assertEqual(normalize_base_url("http://127.0.0.1:4100/api/swarm/"), "http://127.0.0.1:4100/api/swarm")

    def test_http_endpoints_and_sse(self):
        client = SwarmClient(base_url=f"http://127.0.0.1:{self.port}", fallback_cli=False)
        env = client.env()
        self.assertTrue(env["ok"])
        self.assertEqual(env["data"]["SWARM_WINDOW_SEC"], 300)

        stopped = client.stop()
        self.assertEqual(stopped["data"]["killSwitch"], "ARMED")

        resumed = client.resume()
        self.assertEqual(resumed["data"]["killSwitch"], "clear")

        events = list(client.events(max_events=1))
        self.assertEqual(events[0][0], "connected")
        self.assertEqual(events[0][1]["killSwitch"], "clear")

    def test_unreachable_without_fallback_raises(self):
        client = SwarmClient(base_url="http://127.0.0.1:1", timeout=0.5, fallback_cli=False)
        with self.assertRaises(SwarmError):
            client.status()


if __name__ == "__main__":
    unittest.main()

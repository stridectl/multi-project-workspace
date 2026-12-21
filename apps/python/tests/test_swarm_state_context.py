import json
import os
import tempfile
import unittest
from pathlib import Path

from swarm_state_context import (
    DEFAULT_TTL_SECONDS,
    StateContextError,
    clear_cache,
    state_context,
    state_path,
)

VALID = {
    "schemaVersion": 1,
    "operation": "read-state",
    "root": "/state",
    "layout": "canonical",
    "generation": 2,
    "source": "unit-env",
    "aliasUsed": False,
    "provenance": {"systemd": True, "invocationId": "abc"},
    "diagnostics": [],
    "authority": {"state": "identified", "generation": 2, "operationId": None, "manifestDigest": None},
    "paths": {"queueActiveDir": "/state/active/queue/active"},
    "legacy": {"present": True, "queueRecords": 30},
    "canProceed": True,
    "requiredAction": None,
}


class StubSwarm:
    def __init__(self, payload=None, exit_code=0, raw=None):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.binary = base / "swarm"
        self.log = base / "calls.log"
        self.payload = json.dumps(VALID if payload is None else payload) if raw is None else raw
        self.exit_code = exit_code
        self.binary.write_text(
            "#!/bin/sh\n"
            'printf "%s\\n" "$*" >> "$CALL_LOG"\n'
            'case "$*" in\n'
            '  *--print*) printf "%s\\n" "/state/active/queue" ;;\n'
            '  *) printf "%s\\n" "$PAYLOAD" ;;\n'
            "esac\n"
            'exit "${STUB_EXIT:-0}"\n',
            encoding="utf-8",
        )
        self.binary.chmod(0o755)

    def env(self, **extra):
        return {
            "SWARM_BIN": str(self.binary),
            "CALL_LOG": str(self.log),
            "PAYLOAD": self.payload,
            "STUB_EXIT": str(self.exit_code),
            "HOME": self.temp.name,
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            **extra,
        }

    def calls(self):
        if not self.log.exists():
            return []
        return self.log.read_text(encoding="utf-8").splitlines()

    def cleanup(self):
        self.temp.cleanup()


class SwarmStateContextTests(unittest.TestCase):
    def setUp(self):
        clear_cache()
        self.stubs = []

    def tearDown(self):
        for stub in self.stubs:
            stub.cleanup()
        clear_cache()

    def stub(self, **kwargs):
        stub = StubSwarm(**kwargs)
        self.stubs.append(stub)
        return stub

    def test_valid_payload_exposes_fields(self):
        stub = self.stub()
        context = state_context(stub.env())
        self.assertEqual(context.root, "/state")
        self.assertEqual(context.layout, "canonical")
        self.assertEqual(context.generation, 2)
        self.assertEqual(context.authority_state, "identified")
        self.assertTrue(context.can_proceed)

    def test_read_state_is_cached(self):
        stub = self.stub()
        env = stub.env()
        state_context(env, now=10)
        state_context(env, now=11)
        self.assertEqual(len(stub.calls()), 1)

    def test_env_change_invalidates_cache(self):
        stub = self.stub()
        state_context(stub.env(), now=10)
        state_context(stub.env(SWARM_STATE_DIR="/other"), now=11)
        self.assertEqual(len(stub.calls()), 2)

    def test_any_swarm_env_change_invalidates_cache(self):
        stub = self.stub()
        state_context(stub.env(), now=10)
        state_context(stub.env(SWARM_KILL_SWITCH="1"), now=11)
        self.assertEqual(len(stub.calls()), 2)

    def test_refresh_bypasses_cache(self):
        stub = self.stub()
        env = stub.env()
        state_context(env, now=10)
        state_context(env, now=11, refresh=True)
        self.assertEqual(len(stub.calls()), 2)

    def test_ttl_expiry_refetches(self):
        stub = self.stub()
        env = stub.env()
        state_context(env, now=10)
        state_context(env, now=10 + DEFAULT_TTL_SECONDS + 1)
        self.assertEqual(len(stub.calls()), 2)

    def test_mutate_is_uncached_and_authorizes(self):
        stub = self.stub()
        env = stub.env()
        state_context(env, operation="mutate", now=10)
        state_context(env, operation="mutate", now=11)
        calls = stub.calls()
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertIn("--verify authorize", call)
            self.assertIn("--operation mutate", call)

    def test_nonzero_exit_raises(self):
        stub = self.stub(exit_code=3)
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_failed")

    def test_invalid_json_raises(self):
        stub = self.stub(raw="{")
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_invalid_json")

    def test_missing_field_raises(self):
        stub = self.stub(payload={"operation": "read-state"})
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_payload_missing")

    def test_unknown_path_field_raises(self):
        stub = self.stub()
        with self.assertRaises(StateContextError) as caught:
            state_path("missingField", stub.env())
        self.assertEqual(caught.exception.code, "state_context_field_unknown")

    def test_path_helper_returns_value(self):
        stub = self.stub()
        self.assertEqual(state_path("queueActiveDir", stub.env()), "/state/active/queue/active")

    def test_invalid_ttl_raises(self):
        stub = self.stub()
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env(SWARM_STATE_CONTEXT_TTL_SECONDS="bad"))
        self.assertEqual(caught.exception.code, "state_context_ttl_invalid")

    def test_invalid_operation_raises(self):
        stub = self.stub()
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env(), operation="write")
        self.assertEqual(caught.exception.code, "state_context_operation_invalid")

    def test_missing_schema_version_raises(self):
        payload = dict(VALID)
        del payload["schemaVersion"]
        stub = self.stub(payload=payload)
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_payload_missing")

    def test_wrong_schema_version_raises(self):
        stub = self.stub(payload={**VALID, "schemaVersion": 2})
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_schema_version_invalid")

    def test_unresolved_null_layout_and_generation_are_accepted(self):
        stub = self.stub(payload={**VALID, "layout": None, "generation": None})
        context = state_context(stub.env())
        self.assertIsNone(context.layout)
        self.assertIsNone(context.generation)

    def test_non_negative_generation_is_accepted(self):
        stub = self.stub(payload={**VALID, "generation": 3})
        self.assertEqual(state_context(stub.env()).generation, 3)

    def test_negative_generation_raises(self):
        stub = self.stub(payload={**VALID, "generation": -1})
        with self.assertRaises(StateContextError) as caught:
            state_context(stub.env())
        self.assertEqual(caught.exception.code, "state_context_generation_invalid")


if __name__ == "__main__":
    unittest.main()

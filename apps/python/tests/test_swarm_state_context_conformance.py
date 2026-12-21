"""Conformance cases mirroring swarm-core's state-context/v1 corpus.

The corpus lives in the swarm-core project; this file encodes the same cases
locally so multi-project-workspace validates the contract without a cross-repo
path dependency.

Expectations are the ones evidenced by this workspace's own producer
(scripts/swarm-state-context.mjs): layout/generation may be null for unresolved
states. Cases marked "known divergence" pin current behavior that differs from
the other validators; they are documented, not blessed.
"""

import unittest

from swarm_state_context import StateContextError, _validate

BASE = {
    "schemaVersion": 1,
    "operation": "read-state",
    "root": "/state",
    "layout": "canonical",
    "generation": 2,
    "source": "env",
    "aliasUsed": False,
    "provenance": {"systemd": False, "invocationId": None},
    "diagnostics": [],
    "authority": {"state": "identified", "generation": 2, "operationId": None, "manifestDigest": None},
    "paths": {"root": "/state", "queueDir": "/state/active/queue"},
    "legacy": {},
    "canProceed": True,
    "requiredAction": None,
}


def case(**overrides):
    return {**BASE, **overrides}


class StateContextConformanceTests(unittest.TestCase):
    def assert_accepted(self, payload):
        self.assertIs(_validate(payload), payload)

    def assert_rejected(self, payload, code):
        with self.assertRaises(StateContextError) as caught:
            _validate(payload)
        self.assertEqual(caught.exception.code, code)

    def test_valid_envelope(self):
        self.assert_accepted(case())

    def test_valid_generation_3(self):
        self.assert_accepted(case(
            generation=3,
            authority={"state": "verified", "generation": 3, "operationId": None, "manifestDigest": None},
        ))

    def test_unresolved_state_null_layout_and_generation(self):
        # The resolver emits these for unresolved states (swarm-state-context.mjs).
        self.assert_accepted(case(layout=None, generation=None))

    def test_missing_schema_version_rejected(self):
        payload = case()
        del payload["schemaVersion"]
        self.assert_rejected(payload, "state_context_payload_missing")

    def test_wrong_schema_version_rejected(self):
        self.assert_rejected(case(schemaVersion=2), "state_context_schema_version_invalid")

    def test_negative_generation_rejected(self):
        self.assert_rejected(case(generation=-1), "state_context_generation_invalid")

    def test_known_divergence_authority_state_not_enum_checked(self):
        # curl-ai-bridge / co-cli / agents reject unknown authority states.
        self.assert_accepted(case(authority={"state": "root"}))

    def test_known_divergence_diagnostic_severity_not_checked(self):
        # curl-ai-bridge / co-cli / agents validate diagnostic severities.
        self.assert_accepted(case(diagnostics=[{"severity": "fatal"}]))


if __name__ == "__main__":
    unittest.main()

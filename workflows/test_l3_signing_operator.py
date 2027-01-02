import importlib.util
import io
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).with_name("l3-signing-operator.py")
SPEC = importlib.util.spec_from_file_location("l3_signing_operator", MODULE_PATH)
operator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(operator)


class OperatorValidationTests(unittest.TestCase):
    def test_health_identity_is_required(self):
        valid = {
            "ok": True,
            "service": "l3-signing-api/1",
            "l3Execution": "not-authorized-by-this-api",
            "documents": [],
        }
        operator.validate_health(valid)
        with self.assertRaises(RuntimeError):
            operator.validate_health({**valid, "service": "another-service"})

    def test_health_document_hashes_must_match_checkout(self):
        expected = {
            "ratification-checklist": "a" * 64,
            "l3-authorization-packet": "b" * 64,
        }
        documents = [
            {"id": document_id, "sha256": digest}
            for document_id, digest in expected.items()
        ]
        valid = {
            "ok": True,
            "service": "l3-signing-api/1",
            "l3Execution": "not-authorized-by-this-api",
            "documents": documents,
        }
        operator.validate_health(valid, expected)
        with self.assertRaises(RuntimeError):
            operator.validate_health(
                {
                    **valid,
                    "documents": [
                        {**documents[0], "sha256": "c" * 64},
                        documents[1],
                    ],
                },
                expected,
            )

    def test_child_environment_pins_checkout_documents(self):
        with patch.dict(os.environ, {"L3_SIGNING_DOCUMENTS_DIR": "/alternate"}):
            env = operator.build_signing_env(
                Path("/checkout"), Path("/records"), "token", 8787
            )
        self.assertEqual(
            env["L3_SIGNING_DOCUMENTS_DIR"],
            str(Path("/checkout/docs/governance")),
        )

    def test_receipt_response_must_match_request_and_schema(self):
        request = {
            "action": "ratify",
            "document": "ratification-checklist",
            "quotaDecision": "hold",
            "quotaLookupAuthorized": False,
        }
        receipt = {
            "receiptId": "a" * 64,
            "receiptHash": "a" * 64,
            "documentSha256": "b" * 64,
            "action": "ratify",
            "documentId": "ratification-checklist",
            "quotaDecision": "hold",
            "quotaLookupAuthorized": False,
            "scopeApproved": True,
            "ceilingsApproved": True,
            "l3Execution": "not-authorized-by-this-api",
            "approvalEvidence": False,
            "receiptSemantics": "policy-ratification-only",
            "prevReceiptHash": "genesis",
        }
        operator.validate_receipt_response({"ok": True, "receipt": receipt}, request)
        with self.assertRaises(RuntimeError):
            operator.validate_receipt_response({"ok": True, "receipt": {"unexpected": True}}, request)
        with self.assertRaises(RuntimeError):
            operator.validate_receipt_response(
                {"ok": True, "receipt": {**receipt, "receiptHash": "c" * 64}}, request
            )
        with self.assertRaises(RuntimeError):
            operator.validate_receipt_response(
                {"ok": True, "receipt": {**receipt, "quotaDecision": "authorized-readonly"}}, request
            )

    def test_ratification_requires_explicit_approval_and_amendments(self):
        base = [
            sys.executable,
            str(MODULE_PATH),
            "--operator", "Test Operator",
            "--role", "L3 Operator",
            "--ratification-signature", "typed ratification",
            "--authorization-signature", "typed authorization",
            "--authorization-id", "L3-TEST-001",
            "--scope", "test scope",
            "--budget", "test budget",
        ]
        missing = subprocess.run(base, capture_output=True, text=True)
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("--scope-approved", missing.stderr)

        blank = subprocess.run(
            base + ["--scope-approved", "--ceilings-approved", "--amendments", " "],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(blank.returncode, 0)
        self.assertIn("non-empty", blank.stderr)

    def test_listening_url_comes_from_child_log(self):
        log = io.StringIO("L3 signing API listening on http://127.0.0.1:9123\n")
        self.assertEqual(operator.listening_base_url(log), "http://127.0.0.1:9123")
        self.assertIsNone(operator.listening_base_url(io.StringIO("not ready\n")))


if __name__ == "__main__":
    unittest.main()

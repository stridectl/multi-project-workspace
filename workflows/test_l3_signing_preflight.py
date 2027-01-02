import importlib.util
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("l3-signing-preflight.py")
SPEC = importlib.util.spec_from_file_location("l3_signing_preflight", MODULE_PATH)
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)


class ContractHashTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.contract = root / "L3-GOVERNANCE-CONTRACT.md"
        self.checklist = root / "RATIFICATION-CHECKLIST.md"

    def tearDown(self):
        self.temp.cleanup()

    def write_checklist(self, reference):
        self.checklist.write_text(
            f"**Reference:** `L3-GOVERNANCE-CONTRACT.md`, sha256 `{reference}`\n",
            encoding="utf-8",
        )

    def test_matching_contract_hash_is_accepted(self):
        self.contract.write_text("ratify the candidate hourly\n", encoding="utf-8")
        self.write_checklist(preflight.sha256(self.contract))
        self.assertIsNone(preflight.contract_hash_error(self.contract, self.checklist))

    def test_changed_contract_is_rejected_despite_known_phrase(self):
        self.contract.write_text("ratify the candidate hourly\noriginal\n", encoding="utf-8")
        original_hash = preflight.sha256(self.contract)
        self.contract.write_text("ratify the candidate hourly\nchanged\n", encoding="utf-8")
        self.write_checklist(original_hash)

        error = preflight.contract_hash_error(self.contract, self.checklist)
        self.assertIsNotNone(error)
        self.assertIn("mismatch", error)
        self.assertIn(preflight.sha256(self.contract), error)

    def test_missing_contract_reference_fails_closed(self):
        self.contract.write_text("ratify the candidate hourly\n", encoding="utf-8")
        self.checklist.write_text("**Reference:** no hash supplied\n", encoding="utf-8")
        error = preflight.contract_hash_error(self.contract, self.checklist)
        self.assertIsNotNone(error)
        self.assertIn("no readable contract sha256", error)


if __name__ == "__main__":
    unittest.main()

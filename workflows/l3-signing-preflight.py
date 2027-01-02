#!/usr/bin/env python3
"""Read-only preflight for the portable L3 signing workflow.

Checks required files, tool availability, document hashes, optional BYOK
keystore presence/mode, and the signing API test suite. It does not sign,
execute L3, or read secret values.
"""

import hashlib
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / "workflows"
DOCS = ROOT / "docs" / "governance"

DOCUMENTS = [
    DOCS / "RATIFICATION-CHECKLIST.md",
    DOCS / "L3-AUTHORIZATION-PACKET.md",
    DOCS / "L3-GOVERNANCE-CONTRACT.md",
]

REQUIRED = [
    WORKFLOWS / "l3-signing-api.mjs",
    WORKFLOWS / "l3-signing-api.test.mjs",
    WORKFLOWS / "l3-signing-operator.py",
    WORKFLOWS / "l3-signing-preflight.json",
    *DOCUMENTS,
]


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def contract_hash_error(contract, checklist):
    """Return a fail-closed error when the checklist does not bind this contract."""
    if not contract.is_file() or not checklist.is_file():
        return None
    match = re.search(
        r"\*\*Reference:\*\*[^\n]*?sha256\s+`([0-9a-fA-F]{64})`",
        checklist.read_text(encoding="utf-8", errors="replace"),
    )
    if not match:
        return "ratification checklist has no readable contract sha256 reference"
    expected = match.group(1).lower()
    actual = sha256(contract)
    if actual != expected:
        return f"contract sha256 mismatch: checklist references {expected}, actual {actual}"
    return None


def main():
    errors = []
    warnings = []

    for path in REQUIRED:
        if not path.is_file() or path.stat().st_size == 0:
            errors.append(f"missing or empty: {path}")

    if not any(shutil.which(name) for name in ("python3", "python", "py")):
        errors.append("Python 3 not found (tried python3, python, and py)")
    if not shutil.which("node"):
        errors.append("node not found (the signing API/test requires it)")

    print("== L3 signing preflight ==")
    for document in DOCUMENTS:
        if document.is_file():
            print(f"document: {document} sha256={sha256(document)}")
        else:
            print(f"document: MISSING {document}")

    contract = DOCS / "L3-GOVERNANCE-CONTRACT.md"
    if contract.is_file():
        text = contract.read_text(encoding="utf-8", errors="replace")
        if "ratify the candidate hourly" not in text:
            errors.append("contract does not contain the candidate hourly ceilings text")
        if "***" in text:
            errors.append("contract contains a literal '***' placeholder")

    checklist = DOCS / "RATIFICATION-CHECKLIST.md"
    hash_error = contract_hash_error(contract, checklist)
    if hash_error:
        errors.append(hash_error)

    keystore = Path.home() / ".stridectl" / "keys.json"
    if keystore.exists():
        mode = stat.S_IMODE(keystore.stat().st_mode)
        print(f"BYOK keystore: present (mode {mode:04o}); provider keys only; not read")
        if os.name == "posix" and mode & 0o077:
            warnings.append("BYOK keystore is accessible by group/other")
    else:
        print("BYOK keystore: not found (optional for L3 signing; provider keys are not required)")

    if errors:
        print("\nPreflight failed:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    test = WORKFLOWS / "l3-signing-api.test.mjs"
    if test.is_file():
        print("\nRunning API tests...")
        result = subprocess.run(
            ["node", "--test", str(test)],
            cwd=ROOT,
            text=True,
            capture_output=True,
        )
        print(result.stdout, end="")
        if result.stderr:
            print(result.stderr, end="", file=sys.stderr)
        if result.returncode != 0:
            errors.append("API test suite failed")

    print("\nNext operator command (example):")
    print(
        "python3 workflows/l3-signing-operator.py "
        "--operator 'Operator Name' --role 'L3 Operator' "
        "--ratification-signature 'typed ratification' "
        "--authorization-signature 'typed authorization' "
        "--authorization-id 'L3-RUN-001' --scope 'Run scope summary' "
        "--budget 'Run budget summary' --quota hold "
        "--scope-approved --ceilings-approved --amendments 'none'"
    )

    if warnings:
        print("\nWarnings:")
        for warning in warnings:
            print(f"  - {warning}")

    if errors:
        print("\nPreflight failed.", file=sys.stderr)
        return 1

    print("\nPreflight passed. This does not execute L3; L3 remains held.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
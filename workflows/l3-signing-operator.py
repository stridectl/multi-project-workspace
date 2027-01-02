#!/usr/bin/env python3
"""Portable L3 operator signing wrapper.

Starts the local signing API with an ephemeral token, signs the checklist
ratification and the L3 authorization packet, prints both receipts, and stops
the API. It does not execute L3 and does not store the token.
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib import error, request


def validate_health(payload, expected_documents=None):
    if (
        not isinstance(payload, dict)
        or payload.get("ok") is not True
        or payload.get("service") != "l3-signing-api/1"
        or payload.get("l3Execution") != "not-authorized-by-this-api"
        or not isinstance(payload.get("documents"), list)
    ):
        raise RuntimeError("signing API health identity mismatch")
    if expected_documents is not None:
        actual = {}
        for document in payload["documents"]:
            if not isinstance(document, dict):
                raise RuntimeError("signing API document metadata is invalid")
            document_id = document.get("id")
            if document_id in actual:
                raise RuntimeError("signing API document metadata has duplicate IDs")
            actual[document_id] = document.get("sha256")
        if actual != expected_documents:
            raise RuntimeError("signing API document hashes do not match checkout")


def document_hashes(root):
    documents = root / "docs" / "governance"
    return {
        "ratification-checklist": hashlib.sha256(
            (documents / "RATIFICATION-CHECKLIST.md").read_bytes()
        ).hexdigest(),
        "l3-authorization-packet": hashlib.sha256(
            (documents / "L3-AUTHORIZATION-PACKET.md").read_bytes()
        ).hexdigest(),
    }


def build_signing_env(root, records, token, port):
    env = os.environ.copy()
    env.update(
        {
            "L3_SIGNING_TOKEN": token,
            "L3_SIGNING_HOST": "127.0.0.1",
            "L3_SIGNING_PORT": str(port),
            "L3_SIGNING_RECORDS": str(records),
            "L3_SIGNING_DOCUMENTS_DIR": str(root / "docs" / "governance"),
        }
    )
    return env


def validate_receipt_response(payload, request_payload):
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        raise RuntimeError("signing API returned an invalid response")
    receipt = payload.get("receipt")
    if not isinstance(receipt, dict):
        raise RuntimeError("signing API response is missing a receipt")
    for field in ("receiptId", "receiptHash", "documentSha256"):
        if not isinstance(receipt.get(field), str) or not re.fullmatch(r"[0-9a-f]{64}", receipt[field]):
            raise RuntimeError(f"signing API receipt has an invalid {field}")
    if receipt["receiptId"] != receipt["receiptHash"]:
        raise RuntimeError("signing API receipt ID/hash mismatch")
    if receipt.get("action") != request_payload["action"] or receipt.get("documentId") != request_payload["document"]:
        raise RuntimeError("signing API receipt does not match the requested action/document")
    if receipt.get("quotaDecision") != request_payload.get("quotaDecision") or receipt.get("quotaLookupAuthorized") != request_payload.get("quotaLookupAuthorized"):
        raise RuntimeError("signing API receipt quota decision does not match the request")
    if request_payload["action"] == "ratify" and (
        receipt.get("scopeApproved") is not True or receipt.get("ceilingsApproved") is not True
    ):
        raise RuntimeError("signing API ratification receipt lacks explicit approvals")
    if receipt.get("l3Execution") != "not-authorized-by-this-api" or receipt.get("approvalEvidence") is not False:
        raise RuntimeError("signing API receipt has invalid execution/approval semantics")
    expected_semantics = (
        "policy-ratification-only"
        if request_payload["action"] == "ratify"
        else "attestation-only-not-l3-approval"
    )
    if receipt.get("receiptSemantics") != expected_semantics:
        raise RuntimeError("signing API receipt has invalid receipt semantics")
    previous = receipt.get("prevReceiptHash")
    if previous != "genesis" and (not isinstance(previous, str) or not re.fullmatch(r"[0-9a-f]{64}", previous)):
        raise RuntimeError("signing API receipt has an invalid previous hash")


def post(base_url, token, payload):
    body = json.dumps(payload).encode("utf-8")
    req = request.Request(
        base_url + "/sign",
        data=body,
        method="POST",
        headers={
            "authorization": f"Bearer {token}",
            "content-type": "application/json",
        },
    )
    try:
        with request.urlopen(req, timeout=10) as response:
            response_payload = json.loads(response.read().decode("utf-8"))
        validate_receipt_response(response_payload, payload)
        return response_payload
    except error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code}: {detail}") from exc


def read_log(log):
    if hasattr(os, "pread"):
        try:
            return os.pread(log.fileno(), 1024 * 1024, 0).decode("utf-8", errors="replace")
        except (AttributeError, OSError):
            pass
    log.seek(0)
    return log.read()


def log_text(log):
    return read_log(log)


def listening_base_url(log):
    match = re.search(r"L3 signing API listening on (http://127\.0\.0\.1:\d+)", log_text(log))
    return match.group(1) if match else None


def main():
    parser = argparse.ArgumentParser(
        description="Record L3 checklist ratification and authorization packet attestation."
    )
    parser.add_argument("--operator", required=True)
    parser.add_argument("--role", required=True)
    parser.add_argument("--ratification-signature", required=True)
    parser.add_argument("--authorization-signature", required=True)
    parser.add_argument("--authorization-id", required=True)
    parser.add_argument("--scope", required=True)
    parser.add_argument("--budget", required=True)
    parser.add_argument("--quota", choices=["hold", "authorized-readonly"], default="hold")
    parser.add_argument("--scope-approved", action="store_true", required=True, help="Explicitly approve the drafted scope")
    parser.add_argument("--ceilings-approved", action="store_true", required=True, help="Explicitly approve the drafted ceilings")
    parser.add_argument("--amendments", required=True, help="Explicit amendments/exceptions; use 'none' only when applicable")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--records", help="records directory (default: ~/.local/state/curl-ai-bridge/l3-signing)")
    args = parser.parse_args()
    if not args.amendments.strip():
        parser.error("--amendments must be non-empty; use 'none' explicitly when applicable")

    root = Path(__file__).resolve().parent.parent
    api = root / "workflows" / "l3-signing-api.mjs"
    if not api.is_file():
        print(f"signing API not found: {api}", file=sys.stderr)
        return 2

    records = (
        Path(args.records).expanduser().absolute()
        if args.records
        else Path.home() / ".local/state/curl-ai-bridge/l3-signing"
    )
    if records.is_symlink():
        print("records directory must not be a symlink", file=sys.stderr)
        return 1
    records.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(records, 0o700)

    token = secrets.token_hex(32)
    try:
        expected_documents = document_hashes(root)
    except OSError as exc:
        print(f"failed to read signing documents: {exc}", file=sys.stderr)
        return 1
    env = build_signing_env(root, records, token, args.port)

    log = tempfile.TemporaryFile(mode="w+")
    try:
        proc = subprocess.Popen(
            ["node", str(api)],
            cwd=root,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
    except OSError as exc:
        log.close()
        print(f"failed to start signing API: {exc}", file=sys.stderr)
        return 1

    try:
        base_url = None
        deadline = time.time() + 5
        while time.time() < deadline:
            if proc.poll() is not None:
                print(log_text(log), file=sys.stderr)
                print("signing API exited before becoming ready", file=sys.stderr)
                return 1
            if base_url is None:
                base_url = listening_base_url(log)
            if base_url is None:
                time.sleep(0.1)
                continue
            try:
                with request.urlopen(f"{base_url}/health", timeout=0.5) as response:
                    health = json.loads(response.read().decode("utf-8"))
                validate_health(health, expected_documents)
                break
            except Exception:
                time.sleep(0.1)
        else:
            print(log_text(log), file=sys.stderr)
            print("signing API did not become ready", file=sys.stderr)
            return 1

        now = (
            datetime.now(timezone.utc)
            .replace(microsecond=0)
            .isoformat()
            .replace("+00:00", "Z")
        )
        quota_lookup = args.quota == "authorized-readonly"
        ratify = {
            "action": "ratify",
            "document": "ratification-checklist",
            "operator": args.operator,
            "role": args.role,
            "signedAt": now,
            "signature": args.ratification_signature,
            "scopeApproved": args.scope_approved,
            "ceilingsApproved": args.ceilings_approved,
            "quotaDecision": args.quota,
            "quotaLookupAuthorized": quota_lookup,
            "amendments": args.amendments,
        }
        authorize = {
            "action": "authorize",
            "document": "l3-authorization-packet",
            "operator": args.operator,
            "role": args.role,
            "signedAt": now,
            "signature": args.authorization_signature,
            "authorizationId": args.authorization_id,
            "scopeSummary": args.scope,
            "budgetSummary": args.budget,
            "quotaDecision": args.quota,
            "quotaLookupAuthorized": quota_lookup,
        }

        print("== Ratification receipt ==")
        print(json.dumps(post(base_url, token, ratify), indent=2))
        print("\n== Authorization packet attestation ==")
        print(json.dumps(post(base_url, token, authorize), indent=2))
        print(f"\nRecords: {records}")
        print("Authorization packet receipt is attestation only; it is not approval evidence.")
        print("This records attestation only; it does not execute L3.")
        print("L3 remains held; the separate L3 authorization/task/board is still required.")
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        log.close()


if __name__ == "__main__":
    sys.exit(main())
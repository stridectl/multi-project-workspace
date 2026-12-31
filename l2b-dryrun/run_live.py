#!/usr/bin/env python3
"""Run the L2b live OpenRouter dry-run gate (real-provider Report v2).

Default paths target the live manifest/workflow in this worktree.  Run dirs are
outside the worktree by default so the dry-run leaves git status clean.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import run_workflow  # noqa: E402
from simulator.l2b_gates import GateError  # noqa: E402
from simulator.l2b_live_gates import build_blocked_live_report  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="L2b live OpenRouter dry-run (real provider)")
    parser.add_argument("--manifest", default=str(ROOT / "l2b-dryrun" / "manifest.live.json"))
    parser.add_argument("--workflow", default=str(ROOT / "l2b-dryrun" / "workflow" / "live.json"))
    parser.add_argument("--run-dir", default="~/.local/state/curl-ai-bridge/l2b/live-run")
    parser.add_argument("--run-id", default=None)
    args = parser.parse_args()

    manifest_path = Path(args.manifest).expanduser().resolve()
    workflow_path = Path(args.workflow).expanduser().resolve()
    run_dir = Path(args.run_dir).expanduser().resolve()
    run_id = args.run_id or time.strftime("l2b-live-%Y%m%dT%H%M%SZ", time.gmtime())
    run_dir.mkdir(parents=True, exist_ok=True)

    try:
        report = run_workflow(manifest_path, workflow_path, run_dir, run_id=run_id)
    except GateError as exc:
        report = build_blocked_live_report(
            json.loads(manifest_path.read_text()),
            json.loads(workflow_path.read_text()),
            run_dir,
            run_id,
            exc,
            manifest_path,
            workflow_path,
        )
        (run_dir / "run-report.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report, indent=2))
        return 2

    (run_dir / "run-report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))
    return 0 if report["execution"] == "succeeded" else 1


if __name__ == "__main__":
    raise SystemExit(main())

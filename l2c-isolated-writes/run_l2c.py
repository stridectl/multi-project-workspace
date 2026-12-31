"""L2c isolated synthetic worktree write runner.

Runs the L2b live gates against synthetic co-cli/stridectl repos with writes
enabled, restricted to docs/runtime, then emits the Report v2-real JSON.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "prototype"))

from simulator.harness import run_workflow  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run L2c isolated synthetic worktree writes.")
    parser.add_argument("--manifest", default="l2c-isolated-writes/manifest.l2c.json")
    parser.add_argument("--workflow", default="l2c-isolated-writes/workflow/l2c.json")
    parser.add_argument("--run-dir", default="~/.local/state/curl-ai-bridge/l2b/l2c-run")
    parser.add_argument("--run-id", default=None)
    args = parser.parse_args(argv)

    manifest_path = Path(args.manifest).expanduser().resolve()
    workflow_path = Path(args.workflow).expanduser().resolve()
    run_dir = Path(args.run_dir).expanduser().resolve()
    try:
        report = run_workflow(
            manifest_path,
            workflow_path,
            run_dir,
            run_id=args.run_id,
        )
    except Exception as exc:  # noqa: BLE001 - the runner should print fail-closed evidence
        print(json.dumps({"error": repr(exc)}, indent=2))
        return 1
    print(json.dumps(report, indent=2))
    return 0 if report.get("execution") == "succeeded" else 1


if __name__ == "__main__":
    raise SystemExit(main())

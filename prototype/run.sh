#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s tests -v
python3 -m simulator.harness \
  --manifest manifest.json \
  --workflow workflow/pilot.json \
  --run-dir "${RUN_DIR:-/tmp/unified-workspace-prototype-run}" \
  --run-id "${RUN_ID:-demo}"

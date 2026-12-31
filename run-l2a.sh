#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
python3 -m unittest discover -s prototype/tests -v
python3 -m unittest discover -s l2a/tests -v

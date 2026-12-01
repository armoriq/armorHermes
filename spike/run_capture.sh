#!/bin/sh
set -eu
HERMES_AGENT_DIR="${HERMES_AGENT_DIR:-$HOME/.hermes/hermes-agent}"
export HERMES_AGENT_DIR
cd "$(dirname "$0")/.."
PYTHONPATH="$HERMES_AGENT_DIR" exec "$HERMES_AGENT_DIR/venv/bin/python" -I -c '
import runpy, sys
sys.path.insert(0, sys.argv[1])
sys.argv = ["capture.py"] + sys.argv[2:]
runpy.run_path("spike/capture.py", run_name="__main__")
' "$HERMES_AGENT_DIR" "$@"

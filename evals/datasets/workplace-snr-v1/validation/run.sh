#!/usr/bin/env bash
# One explicitly selected tier. Reader and judge calls consume model quota.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
: "${RUN_DIR:?Set RUN_DIR to a new private directory outside the repository}"
: "${GTE:?Set GTE to the pinned model directory}"
: "${MEM0_PYTHON:?Set MEM0_PYTHON to the interpreter with requirements.txt installed}"
: "${LINGER_ROOT:?Set LINGER_ROOT to the pinned Linger source directory}"
: "${NODE_LINGER:?Set NODE_LINGER to the Linger Node executable}"
export PYTHON="${PYTHON:-python3}"
tier="${1:?Select one tier explicitly}"
case "$tier" in
  30|200|1000) ;;
  *) echo "Choose 30, 200 or 1000" >&2; exit 1 ;;
esac
"$PYTHON" -c 'from audit import fixture; fixture()'
test "$(git -C "$LINGER_ROOT" rev-parse HEAD)" = "d4dd925502d4540788a31a8f43ac97996a3c29c7"
"$MEM0_PYTHON" -c 'from importlib.metadata import version; assert version("mem0ai")=="2.2.1"'
for cmd in codex psql pg_ctl initdb node; do command -v "$cmd" >/dev/null; done
mkdir -p "$RUN_DIR"
"$PYTHON" - <<'PY'
from inference import ROOT
from pathlib import Path
import os
d=Path(os.environ["RUN_DIR"])
if not d.is_absolute() or d.resolve().is_relative_to(ROOT.parents[3]) or any(d.iterdir()):
    raise SystemExit("Choose an empty absolute RUN_DIR outside this repository.")
PY
CELL="mem0-$tier" node mem0.mjs "$tier"
CELL="hh-$tier" node hh.mjs "$tier"
"$PYTHON" linger_db.py "$tier"
"$PYTHON" evaluate.py "$tier"
"$PYTHON" audit.py "$tier" --export "$RUN_DIR" --results "$RUN_DIR/export"

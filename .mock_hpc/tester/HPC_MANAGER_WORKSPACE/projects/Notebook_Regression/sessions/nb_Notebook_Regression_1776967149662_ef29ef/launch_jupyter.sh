#!/bin/bash
set -u

export SESSION_KEY='Notebook_Regression_1776967149662_ef29ef'
export SESSION_JSON_PATH='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/sessions/nb_Notebook_Regression_1776967149662_ef29ef/session.json'
export NOTEBOOK_PATH='/home/tester/HPC_MANAGER_WORKSPACE/notebooks/Notebook_Regression/Analysis_Notebook.ipynb'
export NOTEBOOK_RELPATH='HPC_MANAGER_WORKSPACE/notebooks/Notebook_Regression/Analysis_Notebook.ipynb'
export PROJECT_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression'
export SESSION_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/sessions/nb_Notebook_Regression_1776967149662_ef29ef'
export NOTEBOOK_LOG='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/sessions/nb_Notebook_Regression_1776967149662_ef29ef/notebook.log'
export NOTEBOOK_ERR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/sessions/nb_Notebook_Regression_1776967149662_ef29ef/notebook.err'
export JUPYTER_ROOT='/home/tester'
export JUPYTER_BASE_URL='/notebook-proxy/Notebook_Regression_1776967149662_ef29ef/'
export JUPYTER_TOKEN='31001c92afecb5a25e999f6fd0474a275efc'
export REQUESTED_QUEUE='gpu'
export REQUESTED_CPUS='8'
export REQUESTED_GPUS='1'
export REQUESTED_WALLTIME='04:00:00'
export DATASET_PATH='/home/tester/HPC_MANAGER_WORKSPACE/datasets/Notebook_Regression/datasetA'
export VENV_PATH='/home/tester/research/tumor_env'
mkdir -p '/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/sessions/nb_Notebook_Regression_1776967149662_ef29ef'

STATUS="starting"
LAST_ERROR=""
PORT=""
NODE="$(hostname)"
EXIT_CODE="0"
SESSION_JSON_PYTHON="$(command -v python3 || command -v python || true)"

write_session() {
  if [ -n "$SESSION_JSON_PYTHON" ]; then
    "$SESSION_JSON_PYTHON" - "$SESSION_JSON_PATH" <<'PY'
import json
import os
import sys

path = sys.argv[1]
payload = {
    "session_key": os.environ.get("SESSION_KEY", ""),
    "job_id": os.environ.get("PBS_JOBID", ""),
    "status": os.environ.get("STATUS", "starting"),
    "node": os.environ.get("NODE", ""),
    "port": int(os.environ["PORT"]) if os.environ.get("PORT") else None,
    "token": os.environ.get("JUPYTER_TOKEN", ""),
    "base_url": os.environ.get("JUPYTER_BASE_URL", ""),
    "project_dir": os.environ.get("PROJECT_DIR", ""),
    "notebook_path": os.environ.get("NOTEBOOK_PATH", ""),
    "notebook_relpath": os.environ.get("NOTEBOOK_RELPATH", ""),
    "dataset_path": os.environ.get("DATASET_PATH", ""),
    "venv_path": os.environ.get("VENV_PATH", ""),
    "queue": os.environ.get("REQUESTED_QUEUE", ""),
    "cpus": int(os.environ["REQUESTED_CPUS"]) if os.environ.get("REQUESTED_CPUS") else None,
    "gpus": int(os.environ["REQUESTED_GPUS"]) if os.environ.get("REQUESTED_GPUS") else None,
    "walltime": os.environ.get("REQUESTED_WALLTIME", ""),
    "last_error": os.environ.get("LAST_ERROR", ""),
    "updated_at": os.popen("date -Is").read().strip(),
    "started_at": os.environ.get("STARTED_AT", ""),
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
PY
  else
    cat >"$SESSION_JSON_PATH" <<EOF
{
  "session_key": "$SESSION_KEY",
  "job_id": "${PBS_JOBID:-}",
  "status": "$STATUS",
  "node": "$NODE",
  "port": ${PORT:-null},
  "token": "$JUPYTER_TOKEN",
  "base_url": "$JUPYTER_BASE_URL",
  "project_dir": "$PROJECT_DIR",
  "notebook_path": "$NOTEBOOK_PATH",
  "notebook_relpath": "$NOTEBOOK_RELPATH",
  "dataset_path": "${DATASET_PATH:-}",
  "venv_path": "${VENV_PATH:-}",
  "queue": "$REQUESTED_QUEUE",
  "cpus": $REQUESTED_CPUS,
  "gpus": $REQUESTED_GPUS,
  "walltime": "$REQUESTED_WALLTIME",
  "last_error": "$LAST_ERROR",
  "updated_at": "$(date -Is)",
  "started_at": "${STARTED_AT:-}"
}
EOF
  fi
}

finish() {
  EXIT_CODE="$1"
  if [ "$EXIT_CODE" -ne 0 ]; then
    STATUS="failed"
    if [ -z "$LAST_ERROR" ]; then
      LAST_ERROR="Notebook launcher exited with code $EXIT_CODE"
    fi
  else
    STATUS="stopped"
  fi
  write_session
  exit "$EXIT_CODE"
}

echo "=========================================="
echo "Notebook session : $SESSION_KEY"
echo "Job ID           : ${PBS_JOBID:-}"
echo "Node             : $NODE"
echo "Notebook         : $NOTEBOOK_PATH"
echo "Dataset          : ${DATASET_PATH:-}"
echo "Virtualenv       : ${VENV_PATH:-}"
echo "Base URL         : $JUPYTER_BASE_URL"
echo "=========================================="

if [ ! -f "$NOTEBOOK_PATH" ]; then
  LAST_ERROR="Notebook file not found: $NOTEBOOK_PATH"
  STATUS="failed"
  write_session
  finish 2
fi

if [ -n "${DATASET_PATH:-}" ] && [ ! -d "$DATASET_PATH" ]; then
  LAST_ERROR="Dataset folder not found: $DATASET_PATH"
  STATUS="failed"
  write_session
  finish 3
fi

if [ -n "${VENV_PATH:-}" ] && [ ! -f "$VENV_PATH/bin/activate" ]; then
  LAST_ERROR="Virtualenv activate file not found: $VENV_PATH/bin/activate"
  STATUS="failed"
  write_session
  finish 4
fi

if [ -n "${VENV_PATH:-}" ]; then
  . "$VENV_PATH/bin/activate"
fi

PYTHON_BIN="$(command -v python || command -v python3 || true)"
if [ -z "$PYTHON_BIN" ]; then
  LAST_ERROR="python is not available in this session"
  STATUS="failed"
  write_session
  finish 5
fi

if ! "$PYTHON_BIN" -m jupyter --version >/dev/null 2>&1; then
  LAST_ERROR="jupyter is not installed in the selected environment"
  STATUS="failed"
  write_session
  finish 6
fi

PORT="$("$PYTHON_BIN" - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)"
STARTED_AT="$(date -Is)"
STATUS="starting"
write_session

echo "Python           : $PYTHON_BIN"
echo "Jupyter          : $(command -v jupyter || true)"
echo "Port             : $PORT"

"$PYTHON_BIN" -m jupyter lab \
  --no-browser \
  --ip=127.0.0.1 \
  --port="$PORT" \
  --ServerApp.port_retries=0 \
  --ServerApp.base_url="$JUPYTER_BASE_URL" \
  --ServerApp.root_dir="$JUPYTER_ROOT" \
  --ServerApp.token="$JUPYTER_TOKEN" \
  --ServerApp.password='' \
  --ServerApp.allow_remote_access=True \
  --ServerApp.trust_xheaders=True
RC=$?
finish "$RC"

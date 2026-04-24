#!/bin/bash
set -u

cd '/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression'

export PROJECT_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression'
export CODE_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/code'
export SCRIPT_PATH='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/code/train.py'
export OUTPUT_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/outputs/submit_test_20260423175909'
export LOG_DIR='/home/tester/HPC_MANAGER_WORKSPACE/projects/Notebook_Regression/logs/submit_test_20260423175909'
export DATASET_PATH='/home/tester/HPC_MANAGER_WORKSPACE/datasets/Notebook_Regression/datasetA'
export DATASET_DIR='/home/tester/HPC_MANAGER_WORKSPACE/datasets/Notebook_Regression/datasetA'
unset DATABASE_PATH
export NOTEBOOK_DIR='/home/tester/HPC_MANAGER_WORKSPACE/notebooks/Notebook_Regression'
export ENV_DIR='/home/tester/HPC_MANAGER_WORKSPACE/env/Notebook_Regression'
export VENV_ROOT='/home/tester/HPC_MANAGER_WORKSPACE/env/Notebook_Regression'
export VENV_PATH='/home/tester/research/tumor_env'
mkdir -p "$LOG_DIR" "$OUTPUT_DIR"

echo "=========================================="
echo "Job ID     : ${PBS_JOBID}"
echo "Job name   : ${PBS_JOBNAME}"
echo "Node       : $(hostname)"
echo "Start      : $(date)"
echo "Working dir: $(pwd)"
echo "GPUs       : 1"
echo "Project    : ${PROJECT_DIR}"
echo "Script     : ${SCRIPT_PATH}"
echo "Dataset    : ${DATASET_PATH:-}"
echo "Database   : ${DATABASE_PATH:-}"
echo "Venv       : ${VENV_PATH:-}"
echo "Output dir : ${OUTPUT_DIR}"
echo "Log dir    : ${LOG_DIR}"
echo "=========================================="

if [ ! -f "$SCRIPT_PATH" ]; then
  echo "ERROR: Runnable file not found: $SCRIPT_PATH"
  exit 2
fi

if [ -n "${DATASET_PATH:-}" ] && [ ! -d "$DATASET_PATH" ]; then
  echo "ERROR: Dataset folder not found: $DATASET_PATH"
  exit 3
fi

if [ -n "${VENV_PATH:-}" ] && [ ! -f "$VENV_PATH/bin/activate" ]; then
  echo "ERROR: Virtualenv activate file not found: $VENV_PATH/bin/activate"
  exit 4
fi

# Activate virtualenv
source '/home/tester/research/tumor_env/bin/activate'

echo "Python     : $(command -v python || true)"
echo "Jupyter    : $(command -v jupyter || true)"
python -V 2>/dev/null || true

python -u "$SCRIPT_PATH"

RC=$?
echo "=========================================="
echo "End        : $(date)"
echo "Exit code  : ${RC}"
echo "=========================================="
exit ${RC}

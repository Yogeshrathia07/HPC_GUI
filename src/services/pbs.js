'use strict';

const path = require('path');

function assertPbsId(id) {
  if (!id || typeof id !== 'string') throw new Error('Missing PBS job id');
  if (!/^\d+(\.[\w\-\.]+)?$/.test(id)) throw new Error(`Invalid PBS job id: ${id}`);
  return id;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function assertSafePath(label, value, { required = false } = {}) {
  if (!value) {
    if (required) throw new Error(`${label} is required`);
    return '';
  }
  if (!String(value).startsWith('/')) throw new Error(`${label} must be an absolute HPC path`);
  if (/["`$\\\n\r]/.test(String(value))) throw new Error(`${label} contains unsupported characters`);
  return String(value);
}

function normalizeJobSpec({
  name,
  queue,
  gpus,
  walltime,
  baseDir,
  venvPath,
  venvMode = 'none',
  scriptPath,
  scriptType,
  datasetPath,
  databasePath,
  logDir,
  outputDir,
  codeDir,
  notebookDir,
  envDir,
  extraEnv,
}) {
  if (!/^[\w\-.]{1,60}$/.test(name || '')) throw new Error('Invalid job name');
  if (!/^[\w-]+$/.test(queue || '')) throw new Error('Invalid queue');
  const ngpus = Math.max(0, Math.min(8, parseInt(gpus, 10) || 0));
  if (!/^\d{1,3}:\d{2}:\d{2}$/.test(walltime || '')) throw new Error('Invalid walltime (HH:MM:SS)');
  const safeBaseDir = assertSafePath('baseDir', baseDir, { required: true });
  const safeScriptPath = assertSafePath('scriptPath', scriptPath, { required: true });
  const safeDatasetPath = assertSafePath('datasetPath', datasetPath);
  const safeDatabasePath = assertSafePath('databasePath', databasePath);
  const safeVenvPath = assertSafePath('venvPath', venvPath);
  const safeLogDir = assertSafePath('logDir', logDir) || `${safeBaseDir}/logs`;
  const safeOutputDir = assertSafePath('outputDir', outputDir) || `${safeBaseDir}/outputs`;
  const safeCodeDir = assertSafePath('codeDir', codeDir) || `${safeBaseDir}/code`;
  const safeNotebookDir = assertSafePath('notebookDir', notebookDir);
  const safeEnvDir = assertSafePath('envDir', envDir);

  const type = ['python', 'notebook', 'bash'].includes(scriptType) ? scriptType : 'python';
  const ncpus = ngpus > 0 ? ngpus * 8 : 4;
  const resourceLine = ngpus > 0
    ? `#PBS -l select=1:ncpus=${ncpus}:ngpus=${ngpus}`
    : `#PBS -l select=1:ncpus=${ncpus}`;

  let runBody = '';
  if (type === 'notebook') {
    runBody = `python -m jupyter nbconvert --to notebook --execute "$SCRIPT_PATH" \\
  --output ${shellQuote(path.posix.basename(safeScriptPath, '.ipynb') + '_executed.ipynb')} \\
  --output-dir "$OUTPUT_DIR" \\
  --ExecutePreprocessor.timeout=-1`;
  } else if (type === 'bash') {
    runBody = `bash "$SCRIPT_PATH"`;
  } else {
    runBody = `python -u "$SCRIPT_PATH"`;
  }

  const envExports = [
    `export PROJECT_DIR=${shellQuote(safeBaseDir)}`,
    `export CODE_DIR=${shellQuote(safeCodeDir)}`,
    `export SCRIPT_PATH=${shellQuote(safeScriptPath)}`,
    `export OUTPUT_DIR=${shellQuote(safeOutputDir)}`,
    `export LOG_DIR=${shellQuote(safeLogDir)}`,
    safeDatasetPath ? `export DATASET_PATH=${shellQuote(safeDatasetPath)}` : 'unset DATASET_PATH',
    safeDatasetPath ? `export DATASET_DIR=${shellQuote(safeDatasetPath)}` : 'unset DATASET_DIR',
    safeDatabasePath ? `export DATABASE_PATH=${shellQuote(safeDatabasePath)}` : 'unset DATABASE_PATH',
    safeNotebookDir ? `export NOTEBOOK_DIR=${shellQuote(safeNotebookDir)}` : 'unset NOTEBOOK_DIR',
    safeEnvDir ? `export ENV_DIR=${shellQuote(safeEnvDir)}` : 'unset ENV_DIR',
    safeEnvDir ? `export VENV_ROOT=${shellQuote(safeEnvDir)}` : 'unset VENV_ROOT',
    safeVenvPath ? `export VENV_PATH=${shellQuote(safeVenvPath)}` : 'unset VENV_PATH',
  ].join('\n');

  const envBlock = safeVenvPath && venvMode !== 'none'
    ? `# Activate virtualenv\nsource ${shellQuote(path.posix.join(safeVenvPath, 'bin', 'activate'))}\n`
    : '';

  return {
    name,
    queue,
    walltime,
    ngpus,
    ncpus,
    resourceLine,
    safeBaseDir,
    safeScriptPath,
    safeDatasetPath,
    safeDatabasePath,
    safeVenvPath,
    safeLogDir,
    safeOutputDir,
    safeCodeDir,
    safeNotebookDir,
    safeEnvDir,
    envExports,
    envBlock,
    extraEnv,
    runBody,
  };
}

function buildRunScript(options) {
  const spec = normalizeJobSpec(options);
  return `#!/bin/bash
set -u

cd ${shellQuote(spec.safeBaseDir)}

${spec.envExports}
mkdir -p "$LOG_DIR" "$OUTPUT_DIR"

echo "=========================================="
echo "Job ID     : \${PBS_JOBID}"
echo "Job name   : \${PBS_JOBNAME}"
echo "Node       : \$(hostname)"
echo "Start      : \$(date)"
echo "Working dir: \$(pwd)"
echo "GPUs       : ${spec.ngpus}"
echo "Project    : \${PROJECT_DIR}"
echo "Script     : \${SCRIPT_PATH}"
echo "Dataset    : \${DATASET_PATH:-}"
echo "Database   : \${DATABASE_PATH:-}"
echo "Venv       : \${VENV_PATH:-}"
echo "Output dir : \${OUTPUT_DIR}"
echo "Log dir    : \${LOG_DIR}"
echo "=========================================="

if [ ! -f "$SCRIPT_PATH" ]; then
  echo "ERROR: Runnable file not found: $SCRIPT_PATH"
  exit 2
fi

if [ -n "\${DATASET_PATH:-}" ] && [ ! -d "$DATASET_PATH" ]; then
  echo "ERROR: Dataset folder not found: $DATASET_PATH"
  exit 3
fi

if [ -n "\${VENV_PATH:-}" ] && [ ! -f "$VENV_PATH/bin/activate" ]; then
  echo "ERROR: Virtualenv activate file not found: $VENV_PATH/bin/activate"
  exit 4
fi

${spec.envBlock}${spec.extraEnv ? spec.extraEnv + '\n' : ''}
echo "Python     : \$(command -v python || true)"
echo "Jupyter    : \$(command -v jupyter || true)"
python -V 2>/dev/null || true

${spec.runBody}

RC=\$?
echo "=========================================="
echo "End        : \$(date)"
echo "Exit code  : \${RC}"
echo "=========================================="
exit \${RC}
`;
}

function buildPbsScript(options) {
  const spec = normalizeJobSpec(options);
  const runScriptPath = assertSafePath('runScriptPath', options.runScriptPath, { required: true });
  const joinLine = options.joinLogs ? '#PBS -j oe\n' : '';

  return `#!/bin/bash
#PBS -S /bin/bash
#PBS -N ${spec.name}
#PBS -q ${spec.queue}
${spec.resourceLine}
#PBS -l walltime=${spec.walltime}
#PBS -o ${spec.safeLogDir}/${spec.name}.o
#PBS -e ${spec.safeLogDir}/${spec.name}.e
${joinLine}
# Load user shell environment (modules, python, cuda) without passing the
# web-server's thin SSH environment via #PBS -V, which triggers submit-filter holds.
[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc" 2>/dev/null || true
[ -f "$HOME/.bash_profile" ] && source "$HOME/.bash_profile" 2>/dev/null || true

cd ${shellQuote(spec.safeBaseDir)}

echo "=========================================="
echo "PBS wrapper : \$(date)"
echo "Job ID      : \${PBS_JOBID}"
echo "Job name    : \${PBS_JOBNAME}"
echo "Node        : \$(hostname)"
echo "Run script  : ${runScriptPath}"
echo "=========================================="

bash ${shellQuote(runScriptPath)}
RC=\$?
echo "PBS wrapper finished with exit code \${RC}"
exit \${RC}
`;
}

module.exports = {
  assertPbsId,
  buildRunScript,
  buildPbsScript,
};

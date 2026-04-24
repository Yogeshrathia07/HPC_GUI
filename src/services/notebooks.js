'use strict';

const crypto = require('crypto');
const http = require('http');
const path = require('path');

const db = require('../db/init');
const parser = require('./parser');
const ssh = require('./sshSession');
const activitySync = require('./activitySync');
const workspace = require('./workspace');

const SESSION_COLUMNS = new Set([
  'project_slug', 'project_name', 'project_path', 'notebook_name', 'notebook_path', 'notebook_relpath',
  'dataset_path', 'venv_path', 'compute_type', 'queue', 'cpus', 'gpus', 'walltime', 'status',
  'pbs_job_id', 'node', 'port', 'token', 'base_url', 'open_url', 'session_dir', 'launch_script_path',
  'pbs_script_path', 'session_json_path', 'log_path', 'error_path', 'last_error', 'last_comment',
  'started_at', 'stopped_at', 'last_seen_at',
]);

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function cleanNotebookName(name) {
  const base = String(name || 'Untitled')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'Untitled';
  return base.endsWith('.ipynb') ? base : `${base}.ipynb`;
}

function sessionKey(projectSlug) {
  return `${workspace.cleanSlug(projectSlug || 'project')}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function sessionFolder(sessionKeyValue) {
  return `nb_${sessionKeyValue}`;
}

function encodePathSegments(relPath) {
  return String(relPath || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function baseUrlFor(sessionKeyValue) {
  return `/notebook-proxy/${encodeURIComponent(sessionKeyValue)}/`;
}

function openUrlFor(session) {
  if (!session?.base_url || !session?.token || !session?.notebook_relpath) return '';
  const rel = encodePathSegments(session.notebook_relpath);
  return `${session.base_url}lab/tree/${rel}?token=${encodeURIComponent(session.token)}`;
}

function wrapperLogPath(session, which = 'out') {
  return path.posix.join(session.project_path, 'logs', `${session.session_key}.pbs-wrapper.${which === 'err' ? 'err' : 'log'}`);
}

function parseNodeFromQstat(info = {}) {
  const execHost = String(info.exec_host || '').trim();
  if (execHost) return execHost.split('/')[0];
  const comment = String(info.comment || '').trim();
  const fromComment = comment.match(/\bon\s+\(([^:)\s]+)/i);
  return fromComment ? fromComment[1] : '';
}

function sessionFromRow(row) {
  if (!row) return null;
  return {
    ...row,
    cpus: row.cpus == null ? null : Number(row.cpus),
    gpus: row.gpus == null ? null : Number(row.gpus),
    port: row.port == null ? null : Number(row.port),
  };
}

function listSessions(userId, { projectSlug = '', limit = 20 } = {}) {
  const args = [userId];
  let sql = 'SELECT * FROM notebook_sessions WHERE user_id = ?';
  if (projectSlug) {
    sql += ' AND project_slug = ?';
    args.push(projectSlug);
  }
  sql += ' ORDER BY id DESC LIMIT ?';
  args.push(Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100));
  return db.prepare(sql).all(...args).map(sessionFromRow);
}

function getSessionByKey(userId, sessionKeyValue) {
  return sessionFromRow(db.prepare('SELECT * FROM notebook_sessions WHERE user_id = ? AND session_key = ?').get(userId, sessionKeyValue));
}

function insertSession(row) {
  const info = db.prepare(`
    INSERT INTO notebook_sessions (
      session_key, user_id, project_slug, project_name, project_path, notebook_name, notebook_path,
      notebook_relpath, dataset_path, venv_path, compute_type, queue, cpus, gpus, walltime,
      status, pbs_job_id, node, port, token, base_url, open_url, session_dir, launch_script_path,
      pbs_script_path, session_json_path, log_path, error_path, last_error, last_comment,
      started_at, stopped_at, last_seen_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?
    )
  `).run(
    row.session_key,
    row.user_id,
    row.project_slug,
    row.project_name,
    row.project_path,
    row.notebook_name,
    row.notebook_path,
    row.notebook_relpath,
    row.dataset_path || null,
    row.venv_path || null,
    row.compute_type,
    row.queue,
    row.cpus,
    row.gpus,
    row.walltime,
    row.status,
    row.pbs_job_id || null,
    row.node || null,
    row.port || null,
    row.token || null,
    row.base_url || null,
    row.open_url || null,
    row.session_dir,
    row.launch_script_path,
    row.pbs_script_path,
    row.session_json_path,
    row.log_path,
    row.error_path,
    row.last_error || null,
    row.last_comment || null,
    row.started_at || null,
    row.stopped_at || null,
    row.last_seen_at || null
  );
  return sessionFromRow(db.prepare('SELECT * FROM notebook_sessions WHERE id = ?').get(info.lastInsertRowid));
}

function updateSession(sessionKeyValue, patch) {
  const entries = Object.entries(patch || {}).filter(([key]) => SESSION_COLUMNS.has(key));
  if (!entries.length) return null;
  const sql = `UPDATE notebook_sessions SET ${entries.map(([key]) => `${key} = @${key}`).join(', ')} WHERE session_key = @session_key`;
  db.prepare(sql).run({ ...Object.fromEntries(entries), session_key: sessionKeyValue });
  return null;
}

function deleteSession(sessionKeyValue, userId = null) {
  if (userId == null) {
    return db.prepare('DELETE FROM notebook_sessions WHERE session_key = ?').run(sessionKeyValue);
  }
  return db.prepare('DELETE FROM notebook_sessions WHERE session_key = ? AND user_id = ?').run(sessionKeyValue, userId);
}

function newNotebookTemplate(name) {
  const title = path.posix.basename(name, '.ipynb').replace(/_/g, ' ');
  return JSON.stringify({
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: [`# ${title}\n`, '\n', 'Notebook launched from HPC Manager.\n'],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: ['import os\n', 'print("Hello from HPC notebook")\n'],
      },
    ],
    metadata: {
      kernelspec: {
        display_name: 'Python 3',
        language: 'python',
        name: 'python3',
      },
      language_info: {
        name: 'python',
        version: '3',
      },
    },
    nbformat: 4,
    nbformat_minor: 5,
  }, null, 2) + '\n';
}

function normalizeResources(computeType, queue, cpus, gpus, walltime) {
  const kind = computeType === 'cpu' ? 'cpu' : 'gpu';
  const finalGpus = kind === 'gpu' ? Math.max(1, Math.min(parseInt(gpus, 10) || 1, 8)) : 0;
  const finalCpus = Math.max(1, Math.min(parseInt(cpus, 10) || (kind === 'gpu' ? Math.max(finalGpus * 8, 8) : 8), 128));
  const finalQueue = String(queue || (kind === 'gpu' ? 'gpu' : 'workq')).trim() || (kind === 'gpu' ? 'gpu' : 'workq');
  const finalWalltime = String(walltime || '04:00:00').trim();
  if (!/^\d{1,3}:\d{2}:\d{2}$/.test(finalWalltime)) throw new Error('Invalid walltime (HH:MM:SS)');
  if (!/^[\w-]+$/.test(finalQueue)) throw new Error('Invalid queue');
  return {
    compute_type: kind,
    queue: finalQueue,
    cpus: finalCpus,
    gpus: finalGpus,
    walltime: finalWalltime,
  };
}

function relativeToHome(user, remotePath) {
  return path.posix.relative(String(user.home_dir || '').replace(/\/+$/, ''), remotePath);
}

function createSessionRecord(req, project, {
  notebookPath,
  datasetPath = '',
  venvPath = '',
  computeType = 'gpu',
  queue = '',
  cpus = '',
  gpus = '',
  walltime = '',
}) {
  const notebookAbs = ssh.remoteHomePath(req.user, notebookPath);
  if (!/\.ipynb$/i.test(notebookAbs)) throw new Error('Notebook must be an .ipynb file');
  const datasetAbs = datasetPath ? ssh.remoteHomePath(req.user, datasetPath) : '';
  const venvAbs = venvPath ? ssh.remoteHomePath(req.user, venvPath) : '';
  const resources = normalizeResources(computeType, queue, cpus, gpus, walltime);
  const key = sessionKey(project.slug);
  const dir = path.posix.join(project.sessions_dir, sessionFolder(key));
  const token = crypto.randomBytes(18).toString('hex');
  const relNotebook = relativeToHome(req.user, notebookAbs);
  const record = {
    session_key: key,
    user_id: req.user.id,
    project_slug: project.slug,
    project_name: project.name,
    project_path: project.project_dir,
    notebook_name: path.posix.basename(notebookAbs),
    notebook_path: notebookAbs,
    notebook_relpath: relNotebook,
    dataset_path: datasetAbs,
    venv_path: venvAbs,
    compute_type: resources.compute_type,
    queue: resources.queue,
    cpus: resources.cpus,
    gpus: resources.gpus,
    walltime: resources.walltime,
    status: 'preparing',
    session_dir: dir,
    launch_script_path: path.posix.join(dir, 'launch_jupyter.sh'),
    pbs_script_path: path.posix.join(dir, 'notebook.pbs'),
    session_json_path: path.posix.join(dir, 'session.json'),
    log_path: path.posix.join(dir, 'notebook.log'),
    error_path: path.posix.join(dir, 'notebook.err'),
    token,
    base_url: baseUrlFor(key),
    open_url: '',
    last_error: '',
    last_comment: '',
    started_at: null,
    stopped_at: null,
    last_seen_at: new Date().toISOString(),
  };
  record.open_url = openUrlFor(record);
  return record;
}

async function writeSessionJson(req, session, payload) {
  const body = JSON.stringify(payload, null, 2) + '\n';
  await ssh.writeFile(req, session.session_json_path, Buffer.from(body, 'utf8'));
}

async function readSessionJson(req, session) {
  const result = await ssh.exec(req, `test -f ${ssh.shellQuote(session.session_json_path)} && cat ${ssh.shellQuote(session.session_json_path)} || true`);
  const text = String(result.stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function buildLaunchScript(req, session) {
  const exports = [
    `export SESSION_KEY=${shellQuote(session.session_key)}`,
    `export SESSION_JSON_PATH=${shellQuote(session.session_json_path)}`,
    `export NOTEBOOK_PATH=${shellQuote(session.notebook_path)}`,
    `export NOTEBOOK_RELPATH=${shellQuote(session.notebook_relpath)}`,
    `export PROJECT_DIR=${shellQuote(session.project_path)}`,
    `export SESSION_DIR=${shellQuote(session.session_dir)}`,
    `export NOTEBOOK_LOG=${shellQuote(session.log_path)}`,
    `export NOTEBOOK_ERR=${shellQuote(session.error_path)}`,
    `export JUPYTER_ROOT=${shellQuote(req.user.home_dir)}`,
    `export JUPYTER_BASE_URL=${shellQuote(session.base_url)}`,
    `export JUPYTER_TOKEN=${shellQuote(session.token)}`,
    `export REQUESTED_QUEUE=${shellQuote(session.queue)}`,
    `export REQUESTED_CPUS=${shellQuote(session.cpus)}`,
    `export REQUESTED_GPUS=${shellQuote(session.gpus)}`,
    `export REQUESTED_WALLTIME=${shellQuote(session.walltime)}`,
    session.dataset_path ? `export DATASET_PATH=${shellQuote(session.dataset_path)}` : 'unset DATASET_PATH',
    session.venv_path ? `export VENV_PATH=${shellQuote(session.venv_path)}` : 'unset VENV_PATH',
  ].join('\n');

  return `#!/bin/bash
set -u

${exports}
mkdir -p ${shellQuote(session.session_dir)}
touch "$NOTEBOOK_LOG" "$NOTEBOOK_ERR"
exec >>"$NOTEBOOK_LOG" 2>>"$NOTEBOOK_ERR"

STATUS="starting"
LAST_ERROR=""
PORT=""
NODE="$(hostname)"
EXIT_CODE="0"
STARTED_AT=""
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
    handle.write("\\n")
PY
  else
    cat >"$SESSION_JSON_PATH" <<EOF
{
  "session_key": "$SESSION_KEY",
  "job_id": "\${PBS_JOBID:-}",
  "status": "$STATUS",
  "node": "$NODE",
  "port": \${PORT:-null},
  "token": "$JUPYTER_TOKEN",
  "base_url": "$JUPYTER_BASE_URL",
  "project_dir": "$PROJECT_DIR",
  "notebook_path": "$NOTEBOOK_PATH",
  "notebook_relpath": "$NOTEBOOK_RELPATH",
  "dataset_path": "\${DATASET_PATH:-}",
  "venv_path": "\${VENV_PATH:-}",
  "queue": "$REQUESTED_QUEUE",
  "cpus": $REQUESTED_CPUS,
  "gpus": $REQUESTED_GPUS,
  "walltime": "$REQUESTED_WALLTIME",
  "last_error": "$LAST_ERROR",
  "updated_at": "$(date -Is)",
  "started_at": "\${STARTED_AT:-}"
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

probe_local_jupyter() {
  "$PYTHON_BIN" - "$PORT" "$JUPYTER_BASE_URL" "$JUPYTER_TOKEN" <<'PY'
import sys
import urllib.request

port = sys.argv[1]
base_url = sys.argv[2]
token = sys.argv[3]
url = f"http://127.0.0.1:{port}{base_url}api/status?token={token}"
try:
    with urllib.request.urlopen(url, timeout=3) as response:
        status = getattr(response, "status", 0)
        raise SystemExit(0 if 200 <= status < 400 else 1)
except Exception:
    raise SystemExit(1)
PY
}

echo "=========================================="
echo "Notebook session : $SESSION_KEY"
echo "Job ID           : \${PBS_JOBID:-}"
echo "Node             : $NODE"
echo "Notebook         : $NOTEBOOK_PATH"
echo "Dataset          : \${DATASET_PATH:-}"
echo "Virtualenv       : \${VENV_PATH:-}"
echo "Base URL         : $JUPYTER_BASE_URL"
echo "=========================================="

if [ ! -f "$NOTEBOOK_PATH" ]; then
  LAST_ERROR="Notebook file not found: $NOTEBOOK_PATH"
  STATUS="failed"
  write_session
  finish 2
fi

if [ -n "\${DATASET_PATH:-}" ] && [ ! -d "$DATASET_PATH" ]; then
  LAST_ERROR="Dataset folder not found: $DATASET_PATH"
  STATUS="failed"
  write_session
  finish 3
fi

if [ -n "\${VENV_PATH:-}" ] && [ ! -f "$VENV_PATH/bin/activate" ]; then
  LAST_ERROR="Virtualenv activate file not found: $VENV_PATH/bin/activate"
  STATUS="failed"
  write_session
  finish 4
fi

if [ -n "\${VENV_PATH:-}" ]; then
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

"$PYTHON_BIN" -m jupyter lab \\
  --no-browser \\
  --ip=127.0.0.1 \\
  --port="$PORT" \\
  --ServerApp.port_retries=0 \\
  --ServerApp.base_url="$JUPYTER_BASE_URL" \\
  --ServerApp.root_dir="$JUPYTER_ROOT" \\
  --ServerApp.token="$JUPYTER_TOKEN" \\
  --ServerApp.password='' \\
  --ServerApp.allow_remote_access=True \\
  --ServerApp.trust_xheaders=True &
JUPYTER_PID=$!

READY=0
for _ in $(seq 1 90); do
  if ! kill -0 "$JUPYTER_PID" 2>/dev/null; then
    wait "$JUPYTER_PID"
    RC=$?
    if [ "$RC" -ne 0 ] && [ -z "$LAST_ERROR" ]; then
      LAST_ERROR="Jupyter exited before it became ready"
    fi
    finish "$RC"
  fi
  if probe_local_jupyter; then
    READY=1
    STATUS="ready"
    LAST_ERROR=""
    write_session
    echo "Jupyter is ready on port $PORT"
    break
  fi
  sleep 2
done

if [ "$READY" -ne 1 ]; then
  LAST_ERROR="Timed out waiting for Jupyter to respond on port $PORT"
  STATUS="failed"
  write_session
  kill "$JUPYTER_PID" 2>/dev/null || true
  wait "$JUPYTER_PID" 2>/dev/null || true
  finish 7
fi

wait "$JUPYTER_PID"
RC=$?
finish "$RC"
`;
}

function buildPbsScript(session) {
  const resourceLine = session.gpus > 0
    ? `#PBS -l select=1:ncpus=${session.cpus}:ngpus=${session.gpus}`
    : `#PBS -l select=1:ncpus=${session.cpus}`;
  const wrapperOut = wrapperLogPath(session, 'out');
  const wrapperErr = wrapperLogPath(session, 'err');

  return `#!/bin/bash
#PBS -S /bin/bash
#PBS -N nb_${workspace.cleanSlug(session.project_slug).slice(0, 24)}
#PBS -q ${session.queue}
${resourceLine}
#PBS -l walltime=${session.walltime}
#PBS -o ${wrapperOut}
#PBS -e ${wrapperErr}

# Load user shell environment so module-loaded tools (python, jupyter, cuda, etc.) are in PATH
[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc" 2>/dev/null || true
[ -f "$HOME/.bash_profile" ] && source "$HOME/.bash_profile" 2>/dev/null || true

cd ${shellQuote(session.project_path)}
echo "Starting notebook session ${session.session_key}"
bash ${shellQuote(session.launch_script_path)}
RC=$?
echo "Notebook PBS wrapper finished with exit code \${RC}"
exit \${RC}
`;
}

async function probeJupyter(req, session) {
  if (ssh.MOCK) return { ok: true, statusCode: 200 };
  if (!session?.node || !session?.port || !session?.base_url || !session?.token) return { ok: false, error: 'Session has no port yet' };

  return new Promise((resolve) => {
    const targetPath = `${session.base_url}api/status?token=${encodeURIComponent(session.token)}`;
    const request = http.request({
      method: 'GET',
      path: targetPath,
      headers: {
        host: `127.0.0.1:${session.port}`,
        origin: `http://127.0.0.1:${session.port}`,
      },
      createConnection: (_opts, callback) => {
        ssh.forwardOut(req, session.node, session.port, '127.0.0.1', 0)
          .then((stream) => callback(null, stream))
          .catch((error) => callback(error));
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 500,
          statusCode: response.statusCode,
          body,
        });
      });
    });

    request.setTimeout(5000, () => request.destroy(new Error('Probe timed out')));
    request.on('error', (error) => resolve({ ok: false, error: error.message }));
    request.end();
  });
}

async function loadQstatInfo(req, pbsJobId) {
  if (!pbsJobId) return null;
  const result = await ssh.exec(req, activitySync.withPbsPath(`qstat -f ${pbsJobId}`));
  if (result.stderr && !result.stdout) return null;
  return parser.parseQstatF(result.stdout || '');
}

function deriveStatus(qstatInfo, sessionData, ready, currentStatus = '') {
  const jobState = String(qstatInfo?.job_state || '').trim();
  const fileStatus = String(sessionData?.status || '').trim();
  const current = String(currentStatus || '').trim();

  if (jobState === 'H') return 'held';
  if (jobState === 'Q') return 'queued';
  if (jobState === 'R') return (ready || fileStatus === 'ready') ? 'ready' : 'starting';
  if (jobState === 'E') return 'stopping';
  if (!jobState && ['stopped', 'failed'].includes(current)) {
    return current;
  }
  if (!jobState && ['queued', 'starting', 'ready', 'held', 'stopping'].includes(current)) {
    return fileStatus === 'failed' ? 'failed' : 'stopped';
  }
  if (fileStatus === 'failed') return 'failed';
  if (fileStatus === 'stopped') return 'stopped';
  if (fileStatus === 'starting') return 'starting';
  if (ready) return 'ready';
  return 'preparing';
}

async function syncSession(req, currentSession) {
  const session = currentSession?.session_key ? currentSession : getSessionByKey(req.user.id, currentSession);
  if (!session) return null;

  const [sessionData, qstatInfo] = await Promise.all([
    readSessionJson(req, session).catch(() => null),
    loadQstatInfo(req, session.pbs_job_id).catch(() => null),
  ]);

  const merged = { ...session };
  if (sessionData?.node) merged.node = sessionData.node;
  if (sessionData?.port) merged.port = Number(sessionData.port) || null;
  if (sessionData?.base_url) merged.base_url = sessionData.base_url;
  if (sessionData?.token) merged.token = sessionData.token;
  if (sessionData?.notebook_relpath) merged.notebook_relpath = sessionData.notebook_relpath;
  if (sessionData?.started_at) merged.started_at = sessionData.started_at;
  if (sessionData?.last_error) merged.last_error = sessionData.last_error;
  if (qstatInfo?.exec_host || qstatInfo?.comment) merged.node = parseNodeFromQstat(qstatInfo) || merged.node;

  let ready = false;
  if (String(qstatInfo?.job_state || '') === 'R' && merged.node && merged.port) {
    const probe = await probeJupyter(req, merged).catch((error) => ({ ok: false, error: error.message }));
    ready = Boolean(probe?.ok && probe.statusCode >= 200 && probe.statusCode < 400);
    if (!ready && !merged.last_error && probe?.error) merged.last_error = probe.error;
  }

  merged.status = deriveStatus(qstatInfo, sessionData, ready, session.status);
  merged.last_comment = String(qstatInfo?.comment || '').trim();
  merged.last_seen_at = new Date().toISOString();
  merged.open_url = openUrlFor(merged);
  if (merged.status === 'held' && !merged.last_error) {
    merged.last_error = merged.last_comment || 'Notebook job is held by PBS';
  }
  if ((merged.status === 'stopped' || merged.status === 'failed') && !merged.stopped_at) {
    merged.stopped_at = new Date().toISOString();
  }

  updateSession(merged.session_key, {
    status: merged.status,
    node: merged.node || null,
    port: merged.port || null,
    token: merged.token || null,
    base_url: merged.base_url || null,
    open_url: merged.open_url || null,
    last_error: merged.last_error || null,
    last_comment: merged.last_comment || null,
    started_at: merged.started_at || null,
    stopped_at: merged.stopped_at || null,
    last_seen_at: merged.last_seen_at,
  });

  return getSessionByKey(req.user.id, merged.session_key);
}

async function createNotebook(req, project, name) {
  const notebookName = cleanNotebookName(name);
  const dest = path.posix.join(project.notebook_dir, notebookName);
  await ssh.exec(req, `mkdir -p ${ssh.shellQuote(project.notebook_dir)}`);
  await ssh.writeFile(req, dest, Buffer.from(newNotebookTemplate(notebookName), 'utf8'));
  return {
    name: notebookName,
    path: dest,
    rel_path: path.posix.relative(project.notebook_dir, dest),
  };
}

async function readLog(req, session, which = 'out', maxBytes = 262144) {
  const target = which === 'err' ? session.error_path : session.log_path;
  const fallback = wrapperLogPath(session, which);
  const size = Math.min(Math.max(parseInt(maxBytes, 10) || 262144, 1024), 2 * 1024 * 1024);
  const result = await ssh.exec(
    req,
    `if test -f ${ssh.shellQuote(target)}; then printf '__HPCMGR_EXISTS__\\n__HPCMGR_SOURCE__:launcher\\n'; tail -c ${size} ${ssh.shellQuote(target)}; ` +
      `elif test -f ${ssh.shellQuote(fallback)}; then printf '__HPCMGR_EXISTS__\\n__HPCMGR_SOURCE__:wrapper\\n'; tail -c ${size} ${ssh.shellQuote(fallback)}; fi`
  );
  const raw = result.stdout || '';
  const exists = raw.startsWith('__HPCMGR_EXISTS__\n');
  const body = exists ? raw.slice('__HPCMGR_EXISTS__\n'.length) : '';
  const sourceMatch = body.match(/^__HPCMGR_SOURCE__:(launcher|wrapper)\n/);
  const source = sourceMatch ? sourceMatch[1] : 'launcher';
  return {
    path: exists && source === 'wrapper' ? fallback : target,
    exists,
    source,
    content: exists ? body.replace(/^__HPCMGR_SOURCE__:(launcher|wrapper)\n/, '') : '',
  };
}

module.exports = {
  cleanNotebookName,
  listSessions,
  getSessionByKey,
  insertSession,
  updateSession,
  deleteSession,
  createSessionRecord,
  writeSessionJson,
  readSessionJson,
  buildLaunchScript,
  buildPbsScript,
  probeJupyter,
  syncSession,
  createNotebook,
  readLog,
  openUrlFor,
  baseUrlFor,
};

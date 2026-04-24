'use strict';

const express = require('express');
const http = require('http');
const path = require('path');

const { requireAuth, requirePage } = require('../middleware/auth');
const ssh = require('../services/sshSession');
const activitySync = require('../services/activitySync');
const workspace = require('../services/workspace');
const notebooks = require('../services/notebooks');

function projectNotFound(res) {
  return res.status(404).json({ error: 'Project not found' });
}

async function loadProject(req, id) {
  return id ? workspace.getProject(req, id) : null;
}

async function ensureRemote(req, remotePath, { label, type = 'file' }) {
  if (!remotePath || ssh.MOCK) return;
  const testFlag = type === 'dir' ? '-d' : '-f';
  const result = await ssh.exec(req, `test ${testFlag} ${ssh.shellQuote(remotePath)} && echo ok || true`);
  if (!/ok/.test(result.stdout || '')) {
    throw new Error(`${label} does not exist on HPC: ${remotePath}`);
  }
}

function qsubViaShellCommand(baseDir, pbsScriptPath) {
  const parts = [`cd ${ssh.shellQuote(baseDir)}`];
  parts.push(activitySync.withPbsPath(`qsub ${ssh.shellQuote(pbsScriptPath)}`));
  return `/bin/bash -lc ${ssh.shellQuote(parts.join(' && '))}`;
}

function assertSessionDirIsSafe(session) {
  const expectedRoot = path.posix.join(session.project_path, 'sessions') + '/';
  const sessionDir = String(session.session_dir || '');
  if (!sessionDir.startsWith(expectedRoot)) {
    throw new Error(`Refusing to delete unexpected session path: ${sessionDir}`);
  }
}

function normalizeLocation(value) {
  if (!value) return value;
  return String(value).replace(/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i, '');
}

function unixText(value) {
  return String(value || '').replace(/\r\n?/g, '\n');
}

function rawHttpError(socket, status, message) {
  try {
    socket.write(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  } catch {}
  socket.destroy();
}

async function proxyHttpToSession(req, res) {
  let session = notebooks.getSessionByKey(req.user.id, req.params.sessionKey);
  if (!session) return res.status(404).send('Notebook session not found');
  if (!session.node || !session.port || session.status !== 'ready') {
    session = await notebooks.syncSession(req, session);
  }
  if (!session || session.status !== 'ready' || !session.node || !session.port) {
    return res.status(503).send('Notebook session is not ready yet');
  }

  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${session.port}`;
  if (headers.origin) headers.origin = `http://127.0.0.1:${session.port}`;
  delete headers.connection;
  delete headers['content-length'];

  const proxyReq = http.request({
    method: req.method,
    path: req.originalUrl,
    headers,
    createConnection: (_opts, callback) => {
      ssh.forwardOut(req, session.node, session.port, '127.0.0.1', 0)
        .then((stream) => callback(null, stream))
        .catch((error) => callback(error));
    },
  }, (proxyRes) => {
    const responseHeaders = { ...proxyRes.headers };
    if (responseHeaders.location) responseHeaders.location = normalizeLocation(responseHeaders.location);
    res.status(proxyRes.statusCode || 502);
    for (const [key, value] of Object.entries(responseHeaders)) {
      if (value == null) continue;
      res.setHeader(key, value);
    }
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (error) => {
    if (!res.headersSent) res.status(502).send(`Notebook proxy error: ${error.message}`);
    else res.destroy(error);
  });

  req.on('data', (chunk) => proxyReq.write(chunk));
  req.on('end', () => proxyReq.end());
  req.on('error', (error) => proxyReq.destroy(error));
}

async function handleProxyUpgrade(req, socket, head) {
  const match = String(req.url || '').match(/^\/notebook-proxy\/([^/]+)(\/.*)?$/);
  if (!match) return false;

  const sessionKeyValue = decodeURIComponent(match[1]);
  let session = notebooks.getSessionByKey(req.user?.id, sessionKeyValue);
  if (!session) {
    rawHttpError(socket, 404, 'Notebook session not found');
    return true;
  }
  if (!session.node || !session.port || session.status !== 'ready') {
    session = await notebooks.syncSession(req, session);
  }
  if (!session || session.status !== 'ready' || !session.node || !session.port) {
    rawHttpError(socket, 503, 'Notebook session is not ready yet');
    return true;
  }

  try {
    const stream = await ssh.forwardOut(req, session.node, session.port, '127.0.0.1', 0);
    const headers = { ...req.headers, host: `127.0.0.1:${session.port}` };
    if (headers.origin) headers.origin = `http://127.0.0.1:${session.port}`;

    const requestLines = [
      `${req.method} ${req.url} HTTP/${req.httpVersion}`,
      ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
      '',
      '',
    ];
    stream.write(requestLines.join('\r\n'));
    if (head && head.length) stream.write(head);

    socket.on('error', () => stream.destroy());
    stream.on('error', () => socket.destroy());
    socket.pipe(stream).pipe(socket);
    return true;
  } catch (error) {
    rawHttpError(socket, 502, `Notebook websocket proxy error: ${error.message}`);
    return true;
  }
}

function createNotebooksRouter() {
  const router = express.Router();

  router.get('/sessions', requireAuth, async (req, res) => {
    try {
      const projectSlug = String(req.query.project || '').trim();
      const list = notebooks.listSessions(req.user.id, { projectSlug, limit: req.query.limit });
      const synced = [];
      for (const session of list) {
        synced.push(req.query.sync === '0' ? session : (await notebooks.syncSession(req, session)));
      }
      res.json({ sessions: synced });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/create', requireAuth, express.json(), async (req, res) => {
    try {
      const project = await loadProject(req, req.body?.project_id);
      if (!project) return projectNotFound(res);
      const created = await notebooks.createNotebook(req, project, req.body?.name || 'Untitled.ipynb');
      res.json({ ok: true, notebook: created, tree: await workspace.projectTree(req, project) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/launch', requireAuth, express.json(), async (req, res) => {
    try {
      const project = await loadProject(req, req.body?.project_id);
      if (!project) return projectNotFound(res);

      const record = notebooks.createSessionRecord(req, project, {
        notebookPath: req.body?.notebook_path,
        datasetPath: req.body?.dataset_path || '',
        venvPath: req.body?.venv_path || '',
        computeType: req.body?.compute_type || 'gpu',
        queue: req.body?.queue || '',
        cpus: req.body?.cpus || '',
        gpus: req.body?.gpus || '',
        walltime: req.body?.walltime || '',
      });

      await ensureRemote(req, record.notebook_path, { label: 'Notebook', type: 'file' });
      if (record.dataset_path) await ensureRemote(req, record.dataset_path, { label: 'Dataset folder', type: 'dir' });
      if (record.venv_path) await ensureRemote(req, path.posix.join(record.venv_path, 'bin', 'activate'), { label: 'Virtualenv', type: 'file' });

      await ssh.exec(req, `mkdir -p ${ssh.shellQuote(record.session_dir)}`);
      await notebooks.writeSessionJson(req, record, {
        session_key: record.session_key,
        status: 'preparing',
        project_dir: record.project_path,
        notebook_path: record.notebook_path,
        notebook_relpath: record.notebook_relpath,
        dataset_path: record.dataset_path,
        venv_path: record.venv_path,
        base_url: record.base_url,
        token: record.token,
        queue: record.queue,
        cpus: record.cpus,
        gpus: record.gpus,
        walltime: record.walltime,
        last_error: '',
        updated_at: new Date().toISOString(),
      });

      const launchScript = unixText(notebooks.buildLaunchScript(req, record));
      const pbsScript = unixText(notebooks.buildPbsScript(record));
      await ssh.writeFile(req, record.launch_script_path, Buffer.from(launchScript, 'utf8'), 0o755);
      await ssh.writeFile(req, record.pbs_script_path, Buffer.from(pbsScript, 'utf8'), 0o755);
      const wrapperOut = path.posix.join(record.project_path, 'logs', `${record.session_key}.pbs-wrapper.log`);
      const wrapperErr = path.posix.join(record.project_path, 'logs', `${record.session_key}.pbs-wrapper.err`);
      await ssh.exec(
        req,
        [
          `mkdir -p ${ssh.shellQuote(record.session_dir)}`,
          `mkdir -p ${ssh.shellQuote(path.posix.join(record.project_path, 'logs'))}`,
          `test -s ${ssh.shellQuote(record.launch_script_path)}`,
          `test -s ${ssh.shellQuote(record.pbs_script_path)}`,
          `touch ${ssh.shellQuote(record.log_path)} ${ssh.shellQuote(record.error_path)} ${ssh.shellQuote(wrapperOut)} ${ssh.shellQuote(wrapperErr)}`,
          'sleep 1',
        ].join(' && ')
      );

      const inserted = notebooks.insertSession(record);
      const submitCommand = qsubViaShellCommand(project.project_dir, record.pbs_script_path);
      const qsub = await activitySync.runRecorded(req, submitCommand, {
        label: `qsub ${record.pbs_script_path}`,
        cwd: project.project_dir,
      });
      if (qsub.stderr && !qsub.stdout.trim()) {
        notebooks.updateSession(record.session_key, {
          status: 'failed',
          last_error: qsub.stderr,
          last_seen_at: new Date().toISOString(),
        });
        return res.status(500).json({ error: activitySync.friendlyCommandWarning('qsub', qsub.stderr), session: notebooks.getSessionByKey(req.user.id, record.session_key) });
      }

      const pbsJobId = String(qsub.stdout || '').trim().split('\n').pop().trim();
      notebooks.updateSession(record.session_key, {
        pbs_job_id: pbsJobId,
        status: 'queued',
        last_seen_at: new Date().toISOString(),
      });
      const fresh = await notebooks.syncSession(req, record.session_key);
      res.json({
        ok: true,
        session: fresh,
        submit_command: `qsub ${record.pbs_script_path}`,
      });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/:sessionKey', requireAuth, async (req, res) => {
    try {
      const session = await notebooks.syncSession(req, req.params.sessionKey);
      if (!session) return res.status(404).json({ error: 'Notebook session not found' });
      res.json({ session });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:sessionKey/refresh', requireAuth, async (req, res) => {
    try {
      const session = await notebooks.syncSession(req, req.params.sessionKey);
      if (!session) return res.status(404).json({ error: 'Notebook session not found' });
      res.json({ session });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/:sessionKey/stop', requireAuth, async (req, res) => {
    try {
      const session = notebooks.getSessionByKey(req.user.id, req.params.sessionKey);
      if (!session) return res.status(404).json({ error: 'Notebook session not found' });
      if (session.pbs_job_id) {
        const result = await activitySync.runRecorded(req, activitySync.withPbsPath(`qdel ${session.pbs_job_id}`), {
          label: `qdel ${session.pbs_job_id}`,
          cwd: session.project_path,
        });
        if (result.stderr && !/Unknown Job|does not exist/i.test(result.stderr)) {
          return res.status(500).json({ error: result.stderr });
        }
      }
      notebooks.updateSession(session.session_key, {
        status: 'stopped',
        stopped_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
      });
      res.json({ ok: true, session: await notebooks.syncSession(req, session.session_key) || notebooks.getSessionByKey(req.user.id, session.session_key) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.delete('/:sessionKey', requireAuth, async (req, res) => {
    try {
      const session = notebooks.getSessionByKey(req.user.id, req.params.sessionKey);
      if (!session) return res.status(404).json({ error: 'Notebook session not found' });

      if (session.pbs_job_id && !['stopped', 'failed'].includes(String(session.status || ''))) {
        const result = await activitySync.runRecorded(req, activitySync.withPbsPath(`qdel ${session.pbs_job_id}`), {
          label: `qdel ${session.pbs_job_id}`,
          cwd: session.project_path,
        });
        if (result.stderr && !/Unknown Job|does not exist/i.test(result.stderr)) {
          return res.status(500).json({ error: result.stderr });
        }
      }

      if (session.session_dir && !ssh.MOCK) {
        assertSessionDirIsSafe(session);
        await ssh.exec(req, `if test -d ${ssh.shellQuote(session.session_dir)}; then rm -rf ${ssh.shellQuote(session.session_dir)}; fi`);
      }

      notebooks.deleteSession(session.session_key, req.user.id);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/:sessionKey/log', requireAuth, async (req, res) => {
    try {
      const session = notebooks.getSessionByKey(req.user.id, req.params.sessionKey);
      if (!session) return res.status(404).json({ error: 'Notebook session not found' });
      const which = req.query.which === 'err' ? 'err' : 'out';
      res.json(await notebooks.readLog(req, session, which, req.query.maxBytes));
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  return router;
}

function createNotebookProxyRouter() {
  const router = express.Router();
  router.use('/:sessionKey', requirePage, proxyHttpToSession);
  return router;
}

module.exports = {
  createNotebooksRouter,
  createNotebookProxyRouter,
  handleProxyUpgrade,
};

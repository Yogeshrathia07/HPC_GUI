'use strict';

const express = require('express');
const path = require('path');

const db = require('../db/init');
const pbs = require('../services/pbs');
const parser = require('../services/parser');
const ssh = require('../services/sshSession');
const activitySync = require('../services/activitySync');
const workspace = require('../services/workspace');
const { requireAuth } = require('../middleware/auth');

function remoteInsideHome(user, input) {
  return ssh.remoteHomePath(user, input || user.home_dir);
}

function isInsideHome(user, remotePath) {
  const home = String(user.home_dir || '').replace(/\/+$/, '');
  const normalized = path.posix.normalize(remotePath || '');
  return normalized === home || normalized.startsWith(`${home}/`);
}

function resolveJobPath(user, baseDir, input, { required = false, label = 'path' } = {}) {
  const raw = String(input || '').trim();
  if (!raw) {
    if (required) throw new Error(`${label} is required`);
    return null;
  }

  const resolved = raw.startsWith('/') || raw.startsWith('~/') || raw === '~'
    ? ssh.remoteHomePath(user, raw)
    : path.posix.normalize(path.posix.join(baseDir, raw));

  if (!isInsideHome(user, resolved)) {
    throw new Error(`${label} must stay inside your HPC home directory`);
  }
  return resolved;
}

function assertSubmitName(name) {
  if (!/^[\w\-.]{1,60}$/.test(name || '')) throw new Error('Invalid job name');
  return name;
}

function normalizeCustomPbsScript(value) {
  const raw = String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!raw.trim()) return null;
  if (raw.includes('\0')) throw new Error('PBS script contains unsupported characters');
  if (Buffer.byteLength(raw, 'utf8') > 1024 * 1024) throw new Error('PBS script is too large');
  return raw.endsWith('\n') ? raw : `${raw}\n`;
}

function pbsDirectivePath(user, baseDir, script, flag) {
  const match = String(script || '').match(new RegExp(`^\\s*#PBS\\s+-${flag}\\s+(.+?)\\s*$`, 'm'));
  if (!match) return null;
  let raw = match[1].trim().replace(/^['"]|['"]$/g, '');
  if (!raw || raw.includes('$')) return null;
  const resolved = raw.startsWith('/') || raw.startsWith('~/') || raw === '~'
    ? ssh.remoteHomePath(user, raw)
    : path.posix.normalize(path.posix.join(baseDir, raw));
  if (!isInsideHome(user, resolved)) {
    throw new Error(`#PBS -${flag} path must stay inside your HPC home directory`);
  }
  return resolved;
}

function outputPathsFromScript(user, baseDir, script, logDir, name) {
  return {
    outPath: pbsDirectivePath(user, baseDir, script, 'o') || path.posix.join(logDir, `${name}.o`),
    errPath: pbsDirectivePath(user, baseDir, script, 'e') || path.posix.join(logDir, `${name}.e`),
  };
}

async function ensureRemotePath(req, remotePath, { label, kind = 'path' }) {
  if (ssh.MOCK) return;
  const testFlag = kind === 'file' ? '-f' : kind === 'dir' ? '-d' : '-e';
  const result = await ssh.exec(req, `test ${testFlag} ${ssh.shellQuote(remotePath)} && echo ok || true`);
  if (!/ok/.test(result.stdout || '')) {
    throw new Error(`${label} does not exist on HPC: ${remotePath}`);
  }
}

function pbsPathFromField(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const remotePath = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
  if (!remotePath.startsWith('/')) return null;
  return path.posix.normalize(remotePath);
}

async function loadQstatInfo(req, pbsId) {
  const result = await ssh.exec(req, activitySync.withPbsPath(`qstat -f ${pbsId}`));
  if (result.stderr && !result.stdout) return null;
  return parser.parseQstatF(result.stdout || '');
}

async function ensureVirtualenv(req, venvPath) {
  if (!venvPath) return;
  const check = await ssh.exec(req, `test -f ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))} && echo ok || true`);
  if (!/ok/.test(check.stdout || '')) {
    throw new Error('Selected virtualenv must contain bin/activate');
  }
}

function qsubViaShellCommand(baseDir, remoteScriptPath, venvPath = null) {
  const parts = [
    `cd ${ssh.shellQuote(baseDir)}`,
  ];
  if (venvPath) {
    parts.push(`source ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))}`);
  }
  parts.push(activitySync.withPbsPath(`qsub ${ssh.shellQuote(remoteScriptPath)}`));
  return `/bin/bash -lc ${ssh.shellQuote(parts.join(' && '))}`;
}

async function resolveVenv(req, baseDir, mode, input) {
  const selectedMode = ['none', 'project', 'custom'].includes(mode) ? mode : (input ? 'custom' : 'none');
  if (selectedMode === 'none') return { venvMode: 'none', venvPath: null };

  if (selectedMode === 'project') {
    if (input) {
      const venvPath = resolveJobPath(req.user, baseDir, input, { label: 'virtualenv path' });
      return { venvMode: 'project', venvPath };
    }
    for (const name of ['.venv', 'venv', 'env']) {
      const candidate = path.posix.join(baseDir, name);
      const check = await ssh.exec(req, `test -f ${ssh.shellQuote(path.posix.join(candidate, 'bin', 'activate'))} && echo ok || true`);
      if (/ok/.test(check.stdout || '')) return { venvMode: 'project', venvPath: candidate };
    }
    return { venvMode: 'project', venvPath: path.posix.join(baseDir, '.venv') };
  }

  const venvPath = resolveJobPath(req.user, baseDir, input, { required: true, label: 'virtualenv path' });
  return { venvMode: 'custom', venvPath };
}

function runFolderName(name) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${String(name || 'job').replace(/[^\w.\-]+/g, '_')}_${stamp}`;
}

function runScriptPathFromScript(user, baseDir, script) {
  const match = String(script || '').match(/^\s*(?:bash|\/bin\/bash)\s+(.+?)\s*$/m);
  if (!match) return null;
  let raw = match[1].trim().replace(/^['"]|['"]$/g, '');
  if (!raw || raw.includes('$')) return null;
  const resolved = raw.startsWith('/') || raw.startsWith('~/') || raw === '~'
    ? ssh.remoteHomePath(user, raw)
    : path.posix.normalize(path.posix.join(baseDir, raw));
  if (!isInsideHome(user, resolved)) {
    throw new Error('run.sh path in PBS script must stay inside your HPC home directory');
  }
  return resolved;
}

async function resolveProject(req, projectId) {
  if (!projectId) return null;
  const fsProject = await workspace.getProject(req, projectId).catch(() => null);
  if (fsProject) return { ...fsProject, source: 'workspace' };
  const dbProject = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(projectId, req.user.id);
  return dbProject ? { ...dbProject, project_dir: dbProject.path, source: 'database' } : null;
}

module.exports = function createJobsRouter() {
  const router = express.Router();

  router.get('/', requireAuth, async (req, res) => {
    try {
      const command = `qstat -u ${ssh.shellQuote(req.user.hpc_username)}`;
      const result = await ssh.exec(req, activitySync.withPbsPath(command));
      if (result.stderr && !result.stdout) {
        return res.status(500).json({ error: activitySync.friendlyCommandWarning(`qstat -u ${req.user.hpc_username}`, result.stderr) });
      }
      const jobs = parser.parseQstatA(result.stdout);
      activitySync.upsertJobsFromQstat(req.user, jobs, 'jobs_refresh');
      const enriched = jobs.map(j => {
        const row = db.prepare(`
          SELECT j.*, p.name AS project_name, p.slug AS project_slug, p.path AS project_path
          FROM jobs j
          LEFT JOIN projects p ON p.id = j.project_id
          WHERE j.pbs_job_id = ? AND j.user_id = ?
        `)
          .get(j.pbs_job_id, req.user.id);
        return {
          ...j,
          db: row ? {
            id: row.id,
            project_id: row.project_id,
            project_name: row.project_name || row.project_slug,
            project_slug: row.project_slug,
            project_path: row.project_path || row.base_dir,
            submitted_from: row.submitted_from,
            script_path: row.script_path,
            base_dir: row.base_dir,
            output_path: row.output_path,
            error_path: row.error_path,
            output_dir: row.output_dir,
            log_dir: row.log_dir,
            submitted_at: row.submitted_at,
            started_at: row.started_at,
          } : null,
        };
      });
      res.json({ jobs: enriched, command, raw: result.stdout || '', stderr: result.stderr || '' });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  router.post('/preview', requireAuth, express.json(), async (req, res) => {
    try {
      const b = req.body || {};
      const project = await resolveProject(req, b.project_id);
      if (b.project_id && !project) return res.status(404).json({ error: 'Project not found' });
      const runName = runFolderName(b.name || 'job');
      const baseDir = remoteInsideHome(req.user, b.base_dir || project?.project_dir || project?.path || req.user.home_dir);
      const scriptPath = resolveJobPath(req.user, baseDir, b.script_path, { required: true, label: 'script path' });
      const datasetPath = resolveJobPath(req.user, baseDir, b.dataset_path, { required: true, label: 'dataset path' });
      const databasePath = resolveJobPath(req.user, baseDir, b.database_path, { label: 'database path' });
      const logDir = remoteInsideHome(req.user, b.log_dir || path.posix.join(baseDir, 'logs', runName));
      const outputDir = remoteInsideHome(req.user, b.output_dir || path.posix.join(baseDir, 'outputs', runName));
      const runDir = remoteInsideHome(req.user, b.run_dir || path.posix.join(baseDir, 'runs', runName));
      const runScriptPath = path.posix.join(runDir, 'run.sh');
      const { venvMode, venvPath } = await resolveVenv(req, baseDir, b.venv_mode, b.venv_path);
      const script = pbs.buildPbsScript({
        name: b.name,
        queue: b.queue || req.user.default_queue || 'gpu',
        gpus: b.gpus ?? req.user.default_gpus ?? 1,
        walltime: b.walltime || req.user.default_walltime || '04:00:00',
        baseDir,
        venvMode,
        venvPath,
        scriptPath,
        datasetPath,
        databasePath,
        logDir,
        outputDir,
        codeDir: project?.code_dir || path.posix.join(baseDir, 'code'),
        notebookDir: project?.notebook_dir,
        envDir: project?.env_dir,
        joinLogs: Boolean(b.join_logs),
        scriptType: b.script_type || 'python',
        runScriptPath,
      });
      const runScript = pbs.buildRunScript({
        name: b.name,
        queue: b.queue || req.user.default_queue || 'gpu',
        gpus: b.gpus ?? req.user.default_gpus ?? 1,
        walltime: b.walltime || req.user.default_walltime || '04:00:00',
        baseDir,
        venvMode,
        venvPath,
        scriptPath,
        datasetPath,
        databasePath,
        logDir,
        outputDir,
        codeDir: project?.code_dir || path.posix.join(baseDir, 'code'),
        notebookDir: project?.notebook_dir,
        envDir: project?.env_dir,
        scriptType: b.script_type || 'python',
      });
      res.json({ script, run_script: runScript, run_script_path: runScriptPath, run_dir: runDir });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  router.post('/submit', requireAuth, express.json(), async (req, res) => {
    try {
      const {
        name, script_path, base_dir, queue, gpus, walltime,
        script_type = 'python', venv_path, venv_mode,
        dataset_path, database_path, project_id,
        join_logs, pbs_script,
      } = req.body || {};

      const project = await resolveProject(req, project_id);
      if (project_id && !project) return res.status(404).json({ error: 'Project not found' });

      assertSubmitName(name);
      const finalQueue = queue || req.user.default_queue || 'gpu';
      const finalWalltime = walltime || req.user.default_walltime || '04:00:00';
      const finalGpus = gpus ?? req.user.default_gpus ?? 1;
      if (!/^[\w-]+$/.test(finalQueue)) throw new Error('Invalid queue');
      if (!/^\d{1,3}:\d{2}:\d{2}$/.test(finalWalltime)) throw new Error('Invalid walltime (HH:MM:SS)');

      const runName = runFolderName(name);
      const baseDir = remoteInsideHome(req.user, base_dir || project?.project_dir || project?.path || req.user.home_dir);
      const scriptPath = resolveJobPath(req.user, baseDir, script_path, { required: true, label: 'script path' });
      const datasetPath = resolveJobPath(req.user, baseDir, dataset_path, { required: true, label: 'dataset path' });
      const databasePath = resolveJobPath(req.user, baseDir, database_path, { label: 'database path' });
      const logDir = path.posix.join(baseDir, 'logs', runName);
      const outputDir = path.posix.join(baseDir, 'outputs', runName);
      const runDir = path.posix.join(baseDir, 'runs', runName);
      const defaultRunScriptPath = path.posix.join(runDir, 'run.sh');
      const { venvMode, venvPath } = await resolveVenv(req, baseDir, venv_mode, venv_path);
      await ensureRemotePath(req, scriptPath, { label: 'Runnable file', kind: 'file' });
      await ensureRemotePath(req, datasetPath, { label: 'Dataset folder', kind: 'dir' });
      if (venvMode !== 'none') await ensureVirtualenv(req, venvPath);

      const customPbsScript = normalizeCustomPbsScript(pbs_script);
      const runScriptPath = customPbsScript
        ? (runScriptPathFromScript(req.user, baseDir, customPbsScript) || defaultRunScriptPath)
        : defaultRunScriptPath;
      const runScript = pbs.buildRunScript({
        name,
        queue: finalQueue,
        gpus: finalGpus,
        walltime: finalWalltime,
        baseDir,
        venvMode,
        venvPath,
        scriptPath,
        datasetPath,
        databasePath,
        logDir,
        outputDir,
        codeDir: project?.code_dir || path.posix.join(baseDir, 'code'),
        notebookDir: project?.notebook_dir,
        envDir: project?.env_dir,
        scriptType: script_type,
      });
      const pbsScript = customPbsScript || pbs.buildPbsScript({
        name,
        queue: finalQueue,
        gpus: finalGpus,
        walltime: finalWalltime,
        baseDir,
        venvMode,
        venvPath,
        scriptPath,
        datasetPath,
        databasePath,
        logDir,
        outputDir,
        codeDir: project?.code_dir || path.posix.join(baseDir, 'code'),
        notebookDir: project?.notebook_dir,
        envDir: project?.env_dir,
        joinLogs: Boolean(join_logs),
        scriptType: script_type,
        runScriptPath,
      });

      const remoteScriptPath = path.posix.join(runDir, `${name}.pbs`);
      await ssh.exec(req, `mkdir -p ${[
        baseDir,
        logDir,
        outputDir,
        runDir,
        path.posix.dirname(runScriptPath),
        path.posix.dirname(remoteScriptPath),
      ].map(p => ssh.shellQuote(p)).join(' ')}`);
      await ssh.writeFile(req, runScriptPath, Buffer.from(runScript.replace(/\r\n?/g, '\n'), 'utf8'), 0o755);
      await ssh.writeFile(req, remoteScriptPath, Buffer.from(pbsScript.replace(/\r\n?/g, '\n'), 'utf8'), 0o755);
      const submitCommand = qsubViaShellCommand(baseDir, remoteScriptPath, venvPath);
      const qsub = await activitySync.runRecorded(req, submitCommand, {
        label: `qsub ${remoteScriptPath}`,
        cwd: baseDir,
        projectId: project?.source === 'database' ? project.id : null,
      });
      if (qsub.stderr && !qsub.stdout.trim()) {
        return res.status(500).json({ error: activitySync.friendlyCommandWarning('qsub', qsub.stderr), script: pbsScript });
      }

      const pbsJobId = qsub.stdout.trim().split('\n').pop().trim();
      pbs.assertPbsId(pbsJobId);
      const { outPath, errPath } = outputPathsFromScript(req.user, baseDir, pbsScript, logDir, name);

      const info = db.prepare(`
        INSERT INTO jobs
          (pbs_job_id, user_id, name, script_path, base_dir, queue, gpus, walltime,
           status, pbs_script, output_path, error_path, project_id, project_slug, dataset_path,
           database_path, env_file_path, output_dir, log_dir, run_name, venv_mode, venv_path,
           submitted_from, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Q', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'app', datetime('now'))
      `).run(
        pbsJobId, req.user.id, name, scriptPath, baseDir,
        finalQueue, finalGpus, finalWalltime, pbsScript, outPath, errPath,
        project?.source === 'database' ? project.id : null,
        project?.slug || null,
        datasetPath, databasePath, null, outputDir, logDir, runName, venvMode, venvPath
      );

      res.json({
        ok: true,
        id: info.lastInsertRowid,
        pbs_job_id: pbsJobId,
        script_path: remoteScriptPath,
        output_path: outPath,
        error_path: errPath,
        output_dir: outputDir,
        log_dir: logDir,
        run_dir: runDir,
        run_script_path: runScriptPath,
        submit_command: `qsub ${remoteScriptPath}`,
        log_url: `/jobs#${encodeURIComponent(pbsJobId)}`,
        custom_pbs_script: Boolean(customPbsScript),
      });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  router.delete('/:pbsId', requireAuth, async (req, res) => {
    try {
      pbs.assertPbsId(req.params.pbsId);
      const row = db.prepare('SELECT user_id FROM jobs WHERE pbs_job_id = ?').get(req.params.pbsId);
      if (row && row.user_id !== req.user.id) return res.status(403).json({ error: 'not your job' });
      const result = await ssh.exec(req, activitySync.withPbsPath(`qdel ${req.params.pbsId}`));
      if (result.stderr && !/Unknown Job|does not exist/i.test(result.stderr)) {
        return res.status(500).json({ error: activitySync.friendlyCommandWarning(`qdel ${req.params.pbsId}`, result.stderr) });
      }
      res.json({ ok: true, output: result.stdout || result.stderr });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  router.get('/history', requireAuth, (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
    const statusFilter = req.query.status;
    let q = 'SELECT * FROM jobs WHERE user_id = ?';
    const params = [req.user.id];
    if (statusFilter) { q += ' AND status = ?'; params.push(statusFilter); }
    q += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);
    res.json({ jobs: db.prepare(q).all(...params) });
  });

  router.get('/:pbsId/log', requireAuth, async (req, res) => {
    try {
      pbs.assertPbsId(req.params.pbsId);
      const which = req.query.which === 'err' ? 'err' : 'out';
      const row = db.prepare('SELECT * FROM jobs WHERE pbs_job_id = ?').get(req.params.pbsId);
      if (row && row.user_id !== req.user.id) return res.status(403).json({ error: 'not your job' });

      let p = row ? (which === 'err' ? row.error_path : row.output_path) : null;
      if (!p) {
        const info = await loadQstatInfo(req, req.params.pbsId);
        if (!info) return res.status(404).json({ error: 'job log path not available yet' });
        const owner = String(info.Job_Owner || '');
        if (!row && !owner.startsWith(`${req.user.hpc_username}@`)) {
          return res.status(403).json({ error: 'not your job' });
        }
        p = pbsPathFromField(which === 'err' ? info.Error_Path : info.Output_Path);
        if (p && row) {
          db.prepare(`UPDATE jobs SET ${which === 'err' ? 'error_path' : 'output_path'} = ? WHERE id = ?`).run(p, row.id);
        }
      }

      if (!p) return res.status(404).json({ error: 'job log path not available yet' });
      if (!isInsideHome(req.user, p)) return res.status(403).json({ error: 'job log is outside your HPC home directory' });
      const max = Math.min(parseInt(req.query.maxBytes, 10) || 200 * 1024, 5 * 1024 * 1024);
      const quotedPath = ssh.shellQuote(p);
      const result = await ssh.exec(req, `if test -f ${quotedPath}; then printf '__HPCMGR_EXISTS__\\n'; tail -c ${max} ${quotedPath}; fi`);
      const raw = result.stdout || '';
      const exists = raw.startsWith('__HPCMGR_EXISTS__\n');
      const content = exists ? raw.slice('__HPCMGR_EXISTS__\n'.length) : '';
      res.json({
        content,
        path: p,
        exists,
        summary: parser.summarizeLog(content),
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  router.get('/:pbsId/full', requireAuth, async (req, res) => {
    try {
      pbs.assertPbsId(req.params.pbsId);
      const result = await ssh.exec(req, activitySync.withPbsPath(`qstat -f ${req.params.pbsId}`));
      if (result.stderr && !result.stdout) {
        return res.status(500).json({ error: activitySync.friendlyCommandWarning(`qstat -f ${req.params.pbsId}`, result.stderr) });
      }
      res.json({ info: parser.parseQstatF(result.stdout), raw: result.stdout });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  return router;
};

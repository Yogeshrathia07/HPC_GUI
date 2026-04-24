'use strict';

const path = require('path');

const db = require('../db/init');
const parser = require('./parser');
const ssh = require('./sshSession');
const workspace = require('./workspace');

const PBS_PATH_PREFIX = 'PATH="/opt/pbs/bin:/usr/local/pbs/bin:/usr/pbs/bin:$PATH"';

function withPbsPath(command) {
  return `${PBS_PATH_PREFIX} ${command}`;
}

function friendlyCommandWarning(label, stderr) {
  const text = String(stderr || '').trim();
  if (!text) return '';
  if (/command not found|not recognized/i.test(text) && /\b(qstat|pbsnodes|qsub|qdel)\b/i.test(text)) {
    return `${label}: PBS commands are not available in this SSH shell. Connect to the HPC login/management node or add PBS binaries, usually /opt/pbs/bin, to PATH.`;
  }
  return `${label}: ${text}`;
}

function saveCommand(userId, { projectId = null, command, cwd = null, stdout = '', stderr = '', code = null, parsedIntoJobs = 0 }) {
  const info = db.prepare(`
    INSERT INTO command_history
      (user_id, project_id, command, cwd, stdout, stderr, exit_code, parsed_into_jobs)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId,
    projectId || null,
    command,
    cwd || null,
    stdout || '',
    stderr || '',
    code == null ? null : Number(code),
    parsedIntoJobs || 0
  );
  return info.lastInsertRowid;
}

function recentCommands(userId, limit = 8) {
  return db.prepare(`
    SELECT id, command, cwd, stderr, exit_code, parsed_into_jobs, created_at
    FROM command_history
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(userId, Math.min(Math.max(parseInt(limit, 10) || 8, 1), 30));
}

function upsertJobsFromQstat(user, jobs, source = 'cluster_sync') {
  let changed = 0;
  for (const job of jobs || []) {
    if (!job || job.user !== user.hpc_username) continue;

    const existing = db.prepare('SELECT * FROM jobs WHERE pbs_job_id = ?').get(job.pbs_job_id);
    if (existing && existing.user_id !== user.id) continue;

    if (existing) {
      db.prepare(`
        UPDATE jobs SET
          name = ?,
          queue = ?,
          walltime = ?,
          status = ?,
          submitted_from = COALESCE(submitted_from, ?),
          last_seen_at = datetime('now')
        WHERE id = ?
      `).run(
        job.name || existing.name || 'external_job',
        job.queue || existing.queue,
        job.req_time || existing.walltime,
        job.status || existing.status,
        existing.submitted_from || source,
        existing.id
      );
    } else {
      db.prepare(`
        INSERT INTO jobs
          (pbs_job_id, user_id, name, queue, walltime, status, submitted_from, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(
        job.pbs_job_id,
        user.id,
        job.name || 'external_job',
        job.queue || null,
        job.req_time || null,
        job.status || null,
        'external_terminal'
      );
    }
    changed++;
  }
  return changed;
}

async function runRecorded(req, command, options = {}) {
  const result = await ssh.exec(req, command, { timeoutMs: options.timeoutMs || 30000 });
  const parsedJobs = options.parseQstat ? parser.parseQstatA(result.stdout || '') : [];
  const parsedIntoJobs = options.parseQstat
    ? upsertJobsFromQstat(req.user, parsedJobs, options.source || 'terminal_command')
    : 0;
  const historyId = saveCommand(req.user.id, {
    projectId: options.projectId,
    command: options.label || command,
    cwd: options.cwd,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    code: result.code,
    parsedIntoJobs,
  });

  return {
    ...result,
    command: options.label || command,
    history_id: historyId,
    parsed_jobs: parsedJobs,
    parsed_into_jobs: parsedIntoJobs,
  };
}

function hpcWebDir(user) {
  return workspace.rootDir(user);
}

async function scanProjectFolders(req) {
  const scanned = await workspace.listProjects(req);
  return { projects: scanned.projects, hpc_web_dir: scanned.workspace_dir, stderr: '' };
}

function summarize(nodes, allJobs, user) {
  let total_gpus = 0;
  let used_gpus = 0;
  let total_cpus = 0;
  let used_cpus = 0;

  for (const n of nodes || []) {
    total_gpus += n.ngpus_avail || 0;
    used_gpus += n.ngpus_assigned || 0;
    total_cpus += n.ncpus_avail || 0;
    used_cpus += n.ncpus_assigned || 0;
  }

  const myJobs = (allJobs || []).filter(j => j.user === user.hpc_username);
  return {
    nodes: (nodes || []).length,
    total_gpus,
    used_gpus,
    free_gpus: Math.max(total_gpus - used_gpus, 0),
    total_cpus,
    used_cpus,
    running: (allJobs || []).filter(j => j.status === 'R').length,
    queued: (allJobs || []).filter(j => j.status === 'Q').length,
    held: (allJobs || []).filter(j => j.status === 'H').length,
    my_running: myJobs.filter(j => j.status === 'R').length,
    my_queued: myJobs.filter(j => j.status === 'Q').length,
    my_held: myJobs.filter(j => j.status === 'H').length,
  };
}

function historyChart(userId) {
  const rows = db.prepare(`
    SELECT date(submitted_at) AS day, COUNT(*) AS count
    FROM jobs
    WHERE user_id = ? AND submitted_at >= date('now', '-6 days')
    GROUP BY date(submitted_at)
  `).all(userId);
  const counts = new Map(rows.map(r => [r.day, r.count]));
  const labels = [];
  const data = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const iso = d.toISOString().slice(0, 10);
    labels.push(d.toLocaleDateString('en-US', { weekday: 'short' }));
    data.push(counts.get(iso) || 0);
  }
  return { labels, data };
}

async function syncDashboard(req) {
  const warnings = [];
  const commands = {};

  async function run(name, command, options = {}) {
    try {
      const result = await runRecorded(req, command, options);
      commands[name] = {
        command: result.command,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        code: result.code,
        history_id: result.history_id,
        parsed_into_jobs: result.parsed_into_jobs || 0,
      };
      if (result.stderr && !result.stdout) {
        warnings.push(friendlyCommandWarning(result.command, result.stderr));
      }
      return result;
    } catch (err) {
      const label = options.label || command;
      warnings.push(friendlyCommandWarning(label, err.message));
      commands[name] = { command: label, stdout: '', stderr: err.message, code: null };
      return { stdout: '', stderr: err.message, code: null, parsed_jobs: [] };
    }
  }

  const [userQstat, allQstat, nodesRaw] = await Promise.all([
    run('qstat_user', withPbsPath(`qstat -u ${ssh.shellQuote(req.user.hpc_username)}`), {
      label: `qstat -u ${req.user.hpc_username}`,
      parseQstat: true,
      source: 'dashboard_sync',
    }),
    run('qstat_all', withPbsPath('qstat -a'), {
      label: 'qstat -a',
      parseQstat: true,
      source: 'dashboard_sync',
    }),
    run('pbsnodes', withPbsPath('pbsnodes -a'), { label: 'pbsnodes -a' }),
  ]);

  const allJobs = parser.parseQstatA(allQstat.stdout || '');
  const myJobs = parser.parseQstatA(userQstat.stdout || '');
  const nodes = parser.parsePbsnodes(nodesRaw.stdout || '');
  const projectScan = await scanProjectFolders(req).catch(err => {
    warnings.push(`project scan: ${err.message}`);
    return { projects: [], hpc_web_dir: hpcWebDir(req.user), stderr: err.message };
  });

  const mergedJobs = allJobs.length
    ? allJobs.filter(j => j.user === req.user.hpc_username)
    : myJobs;

  return {
    ok: warnings.length === 0,
    synced_at: new Date().toISOString(),
    warnings,
    summary: summarize(nodes, allJobs.length ? allJobs : myJobs, req.user),
    jobs: mergedJobs,
    nodes,
    projects: projectScan.projects,
    hpc_web_dir: projectScan.hpc_web_dir,
    chart: historyChart(req.user.id),
    recent_commands: recentCommands(req.user.id),
    commands,
  };
}

module.exports = {
  saveCommand,
  recentCommands,
  upsertJobsFromQstat,
  runRecorded,
  withPbsPath,
  friendlyCommandWarning,
  scanProjectFolders,
  summarize,
  historyChart,
  syncDashboard,
};

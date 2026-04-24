'use strict';

const express = require('express');

const { requireAuth } = require('../middleware/auth');
const pbs = require('../services/pbs');
const ssh = require('../services/sshSession');
const activitySync = require('../services/activitySync');

const router = express.Router();

function output(stdout, stderr) {
  return [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n' : '') || '(no output)';
}

router.post('/run', requireAuth, express.json(), async (req, res) => {
  const id = String(req.body?.id || '');
  const jobId = String(req.body?.jobId || '').trim();
  const inputPath = String(req.body?.path || '').trim();

  try {
    let command = '';
    let result = { stdout: '', stderr: '' };

    if (id === 'qstat-user') {
      command = `qstat -u ${req.user.hpc_username}`;
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(`qstat -u ${ssh.shellQuote(req.user.hpc_username)}`), {
        label: command,
        parseQstat: true,
        source: 'jobs_command',
      });
    } else if (id === 'qstat-all') {
      command = 'qstat -a';
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), {
        label: command,
        parseQstat: true,
        source: 'jobs_command',
      });
    } else if (id === 'qstat-gpu') {
      command = 'qstat -a | grep gpu';
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'qstat-running') {
      command = 'qstat -a | grep " R "';
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'qstat-queued') {
      command = 'qstat -a | grep " Q "';
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'qstat-finished') {
      command = `qstat -x | grep ${ssh.shellQuote(req.user.hpc_username.split('.')[0])}`;
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'qstat-full') {
      pbs.assertPbsId(jobId);
      command = `qstat -f ${jobId}`;
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'qdel') {
      pbs.assertPbsId(jobId);
      command = `qdel ${jobId}`;
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'pbsnodes-gpu') {
      command = 'pbsnodes gpu01 gpu02 | grep -E "(^gpu|ngpus)"';
      result = await activitySync.runRecorded(req, activitySync.withPbsPath(command), { label: command });
    } else if (id === 'tail-file') {
      const remote = ssh.remoteHomePath(req.user, inputPath);
      command = `tail -n 200 ${inputPath}`;
      result = await activitySync.runRecorded(req, `tail -n 200 ${ssh.shellQuote(remote)}`, { label: command });
    } else if (id === 'cat-file') {
      const remote = ssh.remoteHomePath(req.user, inputPath);
      command = `cat ${inputPath}`;
      result = await activitySync.runRecorded(req, `tail -c 262144 ${ssh.shellQuote(remote)}`, { label: command });
    } else if (id === 'ls-dir') {
      const remote = ssh.remoteHomePath(req.user, inputPath);
      command = `ls -lah ${inputPath}`;
      result = await activitySync.runRecorded(req, `ls -lah ${ssh.shellQuote(remote)}`, { label: command });
    } else {
      return res.status(400).json({ error: 'Unknown command button' });
    }

    res.json({
      command,
      output: output(result.stdout, result.stderr),
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      exit_code: result.code,
      history_id: result.history_id,
      parsed_into_jobs: result.parsed_into_jobs || 0,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;

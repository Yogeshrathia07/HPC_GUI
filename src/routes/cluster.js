'use strict';

const express = require('express');
const parser = require('../services/parser');
const ssh = require('../services/sshSession');
const activitySync = require('../services/activitySync');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.get('/nodes', requireAuth, async (req, res) => {
  try {
    const result = await ssh.exec(req, activitySync.withPbsPath('pbsnodes -a'));
    if (result.stderr && !result.stdout) {
      return res.status(500).json({ error: activitySync.friendlyCommandWarning('pbsnodes -a', result.stderr), nodes: [] });
    }
    res.json({ nodes: parser.parsePbsnodes(result.stdout), stderr: result.stderr || '' });
  } catch (e) {
    res.status(500).json({ error: e.message, nodes: [] });
  }
});

router.get('/gpus', requireAuth, async (req, res) => {
  try {
    const result = await ssh.exec(req, activitySync.withPbsPath('pbsnodes -a'));
    if (result.stderr && !result.stdout) {
      return res.status(500).json({ error: activitySync.friendlyCommandWarning('pbsnodes -a', result.stderr), gpus: [] });
    }
    const nodes = parser.parsePbsnodes(result.stdout);
    const gpus = [];
    for (const n of nodes) {
      const total = n.ngpus_avail || 0;
      const used = n.ngpus_assigned || 0;
      for (let i = 0; i < total; i++) {
        gpus.push({ node: n.name, index: i, inUse: i < used, jobs: i < used ? n.jobs : [] });
      }
    }
    res.json({ gpus });
  } catch (e) {
    res.status(500).json({ error: e.message, gpus: [] });
  }
});

router.get('/queue', requireAuth, async (req, res) => {
  try {
    const result = await ssh.exec(req, activitySync.withPbsPath('qstat -a'));
    if (result.stderr && !result.stdout) {
      return res.status(500).json({ error: activitySync.friendlyCommandWarning('qstat -a', result.stderr), jobs: [] });
    }
    res.json({ jobs: parser.parseQstatA(result.stdout), stderr: result.stderr || '' });
  } catch (e) {
    res.status(500).json({ error: e.message, jobs: [] });
  }
});

router.get('/summary', requireAuth, async (req, res) => {
  const nodeCommand = 'pbsnodes -a';
  const queueCommand = 'qstat -a';
  const warnings = [];
  const [nodeResult, queueResult] = await Promise.all([
    ssh.exec(req, activitySync.withPbsPath(nodeCommand)).catch(err => ({ stdout: '', stderr: err.message, code: null })),
    ssh.exec(req, activitySync.withPbsPath(queueCommand)).catch(err => ({ stdout: '', stderr: err.message, code: null })),
  ]);

  if (nodeResult.stderr && !nodeResult.stdout) warnings.push(activitySync.friendlyCommandWarning(nodeCommand, nodeResult.stderr));
  if (queueResult.stderr && !queueResult.stdout) warnings.push(activitySync.friendlyCommandWarning(queueCommand, queueResult.stderr));

  const nodes = parser.parsePbsnodes(nodeResult.stdout || '');
  const jobs = parser.parseQstatA(queueResult.stdout || '');
  res.json({
    commands: { nodes: nodeCommand, queue: queueCommand },
    warnings,
    ...activitySync.summarize(nodes, jobs, req.user),
  });
});

router.post('/sync', requireAuth, async (req, res) => {
  try {
    res.json(await activitySync.syncDashboard(req));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/commands', requireAuth, (req, res) => {
  res.json({ commands: activitySync.recentCommands(req.user.id, req.query.limit) });
});

module.exports = router;

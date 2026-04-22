'use strict';

const express = require('express');
const pbs = require('../services/pbs');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

/**
 * GET /api/cluster/nodes  — pbsnodes -a, parsed
 */
router.get('/nodes', requireAuth, async (req, res) => {
  const { nodes, error } = await pbs.pbsnodes();
  if (error) return res.status(500).json({ error, nodes: [] });
  res.json({ nodes });
});

/**
 * GET /api/cluster/gpus  — flattened GPU view across all nodes
 * Returns one entry per GPU slot so the UI can draw a grid.
 */
router.get('/gpus', requireAuth, async (req, res) => {
  const { nodes, error } = await pbs.pbsnodes();
  if (error) return res.status(500).json({ error, gpus: [] });

  const gpus = [];
  for (const n of nodes) {
    const total = n.ngpus_avail || 0;
    const used  = n.ngpus_assigned || 0;
    for (let i = 0; i < total; i++) {
      gpus.push({
        node: n.name,
        index: i,
        inUse: i < used,
        jobs: i < used ? n.jobs : [],
      });
    }
  }
  res.json({ gpus });
});

/**
 * GET /api/cluster/queue  — full cluster queue (qstat -a)
 */
router.get('/queue', requireAuth, async (req, res) => {
  const { jobs, error } = await pbs.qstatAll();
  if (error) return res.status(500).json({ error, jobs: [] });
  res.json({ jobs });
});

/**
 * GET /api/cluster/summary  — quick stats for the dashboard
 */
router.get('/summary', requireAuth, async (req, res) => {
  const [{ nodes }, { jobs }] = await Promise.all([pbs.pbsnodes(), pbs.qstatAll()]);

  let total_gpus = 0, used_gpus = 0, total_cpus = 0, used_cpus = 0;
  for (const n of nodes) {
    total_gpus += n.ngpus_avail || 0;
    used_gpus  += n.ngpus_assigned || 0;
    total_cpus += n.ncpus_avail || 0;
    used_cpus  += n.ncpus_assigned || 0;
  }

  const myJobs = jobs.filter(j => j.user === req.user.hpc_username);
  const running = jobs.filter(j => j.status === 'R').length;
  const queued  = jobs.filter(j => j.status === 'Q').length;

  res.json({
    nodes: nodes.length,
    total_gpus, used_gpus, free_gpus: total_gpus - used_gpus,
    total_cpus, used_cpus,
    running, queued,
    my_running: myJobs.filter(j => j.status === 'R').length,
    my_queued:  myJobs.filter(j => j.status === 'Q').length,
  });
});

module.exports = router;

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const db = require('../db/init');
const pbs = require('../services/pbs');
const parser = require('../services/parser');
const { requireAuth } = require('../middleware/auth');

module.exports = function createJobsRouter({ logWatcher }) {
  const router = express.Router();

  /**
   * GET /api/jobs
   * Returns the user's jobs from `qstat -u <hpc_username>`, enriched with
   * DB metadata. Non-DB jobs (submitted outside this tool) are still shown.
   */
  router.get('/', requireAuth, async (req, res) => {
    try {
      const { jobs, error } = await pbs.qstatUser(req.user.hpc_username);
      if (error) console.warn('[jobs] qstat error:', error);

      const enriched = jobs.map(j => {
        const row = db.prepare('SELECT * FROM jobs WHERE pbs_job_id = ? AND user_id = ?')
                      .get(j.pbs_job_id, req.user.id);
        return {
          ...j,
          db: row ? {
            id: row.id,
            script_path: row.script_path,
            base_dir: row.base_dir,
            output_path: row.output_path,
            submitted_at: row.submitted_at,
            started_at: row.started_at,
          } : null,
        };
      });

      res.json({ jobs: enriched });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  /**
   * POST /api/jobs/submit
   * Body: {
   *   name, script_path, base_dir?, queue, gpus, walltime, script_type, venv_path?
   * }
   */
  router.post('/submit', requireAuth, express.json(), async (req, res) => {
    try {
      const {
        name, script_path, base_dir, queue, gpus, walltime,
        script_type = 'python', venv_path,
      } = req.body || {};

      const baseDir = base_dir || req.user.home_dir;

      // Keep base_dir inside the user's home
      pbs.assertInside('.', req.user.home_dir); // sanity
      const absBase = path.resolve(baseDir);
      if (!absBase.startsWith(path.resolve(req.user.home_dir))) {
        return res.status(400).json({ error: 'base_dir must be inside your home directory' });
      }
      if (!fs.existsSync(absBase)) fs.mkdirSync(absBase, { recursive: true });

      // Validate the script path is inside base_dir
      const absScript = path.resolve(absBase, script_path || '');
      if (script_path && !absScript.startsWith(absBase)) {
        return res.status(400).json({ error: 'script_path must be inside base_dir' });
      }

      const pbsScript = pbs.buildPbsScript({
        name,
        queue: queue || req.user.default_queue || 'gpu',
        gpus: gpus ?? req.user.default_gpus ?? 1,
        walltime: walltime || req.user.default_walltime || '04:00:00',
        baseDir: absBase,
        venvPath: venv_path || req.user.venv_path,
        scriptPath: script_path,
        scriptType: script_type,
      });

      // Preview mode — don't submit
      if (req.query.preview === '1') return res.json({ preview: pbsScript });

      const result = await pbs.qsub({ pbsScript, workingDir: absBase });
      if (!result.ok) return res.status(500).json({ error: result.error, script: pbsScript });

      const outPath = path.join(absBase, 'logs', `${name}.o`);
      const errPath = path.join(absBase, 'logs', `${name}.e`);

      const info = db.prepare(`
        INSERT INTO jobs
          (pbs_job_id, user_id, name, script_path, base_dir, queue, gpus, walltime,
           status, pbs_script, output_path, error_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Q', ?, ?, ?)
      `).run(
        result.pbs_job_id, req.user.id, name, script_path, absBase,
        queue, gpus, walltime, pbsScript, outPath, errPath
      );

      res.json({
        ok: true,
        id: info.lastInsertRowid,
        pbs_job_id: result.pbs_job_id,
        script_path: result.script_path,
      });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  /**
   * POST /api/jobs/preview  — just generate the script, don't submit
   */
  router.post('/preview', requireAuth, express.json(), async (req, res) => {
    try {
      const b = req.body || {};
      const script = pbs.buildPbsScript({
        name: b.name,
        queue: b.queue || req.user.default_queue || 'gpu',
        gpus: b.gpus ?? req.user.default_gpus ?? 1,
        walltime: b.walltime || req.user.default_walltime || '04:00:00',
        baseDir: b.base_dir || req.user.home_dir,
        venvPath: b.venv_path || req.user.venv_path,
        scriptPath: b.script_path,
        scriptType: b.script_type || 'python',
      });
      res.json({ script });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  /**
   * DELETE /api/jobs/:pbsId  — cancel
   */
  router.delete('/:pbsId', requireAuth, async (req, res) => {
    try {
      // Only allow cancelling jobs owned by this user (either in DB or matching hpc_username)
      const row = db.prepare('SELECT user_id FROM jobs WHERE pbs_job_id = ?').get(req.params.pbsId);
      if (row && row.user_id !== req.user.id && !req.user.is_admin) {
        return res.status(403).json({ error: 'not your job' });
      }

      const result = await pbs.qdel(req.params.pbsId);
      if (!result.ok) return res.status(500).json({ error: result.stderr || 'qdel failed' });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  /**
   * GET /api/jobs/:pbsId/log?which=out|err&maxBytes=
   */
  router.get('/:pbsId/log', requireAuth, async (req, res) => {
    try {
      const row = db.prepare('SELECT * FROM jobs WHERE pbs_job_id = ?').get(req.params.pbsId);
      if (!row) return res.status(404).json({ error: 'job not in db' });
      if (row.user_id !== req.user.id && !req.user.is_admin) {
        return res.status(403).json({ error: 'not your job' });
      }

      const which = req.query.which === 'err' ? 'error_path' : 'output_path';
      const p = row[which];
      if (!p || !fs.existsSync(p)) return res.json({ content: '', exists: false, path: p });

      const max = Math.min(parseInt(req.query.maxBytes, 10) || 200 * 1024, 5 * 1024 * 1024);
      const content = await logWatcher.tail(p, max);
      const summary = parser.summarizeLog(content);
      res.json({ content, path: p, exists: true, summary });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  /**
   * GET /api/jobs/history?limit=&status=
   */
  router.get('/history', requireAuth, (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
    const statusFilter = req.query.status;

    let q = 'SELECT * FROM jobs WHERE user_id = ?';
    const params = [req.user.id];
    if (statusFilter) { q += ' AND status = ?'; params.push(statusFilter); }
    q += ' ORDER BY id DESC LIMIT ?';
    params.push(limit);

    const rows = db.prepare(q).all(...params);
    res.json({ jobs: rows });
  });

  /**
   * GET /api/jobs/:pbsId/full  — full qstat -f output parsed
   */
  router.get('/:pbsId/full', requireAuth, async (req, res) => {
    try {
      const { info, error } = await pbs.qstatFull(req.params.pbsId);
      if (error) return res.status(500).json({ error });
      res.json({ info });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  return router;
};

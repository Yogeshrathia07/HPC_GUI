'use strict';

const express = require('express');
const db = require('../db/init');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

function sanitizeUser(u) {
  if (!u) return null;
  const { password_hash, ...safe } = u;
  return safe;
}

/**
 * GET /api/auth/me
 * Local-only profile used by the dashboard. There is no login/session layer.
 */
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user) });
});

/**
 * PUT /api/auth/me  — update local HPC defaults
 */
router.put('/me', requireAuth, express.json(), (req, res) => {
  const { display_name, venv_path, default_queue, default_walltime, default_gpus } = req.body || {};
  const updates = {
    display_name: display_name ?? req.user.display_name,
    venv_path: venv_path ?? req.user.venv_path,
    default_queue: default_queue ?? req.user.default_queue,
    default_walltime: default_walltime ?? req.user.default_walltime,
    default_gpus: default_gpus ?? req.user.default_gpus,
  };

  if (updates.default_walltime && !/^\d{1,3}:\d{2}:\d{2}$/.test(updates.default_walltime))
    return res.status(400).json({ error: 'invalid walltime' });
  if (updates.default_gpus !== null && (updates.default_gpus < 0 || updates.default_gpus > 8))
    return res.status(400).json({ error: 'gpus 0-8' });

  db.prepare(`
    UPDATE users SET
      display_name = @display_name,
      venv_path = @venv_path,
      default_queue = @default_queue,
      default_walltime = @default_walltime,
      default_gpus = @default_gpus
    WHERE id = @id
  `).run({ ...updates, id: req.user.id });

  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: sanitizeUser(fresh) });
});

module.exports = router;

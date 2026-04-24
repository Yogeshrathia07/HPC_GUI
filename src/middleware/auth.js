'use strict';

const db = require('../db/init');
const sshSession = require('../services/sshSession');

function sanitizeUsername(username) {
  return String(username || 'hpc_user').replace(/[^\w.-]+/g, '_').slice(0, 80);
}

function upsertSessionUser(req) {
  const hpc = req.session?.hpc;
  if (!hpc) return null;

  const username = sanitizeUsername(hpc.username);
  let user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);

  if (!user) {
    const info = db.prepare(`
      INSERT INTO users
        (username, password_hash, display_name, hpc_username, home_dir,
         default_queue, default_walltime, default_gpus, is_admin)
      VALUES
        (?, 'ssh-session', ?, ?, ?, 'gpu', '04:00:00', 1, 0)
    `).run(username, hpc.username, hpc.username, hpc.home_dir);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  } else {
    db.prepare(`
      UPDATE users SET
        display_name = COALESCE(display_name, ?),
        hpc_username = ?,
        home_dir = ?
      WHERE id = ?
    `).run(hpc.username, hpc.username, hpc.home_dir, user.id);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  }

  return {
    ...user,
    ssh_host: hpc.host,
    ssh_port: hpc.port,
  };
}

function softAuth(req, res, next) {
  if (req.session?.hpc && !sshSession.get(req)) {
    delete req.session.hpc;
  }
  req.user = upsertSessionUser(req);
  next();
}

function requireAuth(req, res, next) {
  if (req.session?.hpc && !sshSession.get(req)) {
    delete req.session.hpc;
  }
  const user = upsertSessionUser(req);
  if (!user) return res.status(401).json({ error: 'Not connected to HPC' });
  req.user = user;
  next();
}

function requirePage(req, res, next) {
  if (req.session?.hpc && !sshSession.get(req)) {
    delete req.session.hpc;
  }
  const user = upsertSessionUser(req);
  if (!user) return res.redirect('/login');
  req.user = user;
  next();
}

function requireGuest(req, res, next) {
  if (req.session?.hpc && sshSession.get(req)) return res.redirect('/');
  if (req.session?.hpc) delete req.session.hpc;
  next();
}

module.exports = { requireAuth, softAuth, requirePage, requireGuest, upsertSessionUser };

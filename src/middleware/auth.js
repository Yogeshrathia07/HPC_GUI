'use strict';

const path = require('path');
const db = require('../db/init');

function localProfile() {
  const defaultGpus = parseInt(process.env.HPC_DEFAULT_GPUS, 10);
  const username = (
    process.env.HPC_MANAGER_USERNAME ||
    process.env.USER ||
    process.env.USERNAME ||
    'local'
  ).replace(/[^\w.-]+/g, '_');

  return {
    username,
    password_hash: 'local-only',
    display_name: process.env.HPC_MANAGER_DISPLAY_NAME || 'Local User',
    hpc_username: process.env.HPC_USERNAME || process.env.HPC_USER || username,
    home_dir: path.resolve(
      process.env.HPC_HOME_DIR ||
      process.env.HOME_DIR ||
      process.env.HOME ||
      process.env.USERPROFILE ||
      process.cwd()
    ),
    venv_path: process.env.HPC_VENV_PATH || null,
    default_queue: process.env.HPC_DEFAULT_QUEUE || 'gpu',
    default_walltime: process.env.HPC_DEFAULT_WALLTIME || '04:00:00',
    default_gpus: Number.isFinite(defaultGpus) ? defaultGpus : 1,
    is_admin: 1,
  };
}

function getLocalUser() {
  const profile = localProfile();
  let user = db.prepare('SELECT * FROM users WHERE username = ?').get(profile.username);

  if (!user) {
    user = db.prepare('SELECT * FROM users ORDER BY id LIMIT 1').get();
  }

  if (!user) {
    const info = db.prepare(`
      INSERT INTO users
        (username, password_hash, display_name, hpc_username, home_dir, venv_path,
         default_queue, default_walltime, default_gpus, is_admin)
      VALUES
        (@username, @password_hash, @display_name, @hpc_username, @home_dir, @venv_path,
         @default_queue, @default_walltime, @default_gpus, @is_admin)
    `).run(profile);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  }

  db.prepare(`
    UPDATE users SET
      username = @username,
      hpc_username = @hpc_username,
      home_dir = @home_dir,
      is_admin = 1
    WHERE id = @id
  `).run({
    id: user.id,
    username: profile.username,
    hpc_username: profile.hpc_username,
    home_dir: profile.home_dir,
  });

  return db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
}

function attachLocalUser(req, res, next) {
  req.user = getLocalUser();
  next();
}

const requireAuth = attachLocalUser;
const softAuth = attachLocalUser;
const requirePage = attachLocalUser;

module.exports = { requireAuth, softAuth, requirePage, getLocalUser };

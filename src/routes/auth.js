'use strict';

const express = require('express');
const db = require('../db/init');
const { requireAuth, upsertSessionUser } = require('../middleware/auth');
const sshSession = require('../services/sshSession');

const router = express.Router();

function sanitizeUser(u) {
  if (!u) return null;
  const { password_hash, ...safe } = u;
  return safe;
}

function parseHostPort(value) {
  const input = String(value || '').trim();
  const bracketed = input.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) return { host: bracketed[1], port: bracketed[2] };

  const colon = input.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(input.slice(colon + 1))) {
    return { host: input.slice(0, colon), port: input.slice(colon + 1) };
  }
  return { host: input, port: undefined };
}

function parseLogin(body) {
  const rawLogin = String(body?.login || body?.username || '').trim();
  let username = rawLogin;
  let host = String(body?.host || process.env.HPC_DEFAULT_HOST || '').trim();
  let port = body?.port;

  const at = rawLogin.lastIndexOf('@');
  if (at > 0 && at < rawLogin.length - 1) {
    username = rawLogin.slice(0, at).trim();
    const parsed = parseHostPort(rawLogin.slice(at + 1));
    host = parsed.host || host;
    port = parsed.port || port;
  }

  if (!username || username.includes('@') || !host) {
    throw new Error('Enter your SSH login as username@host, for example yogesh.rathia@10.16.1.50');
  }

  return {
    host,
    port,
    username,
    password: body?.password,
    privateKey: body?.privateKey,
    passphrase: body?.passphrase,
  };
}

router.post('/login', express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const login = parseLogin(req.body || {});
    await sshSession.connect(req, login);
    const user = upsertSessionUser(req);
    res.json({ ok: true, user: sanitizeUser(user), mock: sshSession.MOCK });
  } catch (e) {
    res.status(401).json({ error: e.message || 'SSH login failed' });
  }
});

router.post('/logout', (req, res) => {
  sshSession.close(req);
  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeUser(req.user), mock: sshSession.MOCK });
});

router.put('/me', requireAuth, express.json(), (req, res) => {
  const { display_name, venv_path, default_queue, default_walltime, default_gpus } = req.body || {};
  const updates = {
    display_name: display_name ?? req.user.display_name,
    venv_path: venv_path ?? req.user.venv_path,
    default_queue: default_queue ?? req.user.default_queue,
    default_walltime: default_walltime ?? req.user.default_walltime,
    default_gpus: default_gpus ?? req.user.default_gpus,
  };

  if (updates.default_walltime && !/^\d{1,3}:\d{2}:\d{2}$/.test(updates.default_walltime)) {
    return res.status(400).json({ error: 'invalid walltime' });
  }
  if (updates.default_gpus !== null && (updates.default_gpus < 0 || updates.default_gpus > 8)) {
    return res.status(400).json({ error: 'gpus 0-8' });
  }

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
  res.json({ user: sanitizeUser({ ...fresh, ssh_host: req.user.ssh_host, ssh_port: req.user.ssh_port }) });
});

module.exports = router;

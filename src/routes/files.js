'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');

const { requireAuth } = require('../middleware/auth');
const ssh = require('../services/sshSession');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: parseInt(process.env.MAX_UPLOAD_BYTES, 10) || 500 * 1024 * 1024 },
});

function relFromHome(user, remote) {
  const home = user.home_dir.replace(/\/+$/, '');
  const rel = path.posix.relative(home, remote);
  return rel || '.';
}

router.get('/list', requireAuth, async (req, res) => {
  try {
    const abs = ssh.remoteHomePath(req.user, req.query.path || '.');
    const result = await ssh.exec(req, `ls -la --time-style=long-iso ${ssh.shellQuote(abs)}`);
    if (result.stderr && /No such file/i.test(result.stderr)) return res.json({ entries: [], path: relFromHome(req.user, abs), abs });
    const lines = (result.stdout || '').split('\n').slice(1).filter(Boolean);
    const entries = [];
    for (const line of lines) {
      const m = line.match(/^([dl-])[rwx-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/);
      if (!m) continue;
      const name = m[5];
      if (name === '.' || name === '..' || name.startsWith('.')) continue;
      entries.push({
        name,
        type: m[1] === 'd' ? 'dir' : 'file',
        size: Number(m[2]),
        mtime: `${m[3]}T${m[4]}:00`,
        rel_path: path.posix.join(relFromHome(req.user, abs), name),
      });
    }
    entries.sort((a, b) => a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name));
    res.json({ entries, path: relFromHome(req.user, abs), abs });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/upload', requireAuth, upload.array('files', 20), async (req, res) => {
  try {
    const target = ssh.remoteHomePath(req.user, req.query.path || '.');
    await ssh.exec(req, `mkdir -p ${ssh.shellQuote(target)}`);
    const saved = [];
    for (const file of req.files || []) {
      const safe = file.originalname.replace(/[^\w.\- ]+/g, '_').slice(0, 200);
      const dest = path.posix.join(target, safe);
      await ssh.writeFile(req, dest, file.buffer);
      saved.push({ name: safe, size: file.size, dest });
    }
    res.json({ ok: true, files: saved });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/view', requireAuth, async (req, res) => {
  try {
    const abs = ssh.remoteHomePath(req.user, req.query.path || '');
    const ext = path.posix.extname(abs).toLowerCase();
    const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    const mime = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    }[ext];

    if (imageExts.includes(ext) && !ssh.MOCK) {
      const sftp = await ssh.sftp(req);
      res.setHeader('Content-Type', mime);
      sftp.createReadStream(abs).on('close', () => sftp.end()).pipe(res);
      return;
    }

    const result = await ssh.exec(req, `tail -c 2097152 ${ssh.shellQuote(abs)}`);
    res.setHeader('Content-Type', imageExts.includes(ext) ? mime : 'text/plain; charset=utf-8');
    res.send(result.stdout || result.stderr || '');
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/download', requireAuth, async (req, res) => {
  try {
    const abs = ssh.remoteHomePath(req.user, req.query.path || '');
    if (ssh.MOCK) {
      const result = await ssh.exec(req, `cat ${ssh.shellQuote(abs)}`);
      res.attachment(path.posix.basename(abs));
      return res.send(result.stdout || '');
    }
    const sftp = await ssh.sftp(req);
    res.attachment(path.posix.basename(abs));
    sftp.createReadStream(abs).on('close', () => sftp.end()).pipe(res);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/mkdir', requireAuth, express.json(), async (req, res) => {
  try {
    const abs = ssh.remoteHomePath(req.user, req.body.path || '');
    await ssh.exec(req, `mkdir -p ${ssh.shellQuote(abs)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.delete('/delete', requireAuth, async (req, res) => {
  try {
    const abs = ssh.remoteHomePath(req.user, req.query.path || '');
    if (abs === req.user.home_dir) return res.status(400).json({ error: 'cannot delete home' });
    await ssh.exec(req, `rm -rf ${ssh.shellQuote(abs)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;

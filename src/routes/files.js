'use strict';

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

const { requireAuth } = require('../middleware/auth');
const pbs = require('../services/pbs');

const router = express.Router();

const MAX_UPLOAD = parseInt(process.env.MAX_UPLOAD_BYTES, 10) || 500 * 1024 * 1024;

/**
 * Multer storage that writes directly to a path derived from the logged-in
 * user's home dir + the target directory they specified. The destination is
 * validated to stay inside home.
 */
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      const target = req.query.path || '.';
      const absTarget = pbs.assertInside(target, req.user.home_dir);
      fs.mkdirSync(absTarget, { recursive: true });
      cb(null, absTarget);
    } catch (e) {
      cb(e);
    }
  },
  filename: (req, file, cb) => {
    // Keep only safe chars in the original name
    const safe = file.originalname.replace(/[^\w\.\- ]+/g, '_').slice(0, 200);
    cb(null, safe);
  },
});

const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD } });

/**
 * POST /api/files/upload?path=relative/dir
 * multipart field name: "files"
 */
router.post('/upload', requireAuth, upload.array('files', 20), (req, res) => {
  const saved = (req.files || []).map(f => ({
    name: f.filename, size: f.size, dest: f.path,
  }));
  res.json({ ok: true, files: saved });
});

/**
 * GET /api/files/list?path=relative/dir
 */
router.get('/list', requireAuth, (req, res) => {
  try {
    const abs = pbs.assertInside(req.query.path || '.', req.user.home_dir);
    if (!fs.existsSync(abs)) return res.json({ entries: [], path: abs });

    const rel = path.relative(req.user.home_dir, abs);
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'not a directory' });

    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .filter(d => !d.name.startsWith('.'))
      .map(d => {
        const full = path.join(abs, d.name);
        let size = 0, mtime = null;
        try { const st = fs.statSync(full); size = st.size; mtime = st.mtime; } catch {}
        return {
          name: d.name,
          type: d.isDirectory() ? 'dir' : 'file',
          size,
          mtime,
          rel_path: path.join(rel, d.name),
        };
      })
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    res.json({ entries, path: rel || '.', abs });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/**
 * GET /api/files/download?path=rel
 */
router.get('/download', requireAuth, (req, res) => {
  try {
    const abs = pbs.assertInside(req.query.path || '', req.user.home_dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile())
      return res.status(404).json({ error: 'not found' });
    res.download(abs);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/**
 * GET /api/files/view?path=rel  — returns text content or streams image bytes
 */
router.get('/view', requireAuth, async (req, res) => {
  try {
    const abs = pbs.assertInside(req.query.path || '', req.user.home_dir);
    if (!fs.existsSync(abs)) return res.status(404).json({ error: 'not found' });
    const st = fs.statSync(abs);
    if (!st.isFile()) return res.status(400).json({ error: 'not a file' });

    const ext = path.extname(abs).toLowerCase();
    const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
    if (imageExts.includes(ext)) {
      const mime = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
      }[ext];
      res.setHeader('Content-Type', mime);
      await pipeline(fs.createReadStream(abs), res);
      return;
    }

    // Text: cap at 2 MB
    const max = 2 * 1024 * 1024;
    const start = Math.max(0, st.size - max);
    const buf = await new Promise((resolve, reject) => {
      const chunks = [];
      const s = fs.createReadStream(abs, { start, encoding: 'utf8' });
      s.on('data', c => chunks.push(c));
      s.on('end', () => resolve(chunks.join('')));
      s.on('error', reject);
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(buf);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/**
 * DELETE /api/files/delete?path=rel
 */
router.delete('/delete', requireAuth, (req, res) => {
  try {
    const abs = pbs.assertInside(req.query.path || '', req.user.home_dir);
    if (abs === path.resolve(req.user.home_dir)) return res.status(400).json({ error: 'cannot delete home' });
    if (!fs.existsSync(abs)) return res.status(404).json({ error: 'not found' });
    const st = fs.statSync(abs);
    if (st.isDirectory()) fs.rmSync(abs, { recursive: true, force: true });
    else fs.unlinkSync(abs);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/**
 * POST /api/files/mkdir  { path }
 */
router.post('/mkdir', requireAuth, express.json(), (req, res) => {
  try {
    const abs = pbs.assertInside(req.body.path || '', req.user.home_dir);
    fs.mkdirSync(abs, { recursive: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;

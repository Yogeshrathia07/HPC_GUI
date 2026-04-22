'use strict';

const express = require('express');
const multer  = require('multer');
const fs      = require('fs');
const path    = require('path');
const AdmZip  = require('adm-zip');

const db = require('../db/init');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: parseInt(process.env.MAX_UPLOAD_BYTES, 10) || 500 * 1024 * 1024 },
});

const SUBFOLDERS = ['code', 'notebooks', 'data', 'logs'];

const CODE_EXTS = new Set(['.py']);
const NB_EXTS   = new Set(['.ipynb']);
const DATA_EXTS = new Set([
  '.csv', '.tsv', '.json', '.jsonl', '.h5', '.hdf5',
  '.pkl', '.pickle', '.npy', '.npz', '.parquet',
  '.xlsx', '.xls', '.txt', '.jpg', '.jpeg', '.png',
  '.gif', '.bmp', '.tif', '.tiff', '.mp4', '.avi',
  '.tar', '.gz', '.bz2', '.7z',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hpcWebDir(user) {
  if (process.env.HPC_WEB_DIR) return path.resolve(process.env.HPC_WEB_DIR);
  if (user?.home_dir) return path.join(path.resolve(user.home_dir), 'HPC_WEB');
  return path.join(process.cwd(), 'HPC_WEB');
}

/** Turn a project name into a safe folder name preserving original casing. */
function folderName(name) {
  return name.trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'project';
}

function getSubfolder(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (CODE_EXTS.has(ext)) return 'code';
  if (NB_EXTS.has(ext))   return 'notebooks';
  return 'data';
}

/** Resolve a client-supplied relative path safely inside a base directory. */
function safeJoin(base, relPath) {
  const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(base, normalized);
  if (!full.startsWith(path.resolve(base))) throw new Error('Path traversal blocked');
  return full;
}

/** Convert a Jupyter notebook Buffer → Python source string. Pure JS, no deps. */
function notebookToPython(buffer) {
  const nb    = JSON.parse(buffer.toString('utf8'));
  const parts = [];
  let   num   = 0;

  for (const cell of (nb.cells || [])) {
    if (cell.cell_type !== 'code') continue;
    const src = Array.isArray(cell.source) ? cell.source.join('') : (cell.source || '');
    if (!src.trim()) continue;
    num++;
    parts.push(`# ${'─'.repeat(3)} Cell ${num} ${'─'.repeat(55)}`);
    parts.push(src.split('\n').map(l => {
      const t = l.trimStart();
      return (t.startsWith('%') || t.startsWith('!')) ? '# ' + l : l;
    }).join('\n'));
    parts.push('');
  }
  return parts.join('\n');
}

/**
 * Walk a directory recursively up to maxFiles entries.
 * Returns flat list of { name, relPath, size, mtime }.
 */
function walkDir(dir, maxFiles = 2000) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  function walk(cur, prefix) {
    if (results.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (results.length >= maxFiles) break;
      const full = path.join(cur, e.name);
      const rel  = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(full, rel);
      } else {
        try {
          const s = fs.statSync(full);
          results.push({ name: e.name, relPath: rel, size: s.size, mtime: s.mtime.toISOString() });
        } catch {}
      }
    }
  }
  walk(dir, '');
  return results;
}

/** Count files recursively (for summary display). */
function countFiles(dir) {
  return walkDir(dir, 9999).length;
}

/**
 * Extract a zip buffer into a project directory, sorting files by extension.
 * Returns array of { name, folder, size, converted? }.
 */
function extractZip(buffer, projPath) {
  const zip    = new AdmZip(buffer);
  const saved  = [];

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;

    const entryName = entry.entryName.replace(/\\/g, '/');
    const base      = path.basename(entryName);
    const ext       = path.extname(base).toLowerCase();
    const data      = entry.getData();

    if (NB_EXTS.has(ext)) {
      // Original → notebooks/
      const nbDest = path.join(projPath, 'notebooks', base);
      fs.mkdirSync(path.dirname(nbDest), { recursive: true });
      fs.writeFileSync(nbDest, data);
      saved.push({ name: base, folder: 'notebooks', size: data.length });

      // Converted → code/
      try {
        const pyName    = base.replace(/\.ipynb$/i, '.py');
        const pyContent = notebookToPython(data);
        fs.writeFileSync(path.join(projPath, 'code', pyName), pyContent);
        saved.push({ name: pyName, folder: 'code', size: Buffer.byteLength(pyContent), converted: true });
      } catch (e) {
        saved.push({ name: base, folder: 'notebooks', error: 'Conversion failed: ' + e.message });
      }

    } else if (CODE_EXTS.has(ext)) {
      // .py → code/ (flat, no subdirs from zip)
      const dest = path.join(projPath, 'code', base);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      saved.push({ name: base, folder: 'code', size: data.length });

    } else {
      // Everything else → data/ preserving internal zip structure
      const dest = safeJoin(path.join(projPath, 'data'), entryName);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
      saved.push({ name: base, folder: 'data', size: data.length });
    }
  }
  return saved;
}

// ---------------------------------------------------------------------------
// GET /api/projects
// Read HPC_WEB/ from disk AND DB, merge both so filesystem is source of truth.
// ---------------------------------------------------------------------------
router.get('/', requireAuth, (req, res) => {
  const base = hpcWebDir(req.user);
  try { fs.mkdirSync(base, { recursive: true }); } catch {}

  // DB records
  const dbRows   = db.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  const dbBySlug = new Map(dbRows.map(p => [p.slug, p]));

  // Disk folders inside HPC_WEB/
  let diskFolders = new Set();
  try {
    diskFolders = new Set(
      fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
    );
  } catch {}

  // Known projects — augment with folder_exists flag + file count
  const projects = dbRows
    .filter(p => {
      const exists = diskFolders.has(p.slug);
      if (!exists) db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
      return exists;
    })
    .map(p => {
      const projPath = path.join(base, p.slug);
      if (p.path !== projPath) {
        db.prepare('UPDATE projects SET path = ? WHERE id = ?').run(projPath, p.id);
      }
      return {
        ...p,
        path: projPath,
        folder_exists: true,
        status: 'ok',
        file_counts: {
          code:      countFiles(path.join(projPath, 'code')),
          notebooks: countFiles(path.join(projPath, 'notebooks')),
          data:      countFiles(path.join(projPath, 'data')),
          logs:      countFiles(path.join(projPath, 'logs')),
        },
      };
    });

  // Orphan folders — on disk but not registered in DB
  const orphans = [...diskFolders]
    .filter(slug => !dbBySlug.has(slug))
    .map(slug => {
      const projPath = path.join(base, slug);
      return {
        id:           null,
        user_id:      req.user.id,
        name:         slug.replace(/_/g, ' '),
        slug,
        path:         projPath,
        description:  null,
        created_at:   null,
        folder_exists: true,
        status:       'orphan',
        file_counts: {
          code:      countFiles(path.join(projPath, 'code')),
          notebooks: countFiles(path.join(projPath, 'notebooks')),
          data:      countFiles(path.join(projPath, 'data')),
          logs:      countFiles(path.join(projPath, 'logs')),
        },
      };
    });

  res.json({ projects: [...projects, ...orphans], hpc_web_dir: base });
});

// ---------------------------------------------------------------------------
// POST /api/projects   body: { name, description? }
// ---------------------------------------------------------------------------
router.post('/', requireAuth, express.json(), (req, res) => {
  const { name, description } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  if (!/^[\w\s\-\.]{1,80}$/.test(name.trim()))
    return res.status(400).json({ error: 'Name may only contain letters, numbers, spaces, hyphens and dots' });

  const slug     = folderName(name.trim());
  const projPath = path.join(hpcWebDir(req.user), slug);

  const exists = db.prepare('SELECT id FROM projects WHERE user_id = ? AND slug = ?').get(req.user.id, slug);
  if (exists) return res.status(409).json({ error: 'A project with that name already exists' });
  if (fs.existsSync(projPath)) return res.status(409).json({ error: 'A folder with that name already exists in HPC_WEB' });

  try {
    for (const sub of SUBFOLDERS) {
      fs.mkdirSync(path.join(projPath, sub), { recursive: true });
    }
  } catch (e) {
    return res.status(500).json({ error: 'Could not create project folders: ' + e.message });
  }

  const info = db.prepare(`
    INSERT INTO projects (user_id, name, slug, path, description)
    VALUES (?, ?, ?, ?, ?)
  `).run(req.user.id, name.trim(), slug, projPath, description || null);

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
  res.json({ project });
});

// ---------------------------------------------------------------------------
// POST /api/projects/register   body: { slug, name? }
// Register an orphan folder that already exists on disk.
// ---------------------------------------------------------------------------
router.post('/register', requireAuth, express.json(), (req, res) => {
  const { slug, name } = req.body || {};
  if (!slug) return res.status(400).json({ error: 'slug is required' });

  const projPath = path.join(hpcWebDir(req.user), slug);
  if (!fs.existsSync(projPath)) return res.status(404).json({ error: 'Folder not found on disk' });

  const existing = db.prepare('SELECT id FROM projects WHERE user_id = ? AND slug = ?').get(req.user.id, slug);
  if (existing) return res.status(409).json({ error: 'Already registered' });

  // Ensure sub-folders exist
  for (const sub of SUBFOLDERS) {
    fs.mkdirSync(path.join(projPath, sub), { recursive: true });
  }

  const projectName = (name || slug.replace(/_/g, ' ')).trim();
  const info = db.prepare(`
    INSERT INTO projects (user_id, name, slug, path, description)
    VALUES (?, ?, ?, ?, ?)
  `).run(req.user.id, projectName, slug, projPath, null);

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
  res.json({ project });
});

// ---------------------------------------------------------------------------
// DELETE /api/projects/:id   — always removes DB record AND folder from disk
// ---------------------------------------------------------------------------
router.delete('/orphan/:slug', requireAuth, (req, res) => {
  const slug = req.params.slug.replace(/[^a-zA-Z0-9_\-\.]/g, '');
  if (!slug) return res.status(400).json({ error: 'Invalid folder name' });

  const base = hpcWebDir(req.user);
  const projPath = path.join(base, slug);
  const rel = path.relative(path.resolve(base), path.resolve(projPath));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return res.status(400).json({ error: 'Path traversal blocked' });
  }

  if (!fs.existsSync(projPath)) return res.status(404).json({ error: 'Folder not found' });
  try {
    fs.rmSync(projPath, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Could not delete folder: ' + e.message });
  }
});

router.delete('/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });

  db.prepare('DELETE FROM projects WHERE id = ?').run(row.id);

  if (fs.existsSync(row.path)) {
    try { fs.rmSync(row.path, { recursive: true, force: true }); } catch (e) {
      console.warn('[projects] Could not delete folder:', e.message);
    }
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /api/projects/:id/upload
// Accepts multipart with field "files" + optional "paths" for folder uploads.
// ---------------------------------------------------------------------------
router.post('/:id/upload', requireAuth, upload.array('files', 200), (req, res) => {
  const row = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });

  const files  = req.files || [];
  // paths[] mirrors files[] — sent by client for folder uploads (webkitRelativePath)
  const paths  = [].concat(req.body?.paths || []);

  const saved = [];

  for (let i = 0; i < files.length; i++) {
    const file     = files[i];
    const relPath  = paths[i] || file.originalname;
    const safeName = path.basename(relPath).replace(/[^\w.\- ]+/g, '_').slice(0, 200);
    const ext      = path.extname(safeName).toLowerCase();

    // ── ZIP ──────────────────────────────────────────────────────────────────
    if (ext === '.zip') {
      try {
        const extracted = extractZip(file.buffer, row.path);
        saved.push(...extracted);
      } catch (e) {
        saved.push({ name: safeName, folder: 'data', error: 'ZIP error: ' + e.message });
      }
      continue;
    }

    // ── Jupyter notebook ──────────────────────────────────────────────────────
    if (NB_EXTS.has(ext)) {
      try {
        fs.writeFileSync(path.join(row.path, 'notebooks', safeName), file.buffer);
        saved.push({ name: safeName, folder: 'notebooks', size: file.size });
      } catch (e) {
        saved.push({ name: safeName, folder: 'notebooks', error: e.message });
        continue;
      }
      try {
        const pyName    = safeName.replace(/\.ipynb$/i, '.py');
        const pyContent = notebookToPython(file.buffer);
        fs.writeFileSync(path.join(row.path, 'code', pyName), pyContent);
        saved.push({ name: pyName, folder: 'code', size: Buffer.byteLength(pyContent), converted: true });
      } catch (e) {
        saved.push({ name: safeName, folder: 'notebooks', error: 'Conversion failed: ' + e.message });
      }
      continue;
    }

    // ── Python file ───────────────────────────────────────────────────────────
    if (CODE_EXTS.has(ext)) {
      // Preserve subfolder structure from folder uploads inside code/
      try {
        const dest = safeJoin(path.join(row.path, 'code'), relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.buffer);
        saved.push({ name: safeName, folder: 'code', size: file.size });
      } catch (e) {
        saved.push({ name: safeName, folder: 'code', error: e.message });
      }
      continue;
    }

    // ── Everything else → data/ preserving folder structure ──────────────────
    try {
      const dest = safeJoin(path.join(row.path, 'data'), relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.buffer);
      saved.push({ name: safeName, folder: 'data', size: file.size });
    } catch (e) {
      saved.push({ name: safeName, folder: 'data', error: e.message });
    }
  }

  res.json({ ok: true, files: saved });
});

// ---------------------------------------------------------------------------
// GET /api/projects/:id/files   — reads actual filesystem, recursive
// ---------------------------------------------------------------------------
router.get('/:id/files', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return res.status(404).json({ error: 'Not found' });

  const tree = {};
  for (const sub of SUBFOLDERS) {
    tree[sub] = walkDir(path.join(row.path, sub));
  }
  res.json({ tree, path: row.path });
});

// ---------------------------------------------------------------------------
// GET /api/projects/orphan/:slug/files  — file tree for unregistered folder
// ---------------------------------------------------------------------------
router.get('/orphan/:slug/files', requireAuth, (req, res) => {
  const slug     = req.params.slug.replace(/[^a-zA-Z0-9_\-\.]/g, '');
  const projPath = path.join(hpcWebDir(req.user), slug);
  if (!fs.existsSync(projPath)) return res.status(404).json({ error: 'Not found' });

  const tree = {};
  for (const sub of SUBFOLDERS) {
    tree[sub] = walkDir(path.join(projPath, sub));
  }
  res.json({ tree, path: projPath });
});

module.exports = router;

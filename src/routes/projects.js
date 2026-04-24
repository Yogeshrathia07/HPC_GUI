'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');

const { requireAuth } = require('../middleware/auth');
const ssh = require('../services/sshSession');
const workspace = require('../services/workspace');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: parseInt(process.env.MAX_UPLOAD_BYTES, 10) || 500 * 1024 * 1024 },
});

function safeInstallCommand(value) {
  const command = String(value || '').trim();
  if (!command) return '';
  if (/[\r\n]/.test(command)) throw new Error('Install command must be a single line');
  if (!/^((python3?|python)\s+-m\s+pip|pip)\s+/i.test(command)) {
    throw new Error('Install command must start with pip, python -m pip, python3 -m pip, or python2 -m pip');
  }
  return command;
}

function projectNotFound(res) {
  return res.status(404).json({ error: 'Project not found in HPC_MANAGER_WORKSPACE/projects' });
}

function remoteInputPath(user, value, { required = false, label = 'path' } = {}) {
  const raw = String(value || '').trim();
  if (!raw) {
    if (required) throw new Error(`${label} is required`);
    return '';
  }
  return ssh.remoteHomePath(user, raw);
}

router.get('/', requireAuth, async (req, res) => {
  try {
    res.json(await workspace.listProjects(req));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', requireAuth, express.json(), async (req, res) => {
  try {
    const { name, description } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name is required' });
    if (!/^[\w\s\-.]{1,80}$/.test(String(name).trim())) {
      return res.status(400).json({ error: 'Name may only contain letters, numbers, spaces, hyphens and dots' });
    }
    const project = await workspace.createProject(req, { name: String(name).trim(), description: description || null });
    res.json({ project });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/register', requireAuth, express.json(), async (req, res) => {
  try {
    const slug = workspace.cleanSlug(req.body?.slug || req.body?.name || 'project');
    const existing = await workspace.getProject(req, slug);
    if (existing) return res.status(409).json({ error: 'Already registered' });
    const project = workspace.mappingFor(req.user, {
      slug,
      name: req.body?.name || slug.replace(/_/g, ' '),
      description: req.body?.description || null,
    });
    await workspace.writeProjectJson(req, project);
    res.json({ project: await workspace.getProject(req, slug) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/import-path', requireAuth, express.json(), async (req, res) => {
  try {
    const inputPath = String(req.body?.path || '').trim();
    const requestedName = String(req.body?.name || '').trim();
    if (!inputPath) return res.status(400).json({ error: 'path is required' });

    const remote = ssh.remoteHomePath(req.user, inputPath);
    const kind = await ssh.exec(req, `
      if [ -d ${ssh.shellQuote(remote)} ]; then
        printf dir
      elif [ -f ${ssh.shellQuote(remote)} ]; then
        printf file
      else
        printf missing
      fi
    `);
    if (String(kind.stdout || '').trim() === 'missing') {
      return res.status(404).json({ error: 'Path does not exist on the HPC account' });
    }

    const name = requestedName || path.posix.basename(remote).replace(/_/g, ' ') || 'imported project';
    const project = await workspace.createProject(req, { name, description: 'Imported mapping from existing HPC path' });
    res.json({ project, imported_path: remote });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.get('/:id/files', requireAuth, async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);
    res.json({ project, tree: await workspace.projectTree(req, project), path: project.project_dir });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/upload', requireAuth, upload.array('files', 200), async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);
    const kind = String(req.query.kind || req.body?.kind || 'auto').toLowerCase();
    const paths = [].concat(req.body?.paths || []);
    const saved = [];

    for (let i = 0; i < (req.files || []).length; i++) {
      const file = req.files[i];
      const relPath = paths[i] || file.originalname;
      try {
        saved.push(await workspace.saveUpload(req, project, file, relPath, kind));
      } catch (e) {
        saved.push({ name: file.originalname, folder: kind, error: e.message });
      }
    }
    res.json({ ok: true, project, files: saved, tree: await workspace.projectTree(req, project) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/inputs', requireAuth, express.json(), async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);

    const scriptPath = remoteInputPath(req.user, req.body?.script_path, { required: true, label: 'Runnable file' });
    const datasetPath = remoteInputPath(req.user, req.body?.dataset_path, { required: true, label: 'Dataset folder' });
    const venvPath = remoteInputPath(req.user, req.body?.venv_path, { label: 'Virtualenv' });
    const scriptType = ['python', 'notebook', 'bash'].includes(req.body?.script_type) ? req.body.script_type : '';

    const checks = [
      [`test -f ${ssh.shellQuote(scriptPath)}`, 'Runnable file does not exist on HPC'],
      [`test -d ${ssh.shellQuote(datasetPath)}`, 'Dataset folder does not exist on HPC'],
    ];
    if (venvPath) checks.push([`test -f ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))}`, 'Virtualenv must contain bin/activate']);

    if (!ssh.MOCK) {
      for (const [command, message] of checks) {
        const result = await ssh.exec(req, `${command} && echo ok || true`);
        if (!/ok/.test(result.stdout || '')) return res.status(400).json({ error: message });
      }
    }

    const updated = await workspace.updateProjectInputs(req, project.slug, {
      script_path: scriptPath,
      dataset_path: datasetPath,
      venv_path: venvPath,
      script_type: scriptType,
    });
    res.json({ ok: true, project: updated, inputs: updated.inputs });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/notebook-inputs', requireAuth, express.json(), async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);

    const scriptPath = remoteInputPath(req.user, req.body?.script_path, { required: true, label: 'Notebook file' });
    const datasetPath = remoteInputPath(req.user, req.body?.dataset_path, { label: 'Dataset folder' });
    const venvPath = remoteInputPath(req.user, req.body?.venv_path, { label: 'Virtualenv' });

    if (!/\.ipynb$/i.test(scriptPath)) {
      return res.status(400).json({ error: 'Notebook input must be an .ipynb file' });
    }

    const checks = [
      `test -f ${ssh.shellQuote(scriptPath)} || { echo "Notebook file not found: ${scriptPath}" >&2; exit 2; }`,
    ];
    if (datasetPath) checks.push(`test -d ${ssh.shellQuote(datasetPath)} || { echo "Dataset folder not found: ${datasetPath}" >&2; exit 3; }`);
    if (venvPath) checks.push(`test -f ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))} || { echo "Virtualenv activate not found: ${path.posix.join(venvPath, 'bin', 'activate')}" >&2; exit 4; }`);

    const verify = await ssh.exec(req, checks.join('\n'));
    if (verify.stderr) {
      return res.status(400).json({ error: verify.stderr.trim() || 'Could not validate notebook inputs' });
    }

    const updated = await workspace.updateProjectInputs(req, project.slug, {
      script_path: scriptPath,
      dataset_path: datasetPath,
      venv_path: venvPath,
      script_type: 'notebook',
    });
    res.json({ ok: true, project: updated, inputs: updated.inputs });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/venv', requireAuth, express.json(), async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);
    const envName = workspace.cleanSlug(req.body?.name || 'venv');
    const pythonBin = String(req.body?.python || 'python3').trim();
    if (!/^(python3?(\.\d+)?)$/.test(pythonBin)) {
      return res.status(400).json({ error: 'Python command must be python, python3, or python3.x' });
    }
    const installCommand = safeInstallCommand(req.body?.install_command);
    const venvPath = path.posix.join(project.env_dir, envName);
    if (!workspace.isInside(venvPath, project.env_dir)) return res.status(400).json({ error: 'Invalid virtualenv path' });

    const command = `
      mkdir -p ${ssh.shellQuote(project.env_dir)}
      cd ${ssh.shellQuote(project.project_dir)}
      if [ ! -f ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))} ]; then
        ${pythonBin} -m venv ${ssh.shellQuote(venvPath)}
      fi
      . ${ssh.shellQuote(path.posix.join(venvPath, 'bin', 'activate'))}
      python -m pip install --upgrade pip
      ${installCommand ? installCommand : 'true'}
    `;
    const result = await ssh.exec(req, command, { timeoutMs: 600000 });
    if (result.stderr && !/successfully installed|requirement already satisfied|notice|warning/i.test(result.stderr)) {
      return res.status(500).json({ error: result.stderr, output: result.stdout || '' });
    }
    res.json({
      ok: true,
      name: envName,
      path: venvPath,
      output: [result.stdout, result.stderr].filter(Boolean).join('\n'),
      tree: await workspace.projectTree(req, project),
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/:id/unzip', requireAuth, express.json(), async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);
    const zipInput = String(req.body?.zip_path || '').trim();
    const destKind = String(req.body?.dest_kind || 'datasets').toLowerCase();
    const destBase = destKind === 'project' ? project.project_dir : project.dataset_dir;
    const destInput = String(req.body?.dest_path || '.').trim() || '.';
    if (!zipInput) return res.status(400).json({ error: 'zip_path is required' });

    const zipPath = zipInput.startsWith('/') || zipInput.startsWith('~/')
      ? ssh.remoteHomePath(req.user, zipInput)
      : path.posix.normalize(path.posix.join(destBase, zipInput));
    const destPath = destInput.startsWith('/') || destInput.startsWith('~/')
      ? ssh.remoteHomePath(req.user, destInput)
      : path.posix.normalize(path.posix.join(destBase, destInput));
    if (!workspace.isInside(zipPath, req.user.home_dir)) return res.status(400).json({ error: 'Zip path must stay inside your HPC home directory' });
    if (!workspace.isInside(destPath, req.user.home_dir)) return res.status(400).json({ error: 'Destination must stay inside your HPC home directory' });
    if (!/\.zip$/i.test(zipPath)) return res.status(400).json({ error: 'Only .zip files can be unzipped here' });

    const command = `
      test -f ${ssh.shellQuote(zipPath)} || { echo "zip file not found: ${zipPath}" >&2; exit 2; }
      mkdir -p ${ssh.shellQuote(destPath)}
      if command -v unzip >/dev/null 2>&1; then
        unzip -o ${ssh.shellQuote(zipPath)} -d ${ssh.shellQuote(destPath)}
      elif command -v python3 >/dev/null 2>&1; then
        python3 -m zipfile -e ${ssh.shellQuote(zipPath)} ${ssh.shellQuote(destPath)}
      else
        echo "Neither unzip nor python3 is available on this HPC shell." >&2
        exit 127
      fi
    `;
    const result = await ssh.exec(req, command, { timeoutMs: 120000 });
    if (result.stderr && !/inflating:|extracting:|Archive:/i.test(result.stdout || '')) {
      return res.status(500).json({ error: result.stderr, output: result.stdout || '' });
    }
    res.json({ ok: true, output: [result.stdout, result.stderr].filter(Boolean).join('\n'), destination: destPath });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.delete('/orphan/:slug', requireAuth, async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.slug);
    if (!project) return projectNotFound(res);
    await ssh.exec(req, `rm -rf ${ssh.shellQuote(project.project_dir)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const project = await workspace.getProject(req, req.params.id);
    if (!project) return projectNotFound(res);
    await ssh.exec(req, `rm -rf ${ssh.shellQuote(project.project_dir)}`);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;

'use strict';

const path = require('path');

const ssh = require('./sshSession');

const CODE_EXTS = new Set(['.py', '.sh', '.bash']);
const NOTEBOOK_EXTS = new Set(['.ipynb']);

function rootDir(user) {
  const configured = String(process.env.HPC_MANAGER_WORKSPACE || process.env.HPC_MANAGER_WORKSPACE_DIR || '').trim().replace(/\/+$/, '');
  if (configured) return configured.startsWith('/') ? configured : `${String(user.home_dir).replace(/\/+$/, '')}/${configured}`;
  return `${String(user.home_dir).replace(/\/+$/, '')}/HPC_MANAGER_WORKSPACE`;
}

function folderName(name) {
  return String(name || 'project')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'project';
}

function cleanSlug(slug) {
  const out = folderName(slug).replace(/[^\w.\-]/g, '');
  if (!out) throw new Error('Invalid project name');
  return out;
}

function isInside(child, parent) {
  const base = path.posix.normalize(parent).replace(/\/+$/, '');
  const target = path.posix.normalize(child).replace(/\/+$/, '');
  return target === base || target.startsWith(`${base}/`);
}

function safeRel(relPath) {
  const normalized = path.posix.normalize(String(relPath || '').replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized === '..') return path.posix.basename(String(relPath || 'file'));
  return normalized;
}

function safeFileRel(relPath) {
  const safe = safeRel(relPath);
  const parts = safe.split('/').map((part) => part.replace(/[^\w.\- ]+/g, '_').slice(0, 160) || 'file');
  return parts.join('/');
}

function layout(user, slug) {
  const clean = cleanSlug(slug);
  const root = rootDir(user);
  const projectDir = path.posix.join(root, 'projects', clean);
  return {
    id: clean,
    slug: clean,
    root,
    projectDir,
    codeDir: path.posix.join(projectDir, 'code'),
    configsDir: path.posix.join(projectDir, 'configs'),
    logsDir: path.posix.join(projectDir, 'logs'),
    outputsDir: path.posix.join(projectDir, 'outputs'),
    sessionsDir: path.posix.join(projectDir, 'sessions'),
    datasetDir: path.posix.join(root, 'datasets', clean),
    notebookDir: path.posix.join(root, 'notebooks', clean),
    envDir: path.posix.join(root, 'env', clean),
    mappingPath: path.posix.join(projectDir, 'project.json'),
  };
}

function mappingFor(user, { slug, name, description = null }) {
  const l = layout(user, slug);
  return {
    name,
    slug: l.slug,
    description,
    workspace_dir: l.root,
    project_dir: l.projectDir,
    code_dir: l.codeDir,
    dataset_dir: l.datasetDir,
    notebook_dir: l.notebookDir,
    env_dir: l.envDir,
    configs_dir: l.configsDir,
    logs_dir: l.logsDir,
    outputs_dir: l.outputsDir,
    sessions_dir: l.sessionsDir,
    created_by: user.hpc_username,
    updated_at: new Date().toISOString(),
  };
}

async function ensureBase(req) {
  const root = rootDir(req.user);
  await ssh.exec(req, `mkdir -p ${['projects', 'datasets', 'notebooks', 'env'].map(d => ssh.shellQuote(path.posix.join(root, d))).join(' ')}`);
  return root;
}

async function ensureProjectDirs(req, l) {
  const dirs = [l.projectDir, l.codeDir, l.configsDir, l.logsDir, l.outputsDir, l.sessionsDir, l.datasetDir, l.notebookDir, l.envDir];
  await ssh.exec(req, `mkdir -p ${dirs.map(d => ssh.shellQuote(d)).join(' ')}`);
}

async function writeProjectJson(req, project) {
  const l = layout(req.user, project.slug);
  await ensureProjectDirs(req, l);
  const body = JSON.stringify(project, null, 2) + '\n';
  await ssh.writeFile(req, l.mappingPath, Buffer.from(body, 'utf8'));
}

async function readProjectJson(req, slug) {
  const l = layout(req.user, slug);
  const result = await ssh.exec(req, `test -f ${ssh.shellQuote(l.mappingPath)} && cat ${ssh.shellQuote(l.mappingPath)} || true`);
  const text = String(result.stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function createProject(req, { name, description = null }) {
  const baseSlug = cleanSlug(name);
  let slug = baseSlug;
  let i = 2;
  await ensureBase(req);
  while (true) {
    const l = layout(req.user, slug);
    const exists = await ssh.exec(req, `test -e ${ssh.shellQuote(l.projectDir)} && echo exists || true`);
    if (!/exists/.test(exists.stdout || '')) break;
    slug = `${baseSlug}_${i++}`;
  }
  const project = mappingFor(req.user, { slug, name: String(name).trim(), description });
  await writeProjectJson(req, project);
  return normalizeProject(req.user, project);
}

function normalizeProject(user, project) {
  const l = layout(user, project.slug);
  return {
    id: project.slug,
    slug: project.slug,
    name: project.name || project.slug.replace(/_/g, ' '),
    description: project.description || null,
    path: project.project_dir || l.projectDir,
    project_dir: project.project_dir || l.projectDir,
    code_dir: project.code_dir || l.codeDir,
    dataset_dir: project.dataset_dir || l.datasetDir,
    notebook_dir: project.notebook_dir || l.notebookDir,
    env_dir: project.env_dir || l.envDir,
    configs_dir: project.configs_dir || l.configsDir,
    logs_dir: project.logs_dir || l.logsDir,
    outputs_dir: project.outputs_dir || l.outputsDir,
    sessions_dir: project.sessions_dir || l.sessionsDir,
    inputs: project.inputs || {},
    mapping_path: l.mappingPath,
    created_at: project.created_at || null,
    updated_at: project.updated_at || null,
    folder_exists: true,
    status: 'ok',
  };
}

async function updateProjectInputs(req, slug, inputs) {
  const current = await getProject(req, slug);
  if (!current) return null;
  const raw = await readProjectJson(req, current.slug);
  const project = raw || mappingFor(req.user, { slug: current.slug, name: current.name });
  project.inputs = {
    script_path: inputs.script_path || '',
    dataset_path: inputs.dataset_path || '',
    venv_path: inputs.venv_path || '',
    script_type: inputs.script_type || '',
    updated_at: new Date().toISOString(),
  };
  project.updated_at = new Date().toISOString();
  await writeProjectJson(req, project);
  return normalizeProject(req.user, project);
}

async function countFiles(req, dir) {
  const result = await ssh.exec(req, `test -d ${ssh.shellQuote(dir)} && find ${ssh.shellQuote(dir)} -type f | wc -l || printf 0`);
  return parseInt(result.stdout, 10) || 0;
}

async function listProjects(req) {
  const root = await ensureBase(req);
  const projectsRoot = path.posix.join(root, 'projects');
  const found = await ssh.exec(req, `find ${ssh.shellQuote(projectsRoot)} -mindepth 1 -maxdepth 1 -type d -printf '%f\\n' 2>/dev/null || true`);
  const slugs = (found.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b));
  const projects = [];
  for (const slug of slugs) {
    const l = layout(req.user, slug);
    const fromJson = await readProjectJson(req, slug);
    const project = normalizeProject(req.user, fromJson || mappingFor(req.user, { slug, name: slug.replace(/_/g, ' ') }));
    project.file_counts = {
      code: await countFiles(req, l.codeDir),
      notebooks: await countFiles(req, l.notebookDir),
      data: await countFiles(req, l.datasetDir),
      datasets: await countFiles(req, l.datasetDir),
      env: await countFiles(req, l.envDir),
      logs: await countFiles(req, l.logsDir),
      outputs: await countFiles(req, l.outputsDir),
    };
    projects.push(project);
  }
  return { projects, workspace_dir: root, hpc_web_dir: root };
}

async function getProject(req, slug) {
  const l = layout(req.user, slug);
  const exists = await ssh.exec(req, `test -d ${ssh.shellQuote(l.projectDir)} && echo exists || true`);
  if (!/exists/.test(exists.stdout || '')) return null;
  const fromJson = await readProjectJson(req, slug);
  return normalizeProject(req.user, fromJson || mappingFor(req.user, { slug, name: slug.replace(/_/g, ' ') }));
}

function uploadTargetFor(project, kind, relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  let bucket = kind || 'auto';
  if (bucket === 'auto') {
    if (NOTEBOOK_EXTS.has(ext)) bucket = 'notebooks';
    else if (CODE_EXTS.has(ext)) bucket = 'code';
    else bucket = 'datasets';
  }
  if (bucket === 'dataset') bucket = 'datasets';
  if (bucket === 'notebook') bucket = 'notebooks';

  const base = {
    code: project.code_dir,
    notebooks: project.notebook_dir,
    datasets: project.dataset_dir,
    env: project.env_dir,
  }[bucket] || project.code_dir;

  return { bucket, base, dest: path.posix.join(base, safeFileRel(relPath)) };
}

async function saveUpload(req, project, file, relPath, kind = 'auto') {
  const target = uploadTargetFor(project, kind, relPath || file.originalname);
  await ssh.exec(req, `mkdir -p ${ssh.shellQuote(path.posix.dirname(target.dest))}`);
  await ssh.writeFile(req, target.dest, file.buffer);
  return {
    name: path.posix.basename(target.dest),
    bucket: target.bucket,
    folder: target.bucket,
    size: file.size || file.buffer.length,
    path: target.dest,
  };
}

async function walkFiles(req, dir) {
  const result = await ssh.exec(
    req,
    `test -d ${ssh.shellQuote(dir)} && find ${ssh.shellQuote(dir)} -type f -printf '%P\\t%s\\t%TY-%Tm-%TdT%TH:%TM:%TS\\n' 2>/dev/null || true`
  );
  return (result.stdout || '').split('\n').filter(Boolean).map((line) => {
    const [relPath, size, mtime] = line.split('\t');
    return {
      name: path.posix.basename(relPath),
      relPath,
      rel_path: relPath,
      path: path.posix.join(dir, relPath),
      absPath: path.posix.join(dir, relPath),
      size: Number(size) || 0,
      mtime,
    };
  });
}

async function walkDirs(req, dir) {
  const result = await ssh.exec(
    req,
    `test -d ${ssh.shellQuote(dir)} && find ${ssh.shellQuote(dir)} -mindepth 1 -type d -printf '%P\\n' 2>/dev/null || true`
  );
  return (result.stdout || '').split('\n').filter(Boolean).map((relPath) => ({
    name: path.posix.basename(relPath),
    relPath,
    rel_path: relPath,
    path: path.posix.join(dir, relPath),
    absPath: path.posix.join(dir, relPath),
    type: 'dir',
  }));
}

async function listVirtualenvs(req, dir) {
  const result = await ssh.exec(
    req,
    `test -d ${ssh.shellQuote(dir)} && find ${ssh.shellQuote(dir)} -mindepth 2 -maxdepth 3 -type f -path '*/bin/activate' -printf '%p\\n' 2>/dev/null | sed 's#/bin/activate$##' || true`
  );
  return (result.stdout || '').split('\n').filter(Boolean).map((absPath) => ({
    name: path.posix.basename(absPath),
    relPath: path.posix.relative(dir, absPath),
    rel_path: path.posix.relative(dir, absPath),
    path: absPath,
    absPath,
    type: 'venv',
  }));
}

async function projectTree(req, project) {
  return {
    code: await walkFiles(req, project.code_dir),
    notebooks: await walkFiles(req, project.notebook_dir),
    datasets: await walkFiles(req, project.dataset_dir),
    dataset_dirs: await walkDirs(req, project.dataset_dir),
    env: await walkFiles(req, project.env_dir),
    venvs: await listVirtualenvs(req, project.env_dir),
    configs: await walkFiles(req, project.configs_dir),
    logs: await walkFiles(req, project.logs_dir),
    outputs: await walkFiles(req, project.outputs_dir),
  };
}

module.exports = {
  CODE_EXTS,
  NOTEBOOK_EXTS,
  rootDir,
  folderName,
  cleanSlug,
  isInside,
  layout,
  ensureBase,
  ensureProjectDirs,
  createProject,
  getProject,
  listProjects,
  projectTree,
  saveUpload,
  updateProjectInputs,
  mappingFor,
  writeProjectJson,
};

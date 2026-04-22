'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { promisify } = require('util');

const parser = require('./parser');

const execFileAsync = promisify(execFile);

// If USE_MOCK_PBS=1, return canned data. Useful for developing off-cluster.
const USE_MOCK = process.env.USE_MOCK_PBS === '1';

/* ---------------------------------------------------------------------------
 * Safe exec helpers
 *
 * Never use string concatenation with shell=true. Always pass argv arrays to
 * execFile so the arguments are never re-interpreted by a shell.
 * ------------------------------------------------------------------------- */

async function run(cmd, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: 15000,
      maxBuffer: 20 * 1024 * 1024,
      ...opts,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message,
      code: err.code,
    };
  }
}

/* ---------------------------------------------------------------------------
 * Path validation — prevents path traversal
 * ------------------------------------------------------------------------- */

/**
 * Ensure `target` is strictly inside `root`. Returns the absolute resolved
 * path, or throws. Use on every file/dir path that comes from user input.
 */
function assertInside(target, root) {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(root, target || '.');
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path traversal blocked: ${target}`);
  }
  return absTarget;
}

/**
 * PBS IDs look like "12345" or "12345.pbsserver". Block anything else to
 * prevent injection into qdel / qstat arguments.
 */
function assertPbsId(id) {
  if (!id || typeof id !== 'string') throw new Error('Missing PBS job id');
  if (!/^\d+(\.[\w\-\.]+)?$/.test(id)) throw new Error(`Invalid PBS job id: ${id}`);
  return id;
}

/* ---------------------------------------------------------------------------
 * PBS commands
 * ------------------------------------------------------------------------- */

async function qstatAll() {
  if (USE_MOCK) return mockQstat();
  const { ok, stdout, stderr } = await run('qstat', ['-a']);
  if (!ok) return { jobs: [], error: stderr };
  return { jobs: parser.parseQstatA(stdout) };
}

async function qstatUser(username) {
  if (USE_MOCK) return mockQstat(username);
  if (!/^[\w\.\-]+$/.test(username)) throw new Error('Invalid username');
  const { ok, stdout, stderr } = await run('qstat', ['-u', username]);
  if (!ok) return { jobs: [], error: stderr };
  return { jobs: parser.parseQstatA(stdout) };
}

async function qstatFull(jobId) {
  assertPbsId(jobId);
  if (USE_MOCK) return { info: {} };
  const { ok, stdout, stderr } = await run('qstat', ['-f', jobId]);
  if (!ok) return { info: {}, error: stderr };
  return { info: parser.parseQstatF(stdout) };
}

async function pbsnodes() {
  if (USE_MOCK) return mockPbsnodes();
  const { ok, stdout, stderr } = await run('pbsnodes', ['-a']);
  if (!ok) return { nodes: [], error: stderr };
  return { nodes: parser.parsePbsnodes(stdout) };
}

async function qdel(jobId) {
  assertPbsId(jobId);
  if (USE_MOCK) return { ok: true, stdout: 'mock: cancelled' };
  return run('qdel', [jobId]);
}

/**
 * Submit a PBS script by writing it to disk first, then calling
 * `qsub <path>` — NEVER by piping a user-provided string to a shell.
 */
async function qsub({ pbsScript, workingDir }) {
  if (!pbsScript || typeof pbsScript !== 'string') throw new Error('Missing pbsScript');
  const dir = workingDir || os.tmpdir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const scriptName = `hpcmgr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.pbs`;
  const scriptPath = path.join(dir, scriptName);
  fs.writeFileSync(scriptPath, pbsScript, { mode: 0o755 });

  if (USE_MOCK) {
    return {
      ok: true,
      pbs_job_id: `${Math.floor(100000 + Math.random() * 900000)}.mockserver`,
      script_path: scriptPath,
    };
  }

  const { ok, stdout, stderr } = await run('qsub', [scriptPath], { cwd: dir });
  if (!ok) return { ok: false, error: stderr || stdout, script_path: scriptPath };

  // qsub prints the job id on stdout, like "12345.pbsserver"
  const pbs_job_id = stdout.trim().split('\n').pop().trim();
  return { ok: true, pbs_job_id, script_path: scriptPath };
}

/* ---------------------------------------------------------------------------
 * PBS script generation
 * ------------------------------------------------------------------------- */

/**
 * Build a PBS script from validated inputs. All string interpolation happens
 * HERE after validation, never with raw user input.
 */
function buildPbsScript({
  name,
  queue,
  gpus,
  walltime,
  baseDir,
  venvPath,
  scriptPath,
  scriptType,   // 'python' | 'notebook' | 'bash'
  extraEnv,     // optional extra shell lines
}) {
  // ---- Validate every field ------------------------------------------------
  if (!/^[\w\-\.]{1,60}$/.test(name || '')) throw new Error('Invalid job name');
  if (!/^[\w\-]+$/.test(queue || '')) throw new Error('Invalid queue');
  const ngpus = Math.max(0, Math.min(8, parseInt(gpus, 10) || 0));
  if (!/^\d{1,3}:\d{2}:\d{2}$/.test(walltime || '')) throw new Error('Invalid walltime (HH:MM:SS)');
  if (!baseDir || !path.isAbsolute(baseDir)) throw new Error('baseDir must be absolute');
  if (scriptPath && !/^[\w\-\.\/]+$/.test(scriptPath)) throw new Error('Invalid script path');

  const type = ['python', 'notebook', 'bash'].includes(scriptType) ? scriptType : 'python';

  // ---- Resource line -------------------------------------------------------
  // PBS: "select=1:ncpus=X:ngpus=Y"
  const ncpus = ngpus > 0 ? ngpus * 8 : 4;
  const resourceLine = ngpus > 0
    ? `#PBS -l select=1:ncpus=${ncpus}:ngpus=${ngpus}`
    : `#PBS -l select=1:ncpus=${ncpus}`;

  // ---- Execution body ------------------------------------------------------
  let runBody = '';
  if (type === 'notebook') {
    runBody = `jupyter nbconvert --to notebook --execute "${scriptPath}" \\
  --output "${path.basename(scriptPath, '.ipynb')}_executed.ipynb" \\
  --ExecutePreprocessor.timeout=-1`;
  } else if (type === 'bash') {
    runBody = `bash "${scriptPath}"`;
  } else {
    runBody = `python -u "${scriptPath}"`;
  }

  const envBlock = venvPath
    ? `# Activate virtualenv\nsource "${venvPath}/bin/activate"\n`
    : '';

  return `#!/bin/bash
#PBS -N ${name}
#PBS -q ${queue}
${resourceLine}
#PBS -l walltime=${walltime}
#PBS -o ${baseDir}/logs/${name}.o
#PBS -e ${baseDir}/logs/${name}.e
#PBS -j oe
#PBS -V

# ----------------------------------------------------------------------------
# Generated by HPC Job Manager on ${new Date().toISOString()}
# ----------------------------------------------------------------------------

cd "${baseDir}"
mkdir -p logs

echo "=========================================="
echo "Job ID     : \${PBS_JOBID}"
echo "Job name   : \${PBS_JOBNAME}"
echo "Node       : \$(hostname)"
echo "Start      : \$(date)"
echo "Working dir: \$(pwd)"
echo "GPUs       : ${ngpus}"
echo "=========================================="

${envBlock}${extraEnv ? extraEnv + '\n' : ''}
# ---- Run -------------------------------------------------------------------
${runBody}

RC=\$?
echo "=========================================="
echo "End        : \$(date)"
echo "Exit code  : \${RC}"
echo "=========================================="
exit \${RC}
`;
}

/* ---------------------------------------------------------------------------
 * Mock data for off-cluster development (USE_MOCK_PBS=1)
 * ------------------------------------------------------------------------- */

function mockQstat(username) {
  const jobs = [
    { pbs_job_id: '100234', user: username || 'yogesh', queue: 'gpu', name: 'tumor_effnet',
      session_id: '--', nodes: '1', tasks: '8', memory: '32gb', req_time: '04:00',
      status: 'R', elapsed: '01:23' },
    { pbs_job_id: '100235', user: username || 'yogesh', queue: 'gpu', name: 'tumor_convnext',
      session_id: '--', nodes: '1', tasks: '8', memory: '32gb', req_time: '04:00',
      status: 'Q', elapsed: '--' },
  ];
  return { jobs };
}

function mockPbsnodes() {
  return {
    nodes: [
      { name: 'gpu01', state: 'free', ncpus_avail: 64, ncpus_assigned: 8,
        ngpus_avail: 8, ngpus_assigned: 1, mem_avail: '512gb', mem_assigned: '32gb',
        jobs: ['100234'], raw: {} },
      { name: 'gpu02', state: 'job-busy', ncpus_avail: 64, ncpus_assigned: 64,
        ngpus_avail: 8, ngpus_assigned: 8, mem_avail: '512gb', mem_assigned: '480gb',
        jobs: ['100220', '100221'], raw: {} },
    ],
  };
}

module.exports = {
  qstatAll,
  qstatUser,
  qstatFull,
  pbsnodes,
  qdel,
  qsub,
  buildPbsScript,
  assertInside,
  assertPbsId,
};

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const { requireAuth } = require('../middleware/auth');
const pbs = require('../services/pbs');

const execFileAsync = promisify(execFile);
const router = express.Router();

const USE_MOCK = process.env.USE_MOCK_PBS === '1';

async function run(cmd, args = []) {
  if (USE_MOCK) return mockOutput(cmd, args);
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: 15000,
      maxBuffer: 5 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (err) {
    return {
      stdout: err.stdout || '',
      stderr: err.stderr || err.message,
    };
  }
}

function filterLines(text, matcher) {
  return text.split('\n').filter(line => matcher(line)).join('\n');
}

function resolveHomePath(user, input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Path is required');

  const home = path.resolve(user.home_dir);
  let target;
  if (raw === '~') target = home;
  else if (raw.startsWith('~/')) target = path.join(home, raw.slice(2));
  else if (path.isAbsolute(raw)) target = path.resolve(raw);
  else target = path.resolve(home, raw);

  const rel = path.relative(home, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path must stay inside your home directory');
  }
  return target;
}

async function readTail(filePath, maxBytes = 64 * 1024) {
  const stat = await fs.promises.stat(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

function mockOutput(cmd, args) {
  const joined = [cmd, ...args].join(' ');
  if (cmd === 'qstat' && args.includes('-x')) {
    return { stdout: `100111.mgmt01 yogesh.rathia gpu phase3_done -- 1 8 32gb 03:00 F 03:01\n`, stderr: '' };
  }
  if (cmd === 'qstat' && args.includes('-f')) {
    return { stdout: `Job Id: ${args.at(-1)}\n    Job_Name = phase3_finetune\n    job_state = R\n    queue = gpu\n    resources_used.walltime = 00:42:10\n`, stderr: '' };
  }
  if (cmd === 'qstat') {
    return { stdout: `Job ID          Username       Queue    Jobname          SessID NDS TSK Memory Time  S Time\n--------------- -------------- -------- ---------------- ------ --- --- ------ ----- - -----\n19349.mgmt01    yogesh.rathia  gpu      phase3_finetune  12345    1   8  32gb  03:00 R 00:42\n19350.mgmt01    yogesh.rathia  gpu      phase3_eval         --    1   8  32gb  02:00 Q   --\n`, stderr: '' };
  }
  if (cmd === 'pbsnodes') {
    return { stdout: `gpu01\n     resources_available.ngpus = 8\n     resources_assigned.ngpus = 6\n\ngpu02\n     resources_available.ngpus = 8\n     resources_assigned.ngpus = 8\n`, stderr: '' };
  }
  if (cmd === 'qdel') return { stdout: `mock: cancelled ${args[0]}\n`, stderr: '' };
  return { stdout: `mock output for ${joined}\n`, stderr: '' };
}

router.post('/run', requireAuth, express.json(), async (req, res) => {
  const id = String(req.body?.id || '');
  const jobId = String(req.body?.jobId || '').trim();
  const inputPath = String(req.body?.path || '').trim();

  try {
    let command = '';
    let stdout = '';
    let stderr = '';

    if (id === 'qstat-user') {
      command = `qstat -u ${req.user.hpc_username}`;
      ({ stdout, stderr } = await run('qstat', ['-u', req.user.hpc_username]));
    } else if (id === 'qstat-all') {
      command = 'qstat -a';
      ({ stdout, stderr } = await run('qstat', ['-a']));
    } else if (id === 'qstat-gpu') {
      command = 'qstat -a | grep gpu';
      const out = await run('qstat', ['-a']);
      stdout = filterLines(out.stdout, line => /gpu/i.test(line));
      stderr = out.stderr;
    } else if (id === 'qstat-running') {
      command = 'qstat -a | grep " R "';
      const out = await run('qstat', ['-a']);
      stdout = filterLines(out.stdout, line => /\sR\s/.test(line));
      stderr = out.stderr;
    } else if (id === 'qstat-queued') {
      command = 'qstat -a | grep " Q "';
      const out = await run('qstat', ['-a']);
      stdout = filterLines(out.stdout, line => /\sQ\s/.test(line));
      stderr = out.stderr;
    } else if (id === 'qstat-finished') {
      command = `qstat -x | grep ${req.user.hpc_username.split('.')[0]}`;
      const out = await run('qstat', ['-x']);
      const needle = req.user.hpc_username.split('.')[0].toLowerCase();
      stdout = filterLines(out.stdout, line => line.toLowerCase().includes(needle));
      stderr = out.stderr;
    } else if (id === 'qstat-full') {
      pbs.assertPbsId(jobId);
      command = `qstat -f ${jobId}`;
      ({ stdout, stderr } = await run('qstat', ['-f', jobId]));
    } else if (id === 'qdel') {
      pbs.assertPbsId(jobId);
      command = `qdel ${jobId}`;
      ({ stdout, stderr } = await run('qdel', [jobId]));
    } else if (id === 'pbsnodes-gpu') {
      command = 'pbsnodes gpu01 gpu02 | grep -E "(^gpu|ngpus)"';
      const out = await run('pbsnodes', ['gpu01', 'gpu02']);
      stdout = filterLines(out.stdout, line => /(^gpu|ngpus)/i.test(line.trim()));
      stderr = out.stderr;
    } else if (id === 'tail-file') {
      const filePath = resolveHomePath(req.user, inputPath);
      command = `tail -f ${inputPath}`;
      stdout = await readTail(filePath);
    } else if (id === 'cat-file') {
      const filePath = resolveHomePath(req.user, inputPath);
      command = `cat ${inputPath}`;
      stdout = await readTail(filePath, 256 * 1024);
    } else if (id === 'ls-dir') {
      const dirPath = resolveHomePath(req.user, inputPath);
      command = `ls ${inputPath}`;
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      stdout = entries.map(e => e.isDirectory() ? `${e.name}/` : e.name).join('\n');
    } else {
      return res.status(400).json({ error: 'Unknown command button' });
    }

    res.json({
      command,
      output: [stdout, stderr].filter(Boolean).join(stderr && stdout ? '\n' : '') || '(no output)',
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;

'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');

const sessions = new Map();
const mockJobs = new Map();
const mockJobCounters = new Map();
const MOCK = process.env.USE_MOCK_PBS === '1' || process.env.USE_MOCK_SSH === '1';

function sessionKey(reqOrSocket) {
  const req = reqOrSocket.request || reqOrSocket;
  return req.sessionID || req.session?.id;
}

function mockRoot(username) {
  return path.join(process.cwd(), '.mock_hpc', username || 'mock');
}

function ensureMockHome(username) {
  const root = mockRoot(username);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, 'HPC_WEB'), { recursive: true });
  return root;
}

function ensureMockJobs(username) {
  if (!mockJobs.has(username)) mockJobs.set(username, []);
  if (!mockJobCounters.has(username)) mockJobCounters.set(username, 19348);
  return mockJobs.get(username);
}

function mockLocalPath(username, remotePath) {
  const rel = String(remotePath || '').replace(/^\/home\/[^/]+\/?/, '').replace(/\//g, path.sep);
  return path.join(mockRoot(username), rel);
}

function mockRemotePath(username, localPath) {
  const rel = path.relative(mockRoot(username), localPath).split(path.sep).join('/');
  return `/home/${username}/${rel}`.replace(/\/+/g, '/');
}

function unquote(value) {
  return String(value || '').trim().replace(/^['"]|['"]$/g, '');
}

function shellArgs(command) {
  const matches = [...String(command || '').matchAll(/'([^']*)'|(\S+)/g)];
  return matches.map(m => m[1] ?? m[2]);
}

function mkdirRecursiveLocal(targets = []) {
  for (const target of targets) fs.mkdirSync(target, { recursive: true });
}

function removeRecursiveLocal(targets = []) {
  for (const target of targets) fs.rmSync(target, { recursive: true, force: true });
}

function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function listTreeFiles(rootDir, baseDir = rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) out.push(...listTreeFiles(full, baseDir));
    else {
      const stat = fs.statSync(full);
      out.push({ localPath: full, relPath: path.relative(baseDir, full).split(path.sep).join('/'), stat });
    }
  }
  return out;
}

function listTreeDirs(rootDir, baseDir = rootDir, minDepth = 1, currentDepth = 0) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(rootDir, entry.name);
    const depth = currentDepth + 1;
    if (depth >= minDepth) {
      out.push({ localPath: full, relPath: path.relative(baseDir, full).split(path.sep).join('/') });
    }
    out.push(...listTreeDirs(full, baseDir, minDepth, depth));
  }
  return out;
}

function isoDateTime(date) {
  const d = new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function lsLine(username, name, stat, isDir) {
  const type = isDir ? 'd' : '-';
  const perms = `${type}rwxr-xr-x`;
  return `${perms} 1 ${username} ${username} ${stat.size} ${isoDateTime(stat.mtime)} ${name}`;
}

function readLastBytes(filePath, bytes) {
  const buffer = fs.readFileSync(filePath);
  return buffer.slice(Math.max(0, buffer.length - bytes)).toString('utf8');
}

function readLastLines(filePath, count) {
  const lines = readFileSafe(filePath).split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - count)).join('\n');
}

function parsePbsMeta(username, remoteScriptPath) {
  const local = mockLocalPath(username, remoteScriptPath);
  const script = readFileSafe(local);
  const name = script.match(/^#PBS\s+-N\s+(.+)$/m)?.[1]?.trim() || path.posix.basename(remoteScriptPath, '.pbs') || 'mock_job';
  const queue = script.match(/^#PBS\s+-q\s+(.+)$/m)?.[1]?.trim() || 'gpu';
  const walltime = script.match(/^#PBS\s+-l\s+walltime=(.+)$/m)?.[1]?.trim() || '04:00:00';
  const select = script.match(/^#PBS\s+-l\s+select=1:ncpus=(\d+)(?::ngpus=(\d+))?/m);
  const tasks = select?.[1] || '1';
  return { name, queue, walltime, tasks };
}

function createMockJob(username, remoteScriptPath) {
  ensureMockJobs(username);
  const next = (mockJobCounters.get(username) || 19348) + 1;
  mockJobCounters.set(username, next);
  const meta = parsePbsMeta(username, remoteScriptPath);
  const job = {
    pbs_job_id: `${next}.mgmt01`,
    user: username,
    queue: meta.queue,
    name: meta.name,
    session_id: String(12000 + next),
    nodes: '1',
    tasks: meta.tasks,
    memory: '--',
    req_time: meta.walltime,
    status: 'R',
    elapsed: '00:00',
  };
  mockJobs.get(username).push(job);
  return job;
}

function removeMockJob(jobId) {
  let removed = false;
  for (const [username, jobs] of mockJobs.entries()) {
    const next = jobs.filter(job => job.pbs_job_id !== jobId);
    if (next.length !== jobs.length) {
      mockJobs.set(username, next);
      removed = true;
    }
  }
  return removed;
}

function allMockJobs() {
  return [...mockJobs.values()].flat();
}

function renderQstatTable(jobs = []) {
  const header = 'Job ID          Username       Queue    Jobname          SessID NDS TSK Memory Time  S Time\n--------------- -------------- -------- ---------------- ------ --- --- ------ ----- - -----\n';
  const rows = jobs.map(job => {
    const cols = [
      job.pbs_job_id.padEnd(15),
      String(job.user || '').padEnd(14),
      String(job.queue || '').padEnd(8),
      String(job.name || '').padEnd(16),
      String(job.session_id || '--').padEnd(6),
      String(job.nodes || '1').padEnd(3),
      String(job.tasks || '1').padEnd(3),
      String(job.memory || '--').padEnd(6),
      String(job.req_time || '--').padEnd(5),
      String(job.status || 'Q').padEnd(1),
      String(job.elapsed || '--'),
    ];
    return cols.join(' ');
  }).join('\n');
  return header + (rows ? rows + '\n' : '');
}

function mockExec(command, username) {
  ensureMockHome(username);
  ensureMockJobs(username);
  const clean = String(command || '').trim();
  const dePathed = clean.replace(/^PATH=\"[^\"]*\"\s+/, '');

  if (/^\s*clear\s*$/.test(clean)) return { stdout: '\x1bc', stderr: '', code: 0 };
  if (/^\s*whoami\s*$/.test(clean)) return { stdout: `${username}\n`, stderr: '', code: 0 };
  if (/^\s*hostname\s*$/.test(clean)) return { stdout: 'mock-hpc\n', stderr: '', code: 0 };
  if (/^\s*pwd\s*$/.test(clean)) return { stdout: `/home/${username}\n`, stderr: '', code: 0 };
  if (/echo\s+\$HOME/.test(clean)) return { stdout: `/home/${username}\n`, stderr: '', code: 0 };

  if (/qdel\s+/.test(clean)) {
    const jobId = clean.match(/qdel\s+([^\s'"]+)/)?.[1] || '';
    const removed = removeMockJob(jobId);
    return { stdout: removed ? `mock: cancelled ${jobId}\n` : '', stderr: removed ? '' : `Unknown Job Id ${jobId}\n`, code: removed ? 0 : 1 };
  }

  if (/qsub\s+/.test(clean)) {
    const remoteScriptPath = clean.match(/qsub\s+'([^']+)'/)?.[1] || clean.match(/qsub\s+([^\s]+)/)?.[1] || '';
    const job = createMockJob(username, remoteScriptPath);
    return { stdout: `${job.pbs_job_id}\n`, stderr: '', code: 0 };
  }

  if (/qstat\s+-x/.test(clean)) {
    return { stdout: `100111.mgmt01 ${username} gpu phase3_done -- 1 8 32gb 03:00 F 03:01\n`, stderr: '', code: 0 };
  }

  if (/qstat\s+-f/.test(clean)) {
    const jobId = clean.trim().split(/\s+/).pop();
    const job = allMockJobs().find(item => item.pbs_job_id === jobId);
    if (!job) return { stdout: '', stderr: `Unknown Job Id ${jobId}\n`, code: 1 };
    return {
      stdout: `Job Id: ${job.pbs_job_id}\n    Job_Name = ${job.name}\n    job_state = ${job.status}\n    queue = ${job.queue}\n    exec_host = gpu01/0\n    resources_used.walltime = 00:42:10\n    comment = Job run at Thu Apr 23 at 23:00 on (gpu01:ncpus=${job.tasks}:ngpus=${job.queue === 'gpu' ? 1 : 0})\n`,
      stderr: '',
      code: 0,
    };
  }

  if (/qstat\s+-u/.test(clean)) {
    const requested = clean.match(/qstat\s+-u\s+'?([^'"\s]+)'?/)?.[1] || username;
    const jobs = allMockJobs().filter(job => job.user === requested);
    return { stdout: renderQstatTable(jobs), stderr: '', code: 0 };
  }

  if (/qstat\s+-a/.test(clean) || /^qstat\s*$/.test(clean)) {
    return { stdout: renderQstatTable(allMockJobs()), stderr: '', code: 0 };
  }

  if (/pbsnodes/.test(clean)) {
    return {
      stdout: `gpu01\n     state = free\n     resources_available.ncpus = 104\n     resources_assigned.ncpus = 84\n     resources_available.ngpus = 8\n     resources_assigned.ngpus = 7\n\ngpu02\n     state = free\n     resources_available.ncpus = 104\n     resources_assigned.ncpus = 96\n     resources_available.ngpus = 8\n     resources_assigned.ngpus = 6\n`,
      stderr: '',
      code: 0,
    };
  }

  if (/mkdir\s+-p/.test(clean)) {
    mkdirRecursiveLocal(shellArgs(clean).filter(arg => arg !== 'mkdir' && arg !== '-p').map(arg => mockLocalPath(username, arg)));
    return { stdout: '', stderr: '', code: 0 };
  }

  if (/rm\s+-rf/.test(clean)) {
    removeRecursiveLocal(shellArgs(clean).filter(arg => arg !== 'rm' && arg !== '-rf').map(arg => mockLocalPath(username, arg)));
    return { stdout: '', stderr: '', code: 0 };
  }

  const markerTail = clean.match(/^if test -f '([^']+)'; then printf '([^']*)'; tail -c (\d+) '([^']+)'; fi$/);
  if (markerTail) {
    const filePath = mockLocalPath(username, markerTail[1]);
    if (!fs.existsSync(filePath)) return { stdout: '', stderr: '', code: 0 };
    return { stdout: markerTail[2].replace(/\\n/g, '\n') + readLastBytes(filePath, Number(markerTail[3])), stderr: '', code: 0 };
  }

  const testEcho = clean.match(/^test\s+-(f|d|e)\s+'([^']+)'\s+&&\s+echo\s+([A-Za-z0-9_]+)\s+\|\|\s+true$/);
  if (testEcho) {
    const local = mockLocalPath(username, testEcho[2]);
    const exists = testEcho[1] === 'd' ? fs.existsSync(local) && fs.statSync(local).isDirectory()
      : testEcho[1] === 'f' ? fs.existsSync(local) && fs.statSync(local).isFile()
      : fs.existsSync(local);
    return { stdout: exists ? `${testEcho[3]}\n` : '', stderr: '', code: 0 };
  }

  const catIfExists = clean.match(/^test\s+-f\s+'([^']+)'\s+&&\s+cat\s+'([^']+)'\s+\|\|\s+true$/);
  if (catIfExists) {
    const filePath = mockLocalPath(username, catIfExists[1]);
    return { stdout: fs.existsSync(filePath) ? readFileSafe(filePath) : '', stderr: '', code: 0 };
  }

  const findCount = clean.match(/^test\s+-d\s+'([^']+)'\s+&&\s+find\s+'([^']+)'\s+-type\s+f\s+\|\s+wc\s+-l\s+\|\|\s+printf\s+0$/);
  if (findCount) {
    const dir = mockLocalPath(username, findCount[1]);
    return { stdout: `${listTreeFiles(dir).length}\n`, stderr: '', code: 0 };
  }

  const findDirsTop = clean.match(/^find\s+'([^']+)'\s+-mindepth\s+1\s+-maxdepth\s+1\s+-type\s+d\s+-printf\s+'%f\\n'\s+2>\/dev\/null\s+\|\|\s+true$/);
  if (findDirsTop) {
    const dir = mockLocalPath(username, findDirsTop[1]);
    const entries = fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
      : [];
    return { stdout: entries.join('\n') + (entries.length ? '\n' : ''), stderr: '', code: 0 };
  }

  const walkFilesPrintf = clean.match(/^test\s+-d\s+'([^']+)'\s+&&\s+find\s+'([^']+)'\s+-type\s+f\s+-printf\s+'%P\\t%s\\t%TY-%Tm-%TdT%TH:%TM:%TS\\n'\s+2>\/dev\/null\s+\|\|\s+true$/);
  if (walkFilesPrintf) {
    const dir = mockLocalPath(username, walkFilesPrintf[1]);
    const lines = listTreeFiles(dir).map(item => {
      const d = new Date(item.stat.mtime);
      const pad = n => String(n).padStart(2, '0');
      const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      return `${item.relPath}\t${item.stat.size}\t${ts}`;
    });
    return { stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '', code: 0 };
  }

  const walkDirsPrintf = clean.match(/^test\s+-d\s+'([^']+)'\s+&&\s+find\s+'([^']+)'\s+-mindepth\s+1\s+-type\s+d\s+-printf\s+'%P\\n'\s+2>\/dev\/null\s+\|\|\s+true$/);
  if (walkDirsPrintf) {
    const dir = mockLocalPath(username, walkDirsPrintf[1]);
    const lines = listTreeDirs(dir, dir, 1).map(item => item.relPath);
    return { stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '', code: 0 };
  }

  const walkVenvs = clean.match(/^test\s+-d\s+'([^']+)'\s+&&\s+find\s+'([^']+)'\s+-mindepth\s+2\s+-maxdepth\s+3\s+-type\s+f\s+-path\s+'\*\/bin\/activate'\s+-printf\s+'%p\\n'\s+2>\/dev\/null\s+\|\s+sed\s+'s#\/bin\/activate\\$##'\s+\|\|\s+true$/);
  if (walkVenvs) {
    const dir = mockLocalPath(username, walkVenvs[1]);
    const files = listTreeFiles(dir).filter(item => /\/bin\/activate$/.test(item.relPath));
    const lines = files.map(item => mockRemotePath(username, item.localPath).replace(/\/bin\/activate$/, ''));
    return { stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '', code: 0 };
  }

  const lsDir = clean.match(/^ls\s+-la(?:h)?(?:\s+--time-style=long-iso)?\s+'([^']+)'$/);
  if (lsDir) {
    const dir = mockLocalPath(username, lsDir[1]);
    if (!fs.existsSync(dir)) return { stdout: '', stderr: `ls: cannot access '${lsDir[1]}': No such file or directory\n`, code: 2 };
    const entries = fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
      const full = path.join(dir, entry.name);
      const stat = fs.statSync(full);
      return lsLine(username, entry.name, stat, entry.isDirectory());
    });
    return { stdout: `total ${entries.length}\n${entries.join('\n')}${entries.length ? '\n' : ''}`, stderr: '', code: 0 };
  }

  const tailBytes = clean.match(/^tail\s+-c\s+(\d+)\s+'([^']+)'$/);
  if (tailBytes) {
    const filePath = mockLocalPath(username, tailBytes[2]);
    return { stdout: fs.existsSync(filePath) ? readLastBytes(filePath, Number(tailBytes[1])) : '', stderr: '', code: 0 };
  }

  const tailLines = clean.match(/^tail\s+-n\s+(\d+)\s+'([^']+)'$/);
  if (tailLines) {
    const filePath = mockLocalPath(username, tailLines[2]);
    return { stdout: fs.existsSync(filePath) ? readLastLines(filePath, Number(tailLines[1])) : '', stderr: '', code: 0 };
  }

  const catFile = clean.match(/^cat\s+'([^']+)'$/);
  if (catFile) {
    const filePath = mockLocalPath(username, catFile[1]);
    return { stdout: fs.existsSync(filePath) ? readFileSafe(filePath) : '', stderr: '', code: 0 };
  }

  if (/^\s*pwd\s*$/.test(dePathed)) return { stdout: `/home/${username}\n`, stderr: '', code: 0 };
  return { stdout: `mock$ ${command}\n`, stderr: '', code: 0 };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function remoteHomePath(user, input = '.') {
  const raw = String(input || '.').trim();
  const home = String(user.home_dir || '').replace(/\/+$/, '') || `/home/${user.hpc_username}`;

  let out;
  if (raw === '~') out = home;
  else if (raw.startsWith('~/')) out = `${home}/${raw.slice(2)}`;
  else if (raw.startsWith('/')) out = raw;
  else out = `${home}/${raw}`;

  const normalized = path.posix.normalize(out).replace(/\/+$/, '') || '/';
  const homeWithSlash = `${home}/`;
  if (normalized !== home && !normalized.startsWith(homeWithSlash)) {
    throw new Error('Path must stay inside your HPC home directory');
  }
  return normalized;
}

function mockOutput(command, username) {
  const result = mockExec(command, username);
  return [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? '\n' : '');
}

function execClient(client, command, opts = {}) {
  return new Promise((resolve, reject) => {
    client.exec(command, { pty: opts.pty || false }, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        stream.close();
        reject(new Error('Command timed out'));
      }, opts.timeoutMs || 30000);

      stream.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code });
      });
      stream.on('data', chunk => { stdout += chunk.toString('utf8'); });
      stream.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
      if (opts.input) {
        stream.end(opts.input);
      }
    });
  });
}

async function connect(req, { host, port, username, password, privateKey, passphrase }) {
  const cleanHost = String(host || process.env.HPC_DEFAULT_HOST || '').trim();
  const cleanUser = String(username || '').trim();
  const cleanPort = parseInt(port, 10) || 22;
  if (!cleanHost && !MOCK) throw new Error('HPC host is required');
  if (!cleanUser) throw new Error('HPC username is required');
  if (!password && !privateKey && !MOCK) throw new Error('Password or private key is required');

  const key = sessionKey(req);
  close(req);

  if (MOCK) {
    const home = `/home/${cleanUser}`;
    ensureMockHome(cleanUser);
    sessions.set(key, { mock: true, username: cleanUser, host: cleanHost || 'mock-hpc', port: cleanPort, homeDir: home });
    req.session.hpc = { host: cleanHost || 'mock-hpc', port: cleanPort, username: cleanUser, home_dir: home };
    return req.session.hpc;
  }

  const client = new Client();
  const config = {
    host: cleanHost,
    port: cleanPort,
    username: cleanUser,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
  };
  if (privateKey) {
    config.privateKey = privateKey;
    if (passphrase) config.passphrase = passphrase;
  } else {
    config.password = password;
  }

  await new Promise((resolve, reject) => {
    client.once('ready', resolve);
    client.once('error', (err) => {
      const msg = String(err?.message || err || '');
      if (/auth/i.test(msg) || /authentication/i.test(msg) || /configured authentication methods failed/i.test(msg)) {
        reject(new Error('SSH authentication failed. Check the HPC username, password, private key, and host.'));
      } else if (/timed out|timeout/i.test(msg)) {
        reject(new Error('SSH connection timed out. Check the HPC host, port, VPN, or college network.'));
      } else {
        reject(new Error(`SSH connection failed: ${msg || 'unknown error'}`));
      }
    });
    client.connect(config);
  });

  const verifyResult = await execClient(client, 'printf "%s\\n%s" "$(whoami 2>/dev/null || id -un)" "$HOME"');
  const verifyLines = verifyResult.stdout.split('\n');
  const remoteWhoami = (verifyLines[0] || '').trim();
  const homeFromShell = (verifyLines[1] || '').trim();
  if (!homeFromShell) {
    client.end();
    throw new Error('SSH connected, but could not read the remote HOME directory.');
  }
  if (remoteWhoami && remoteWhoami !== cleanUser) {
    client.end();
    throw new Error(`SSH connected as ${remoteWhoami}, not ${cleanUser}. Check the username.`);
  }
  const home = homeFromShell || `/home/${cleanUser}`;
  sessions.set(key, { client, username: cleanUser, host: cleanHost, port: cleanPort, homeDir: home });
  req.session.hpc = { host: cleanHost, port: cleanPort, username: cleanUser, home_dir: home };
  return req.session.hpc;
}

function get(req) {
  const meta = req.session?.hpc;
  if (!meta) return null;
  const entry = sessions.get(sessionKey(req));
  if (MOCK && !entry) {
    sessions.set(sessionKey(req), { mock: true, username: meta.username, host: meta.host, port: meta.port, homeDir: meta.home_dir });
    return sessions.get(sessionKey(req));
  }
  return entry || null;
}

function requireConnection(req) {
  const entry = get(req);
  if (!entry) throw new Error('Not connected to HPC. Please log in again.');
  return entry;
}

async function exec(req, command, opts = {}) {
  const entry = requireConnection(req);
  if (entry.mock) {
    return mockExec(command, entry.username);
  }
  return execClient(entry.client, command, opts);
}

function shell(req, opts = {}) {
  const entry = requireConnection(req);
  if (entry.mock) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    entry.client.shell({
      term: opts.term || 'xterm-256color',
      cols: opts.cols || 100,
      rows: opts.rows || 30,
    }, (err, stream) => err ? reject(err) : resolve(stream));
  });
}

function sftp(req) {
  const entry = requireConnection(req);
  if (entry.mock) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    entry.client.sftp((err, sftpClient) => err ? reject(err) : resolve(sftpClient));
  });
}

function forwardOut(req, dstHost, dstPort, srcHost = '127.0.0.1', srcPort = 0) {
  const entry = requireConnection(req);
  if (entry.mock) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    entry.client.forwardOut(srcHost, srcPort, dstHost, dstPort, (err, stream) => err ? reject(err) : resolve(stream));
  });
}

async function writeFile(req, remotePath, buffer, mode = 0o644) {
  const entry = requireConnection(req);
  if (entry.mock) {
    const local = path.join(mockRoot(entry.username), remotePath.replace(/^\/home\/[^/]+\/?/, ''));
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, buffer, { mode });
    return;
  }
  const sftpClient = await sftp(req);
  await new Promise((resolve, reject) => {
    const stream = sftpClient.createWriteStream(remotePath, { mode });
    stream.on('close', resolve);
    stream.on('error', reject);
    stream.end(buffer);
  });
  sftpClient.end();
}

function close(reqOrSocket) {
  const key = sessionKey(reqOrSocket);
  const entry = sessions.get(key);
  if (entry?.client) entry.client.end();
  sessions.delete(key);
}

module.exports = {
  MOCK,
  connect,
  get,
  close,
  exec,
  shell,
  sftp,
  forwardOut,
  writeFile,
  remoteHomePath,
  shellQuote,
  mockOutput,
};

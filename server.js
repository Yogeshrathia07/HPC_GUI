'use strict';

require('dotenv').config();

const express = require('express');
const session = require('express-session');
const http = require('http');
const path = require('path');
const { Server: IoServer } = require('socket.io');

const db = require('./src/db/init');
const { softAuth, requirePage, requireGuest, upsertSessionUser } = require('./src/middleware/auth');
const sshSession = require('./src/services/sshSession');

const authRouter = require('./src/routes/auth');
const clusterRouter = require('./src/routes/cluster');
const filesRouter = require('./src/routes/files');
const notificationsRouter = require('./src/routes/notifications');
const createJobsRouter = require('./src/routes/jobs');
const projectsRouter = require('./src/routes/projects');
const commandsRouter = require('./src/routes/commands');
const { createNotebooksRouter, createNotebookProxyRouter, handleProxyUpgrade } = require('./src/routes/notebooks');

const app = express();
const server = http.createServer(app);
const io = new IoServer(server, { cors: { origin: true, credentials: true } });

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'dev-only-change-this-session-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === '1',
  },
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use((req, res, next) => {
  res.locals.useMockPbs = sshSession.MOCK;
  const origRender = res.render.bind(res);
  res.render = (view, locals = {}, cb) => {
    const user = res.locals.user ?? null;
    const unread = res.locals.unread ?? 0;
    const useMockPbs = res.locals.useMockPbs;
    origRender(view, { ...locals, user, unread, useMockPbs }, (err, html) => {
      if (err) return cb ? cb(err) : next(err);
      origRender('layout', {
        ...locals,
        user,
        unread,
        useMockPbs,
        body: html,
      }, cb);
    });
  };
  next();
});

app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(sessionMiddleware);
app.use('/static', express.static(path.join(__dirname, 'public')));

app.use('/api/auth', authRouter);
app.use('/api/jobs', createJobsRouter());
app.use('/api/cluster', clusterRouter);
app.use('/api/files', filesRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/commands', commandsRouter);
app.use('/api/notebooks', createNotebooksRouter());
app.use('/notebook-proxy', createNotebookProxyRouter());

app.use(softAuth, (req, res, next) => {
  res.locals.user = req.user;
  if (req.user) {
    res.locals.unread = db.prepare(
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0'
    ).get(req.user.id).n;
  }
  next();
});

app.get('/login',       requireGuest, (req, res) => res.render('login',        { title: 'Connect to HPC', active: '' }));
app.get('/',            requirePage,  (req, res) => res.render('dashboard',    { title: 'Dashboard', active: 'dashboard' }));
app.get('/jobs',        requirePage,  (req, res) => res.render('jobs',         { title: 'Jobs',      active: 'jobs' }));
app.get('/submit',      requirePage,  (req, res) => res.render('submit',       { title: 'Submit',    active: 'submit' }));
app.get('/notebook',    requirePage,  (req, res) => res.render('notebook',     { title: 'Notebook',  active: 'notebook' }));
app.get('/notebook/session/:sessionKey', requirePage, (req, res) => res.render('notebook_session', { title: 'Notebook Session', active: 'notebook', sessionKey: req.params.sessionKey }));
app.get('/cluster',     requirePage,  (req, res) => res.render('cluster',      { title: 'Cluster',   active: 'cluster' }));
app.get('/history',     requirePage,  (req, res) => res.render('history',      { title: 'History',   active: 'history' }));
app.get('/files',       requirePage,  (req, res) => res.render('files',        { title: 'Files',     active: 'files' }));
app.get('/terminal',    requirePage,  (req, res) => res.render('terminal',     { title: 'Terminal',  active: 'terminal' }));
app.get('/notifications', requirePage, (req, res) => res.render('notifications', { title: 'Notifications', active: '' }));
app.get('/settings',    requirePage,  (req, res) => res.render('settings',     { title: 'Settings',  active: '' }));
app.get('/projects',    requirePage,  (req, res) => res.render('projects',     { title: 'Projects',  active: 'projects' }));

app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime(), mock: sshSession.MOCK }));

app.use((err, req, res, next) => {
  console.error('[error]', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ error: err.message || 'internal error' });
  }
  res.status(500).send(`<pre>${err.message}</pre>`);
});

io.engine.use(sessionMiddleware);

io.on('connection', (socket) => {
  const req = socket.request;
  const user = upsertSessionUser(req);
  if (!user) {
    socket.emit('terminal:error', 'Not connected to HPC. Please log in again.');
    socket.disconnect(true);
    return;
  }

  socket.join(`user:${user.id}`);
  let shellStream = null;
  let mockLine = '';

  function writeMockPrompt() {
    socket.emit('terminal:data', `\r\n${user.hpc_username}@mock-hpc:~$ `);
  }

  function handleMockInput(data) {
    for (const ch of String(data)) {
      if (ch === '\u0003') {
        mockLine = '';
        socket.emit('terminal:data', '^C');
        writeMockPrompt();
      } else if (ch === '\r' || ch === '\n') {
        const command = mockLine.trim();
        mockLine = '';
        socket.emit('terminal:data', '\r\n');
        if (command === 'exit' || command === 'logout') {
          socket.emit('terminal:data', '[mock shell closed]\r\n');
          socket.disconnect();
          return;
        }
        if (command) socket.emit('terminal:data', sshSession.mockOutput(command, user.hpc_username).replace(/\n/g, '\r\n'));
        socket.emit('terminal:ranCommand', { command });
        socket.emit('terminal:data', `${user.hpc_username}@mock-hpc:~$ `);
      } else if (ch === '\u007f' || ch === '\b') {
        if (mockLine.length > 0) {
          mockLine = mockLine.slice(0, -1);
          socket.emit('terminal:data', '\b \b');
        }
      } else {
        mockLine += ch;
        socket.emit('terminal:data', ch);
      }
    }
  }

  socket.on('terminal:start', async ({ cols, rows } = {}) => {
    try {
      if (sshSession.MOCK) {
        socket.emit('terminal:data', `Connected to mock HPC as ${user.hpc_username}\r\n`);
        socket.emit('terminal:data', `${user.hpc_username}@mock-hpc:~$ `);
        return;
      }
      shellStream = await sshSession.shell(req, { cols, rows });
      shellStream.on('data', data => socket.emit('terminal:data', data.toString('utf8')));
      shellStream.stderr?.on('data', data => socket.emit('terminal:data', data.toString('utf8')));
      shellStream.on('close', () => socket.emit('terminal:data', '\r\n[SSH shell closed]\r\n'));
    } catch (e) {
      socket.emit('terminal:error', e.message);
    }
  });

  socket.on('terminal:input', (data) => {
    if (sshSession.MOCK) {
      handleMockInput(data);
      return;
    }
    if (shellStream) shellStream.write(data);
    if (String(data).includes('\r') || String(data).includes('\n')) socket.emit('terminal:ranCommand', {});
  });

  socket.on('terminal:resize', ({ cols, rows } = {}) => {
    if (shellStream?.setWindow && cols && rows) shellStream.setWindow(rows, cols, 0, 0);
  });

  socket.on('disconnect', () => {
    if (shellStream) shellStream.end();
  });
});

server.on('upgrade', (req, socket, head) => {
  if (!String(req.url || '').startsWith('/notebook-proxy/')) return;
  const fakeRes = {
    getHeader() { return undefined; },
    setHeader() {},
    end() {},
  };
  sessionMiddleware(req, fakeRes, async (error) => {
    if (error) {
      socket.destroy();
      return;
    }
    const user = upsertSessionUser(req);
    if (!user) {
      socket.destroy();
      return;
    }
    req.user = user;
    try {
      await handleProxyUpgrade(req, socket, head);
    } catch {
      socket.destroy();
    }
  });
});

const PORT = parseInt(process.env.PORT, 10) || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nHPC Job Manager listening on http://0.0.0.0:${PORT}`);
  console.log(`DB:       ${process.env.DB_PATH || './db/database.sqlite'}`);
  console.log(`SSH mode: ${sshSession.MOCK ? 'mock' : 'real'}`);
});

function shutdown(sig) {
  console.log(`\n[${sig}] shutting down...`);
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server, io };

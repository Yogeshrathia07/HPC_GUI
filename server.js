'use strict';

require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server: IoServer } = require('socket.io');
const db = require('./src/db/init');
const { softAuth, requirePage, getLocalUser } = require('./src/middleware/auth');

const authRouter = require('./src/routes/auth');
const clusterRouter = require('./src/routes/cluster');
const filesRouter = require('./src/routes/files');
const notificationsRouter = require('./src/routes/notifications');
const createJobsRouter = require('./src/routes/jobs');
const projectsRouter = require('./src/routes/projects');
const commandsRouter = require('./src/routes/commands');

const LogWatcher = require('./src/services/logWatcher');
const JobPoller = require('./src/services/jobPoller');

const app = express();
const server = http.createServer(app);
const io = new IoServer(server, { cors: { origin: true, credentials: true } });

/* ---------------------------------------------------------------------------
 * View engine — EJS with a tiny custom layout wrapper.
 *
 * Rather than pull in express-ejs-layouts, we render the child template to
 * HTML first, then render layout.ejs with that HTML as `body`.
 * ------------------------------------------------------------------------- */
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use((req, res, next) => {
  const origRender = res.render.bind(res);
  res.render = (view, locals = {}, cb) => {
    const user = res.locals.user ?? null;
    const unread = res.locals.unread ?? 0;
    origRender(view, { ...locals, user, unread }, (err, html) => {
      if (err) return cb ? cb(err) : next(err);
      origRender('layout', {
        ...locals,
        user,
        unread,
        body: html,
      }, cb);
    });
  };
  next();
});

/* ---------------------------------------------------------------------------
 * Middleware
 * ------------------------------------------------------------------------- */
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use('/static', express.static(path.join(__dirname, 'public')));

/* ---------------------------------------------------------------------------
 * Services shared with routes
 * ------------------------------------------------------------------------- */
const logWatcher = new LogWatcher(io);

/* ---------------------------------------------------------------------------
 * API routes
 * ------------------------------------------------------------------------- */
app.use('/api/auth', authRouter);
app.use('/api/jobs', createJobsRouter({ logWatcher }));
app.use('/api/cluster', clusterRouter);
app.use('/api/files', filesRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/commands', commandsRouter);

/* ---------------------------------------------------------------------------
 * Page routes — local-only mode always attaches the local profile.
 * ------------------------------------------------------------------------- */
app.use(softAuth, (req, res, next) => {
  res.locals.user = req.user;
  if (req.user) {
    res.locals.unread = db.prepare(
      'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0'
    ).get(req.user.id).n;
  }
  next();
});

app.get('/',            requirePage, (req, res) => res.render('dashboard',     { title: 'Dashboard', active: 'dashboard' }));
app.get('/jobs',        requirePage, (req, res) => res.render('jobs',          { title: 'Jobs',      active: 'jobs' }));
app.get('/submit',      requirePage, (req, res) => res.render('submit',        { title: 'Submit',    active: 'submit' }));
app.get('/cluster',     requirePage, (req, res) => res.render('cluster',       { title: 'Cluster',   active: 'cluster' }));
app.get('/history',     requirePage, (req, res) => res.render('history',       { title: 'History',   active: 'history' }));
app.get('/files',       requirePage, (req, res) => res.render('files',         { title: 'Files',     active: 'files' }));
app.get('/notifications', requirePage, (req, res) => res.render('notifications', { title: 'Notifications', active: '' }));
app.get('/settings',    requirePage, (req, res) => res.render('settings',      { title: 'Settings',  active: '' }));
app.get('/projects',    requirePage, (req, res) => res.render('projects',      { title: 'Projects',  active: 'projects' }));

app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

/* ---------------------------------------------------------------------------
 * Error handler
 * ------------------------------------------------------------------------- */
app.use((err, req, res, next) => {
  console.error('[error]', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({ error: err.message || 'internal error' });
  }
  res.status(500).send(`<pre>${err.message}</pre>`);
});

/* ---------------------------------------------------------------------------
 * Socket.io — attach the same local profile used by HTTP requests.
 * ------------------------------------------------------------------------- */
io.use((socket, next) => {
  const user = getLocalUser();
  socket.data.user = { sub: user.id, username: user.username, hpc_username: user.hpc_username };
  next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  socket.join(`user:${user.sub}`);

  socket.on('job:watchLog', async ({ jobId, path: logPath }) => {
    // Verify ownership before streaming
    const row = db.prepare('SELECT user_id, output_path FROM jobs WHERE pbs_job_id = ? OR id = ?')
                  .get(jobId, jobId);
    if (!row || row.user_id !== user.sub) return;
    const p = logPath || row.output_path;
    if (!p) return;
    socket.join(`job:${jobId}`);
    logWatcher.watch(jobId, p);
    // Send initial tail
    const initial = await logWatcher.tail(p, 100 * 1024);
    socket.emit('job:logUpdate', {
      jobId, lines: initial.split('\n').filter(Boolean), initial: true,
    });
  });

  socket.on('job:unwatchLog', ({ jobId, path: logPath }) => {
    socket.leave(`job:${jobId}`);
    if (logPath) logWatcher.unwatch(jobId, logPath);
  });
});

/* ---------------------------------------------------------------------------
 * Background poller
 * ------------------------------------------------------------------------- */
const poller = new JobPoller({
  db, io,
  intervalMs: parseInt(process.env.POLL_INTERVAL_MS, 10) || 10000,
});
poller.start();

/* ---------------------------------------------------------------------------
 * Go
 * ------------------------------------------------------------------------- */
const PORT = parseInt(process.env.PORT, 10) || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n⚡  HPC Job Manager listening on http://0.0.0.0:${PORT}`);
  console.log(`   DB:        ${process.env.DB_PATH || './db/database.sqlite'}`);
  console.log(`   Poll:      every ${process.env.POLL_INTERVAL_MS || 10000}ms`);
  if (process.env.USE_MOCK_PBS === '1') {
    console.log(`   Mock PBS:  ENABLED (safe off-cluster dev)\n`);
  } else {
    console.log(`   PBS mode:  real (calls qsub/qstat/qdel/pbsnodes)\n`);
  }
});

function shutdown(sig) {
  console.log(`\n[${sig}] shutting down...`);
  poller.stop();
  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server, io };

# ⚡ HPC Job Manager

A full-stack web dashboard for managing PBS GPU jobs on the **UPES DDN HPC cluster**. Submit, monitor, and manage training jobs through your browser instead of wrestling with `qsub` and `qstat` in the terminal.

![Node](https://img.shields.io/badge/node-22.5%2B-green) ![License](https://img.shields.io/badge/license-MIT-blue)

## Features

- **Multi-user** auth with JWT — each user uses their own HPC identity, home dir, and venv
- **Dashboard** with stats cards, GPU heatmap for all nodes, and active-job feed
- **Job submission** with a visual PBS script generator, live preview, and drag-and-drop file upload
- **Live log streaming** over Socket.io — see your training output line-by-line as it runs
- **Cluster view** — every GPU across `gpu01`, `gpu02` plus the full cluster queue
- **Job history** in SQLite, with parsed metrics (best accuracy, val accuracy, final loss)
- **File browser** scoped to your home dir — download logs, preview PNG plots, upload notebooks
- **Notifications** (real-time + persisted) for `started`, `completed`, `failed` events
- **Safe by default** — every `qsub`, `qdel`, and file path is validated; no shell injection surface

## Tech stack

| Layer | Tool |
|---|---|
| Server | Express 4 + Socket.io 4 |
| Auth | JWT (jsonwebtoken) + bcryptjs |
| DB | node:sqlite (built-in, no native build) |
| Views | EJS + Tailwind (CDN) |
| File watch | chokidar (polling, for NFS/Lustre) |
| Uploads | multer (disk storage, 500 MB default) |
| Process hygiene | `execFile` (never `exec`) + path-traversal guards |

## Quick start (local / off-cluster)

```bash
git clone https://github.com/Yogeshrathia07/hpc-manager.git
cd hpc-manager
cp .env.example .env
# Edit .env — at minimum set a strong JWT_SECRET

npm install
USE_MOCK_PBS=1 npm start
```

Open [http://localhost:3000](http://localhost:3000). The first user you register becomes admin. `USE_MOCK_PBS=1` returns canned `qstat`/`pbsnodes` data so you can explore the UI without a real cluster.

## HPC deployment (UPES DDN)

### 1. One-time setup on the login node

```bash
ssh yogesh.rathia@10.16.1.50

# Node 22+ via nvm (skip if already installed)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
source ~/.bashrc
nvm install 22

# Clone and install
git clone https://github.com/Yogeshrathia07/hpc-manager.git ~/hpc-manager
cd ~/hpc-manager
cp .env.example .env
# Edit .env:
#   JWT_SECRET=<long random string>
#   PORT=3000
npm install
```

### 2. Start the server (pick one)

**a) Foreground (for testing):**
```bash
node server.js
```

**b) With `screen` (persists after you disconnect):**
```bash
screen -S hpc-manager
node server.js
# Ctrl+A, then D to detach
# Reattach later with: screen -r hpc-manager
```

**c) With pm2 (recommended for production):**
```bash
npm install -g pm2
pm2 start server.js --name hpc-manager
pm2 save
pm2 startup   # copy-paste the command it prints
pm2 logs hpc-manager
```

### 3. Access the dashboard

| Method | Notes |
|---|---|
| **VS Code port forwarding** | Simplest. Open Remote SSH to 10.16.1.50, start the server, then click the auto-forward notification or use the PORTS tab. |
| **SSH tunnel** | From your laptop: `ssh -L 3000:localhost:3000 yogesh.rathia@10.16.1.50`, then open [http://localhost:3000](http://localhost:3000). |
| **Direct (campus only)** | `http://10.16.1.50:3000` — only if port 3000 is open in the firewall. |
| **Cloudflare Tunnel** | Run `cloudflared tunnel --url http://localhost:3000` on the login node for a public HTTPS URL. |

### 4. First-run checklist

1. Go to `/register` and create your account. The first user becomes admin.
2. Fill in your HPC username (e.g. `yogesh.rathia`) and home dir (e.g. `/home/yogesh.rathia`).
3. Open **Settings** → set your default venv path (e.g. `/home/yogesh.rathia/envs/gnn-research`).
4. Open **Cluster** — you should see `gpu01` and `gpu02` with live GPU state.
5. Open **Submit** → fill in the form → click **Preview PBS script** → **Submit**.
6. Open **Jobs** → click **Log** on your new job → watch output stream in real time.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `JWT_SECRET` | — | **Required.** Long random string for signing tokens |
| `JWT_EXPIRES_IN` | `24h` | Token lifetime |
| `DB_PATH` | `./db/database.sqlite` | SQLite file |
| `POLL_INTERVAL_MS` | `10000` | How often the background poller runs `qstat` |
| `MAX_UPLOAD_BYTES` | `524288000` | Upload size limit (500 MB) |
| `USE_MOCK_PBS` | — | Set to `1` for off-cluster dev |

## Project structure

```
hpc-manager/
├── server.js                 # Express + Socket.io entry point
├── package.json
├── .env.example
├── src/
│   ├── db/init.js            # SQLite schema
│   ├── middleware/auth.js    # JWT middleware
│   ├── routes/
│   │   ├── auth.js           # login / register / me
│   │   ├── jobs.js           # submit / list / cancel / log / history
│   │   ├── cluster.js        # nodes / gpus / queue / summary
│   │   ├── files.js          # upload / list / view / download / delete
│   │   └── notifications.js
│   └── services/
│       ├── pbs.js            # qsub/qstat/qdel wrappers + PBS script builder
│       ├── parser.js         # qstat -a, pbsnodes, training-log parsing
│       ├── logWatcher.js     # chokidar + socket.io live streaming
│       └── jobPoller.js      # background state diff → events + DB
├── views/
│   ├── layout.ejs            # Tailwind + socket.io bootstrap
│   ├── partials/navbar.ejs
│   ├── login.ejs / register.ejs / settings.ejs
│   ├── dashboard.ejs         # Stats, GPU heatmap, active jobs
│   ├── jobs.ejs              # Job list + live log modal
│   ├── submit.ejs            # Form + PBS preview + drop-zone
│   ├── cluster.ejs           # Node cards + full queue
│   ├── history.ejs           # Historical jobs + metrics
│   ├── files.ejs             # File browser
│   └── notifications.ejs
└── db/database.sqlite        # auto-created
```

## API reference

All `/api/*` endpoints require a valid JWT (cookie `hpc_token` or `Authorization: Bearer`).

**Auth**
```
POST   /api/auth/register        { username, password, hpc_username, home_dir?, venv_path? }
POST   /api/auth/login           { username, password }
POST   /api/auth/logout
GET    /api/auth/me
PUT    /api/auth/me              Update display_name / venv / defaults
```

**Jobs**
```
GET    /api/jobs                 My running + queued jobs
POST   /api/jobs/submit          Build + qsub, persist to DB
POST   /api/jobs/preview         Just return the generated PBS script
DELETE /api/jobs/:pbsId          qdel
GET    /api/jobs/:pbsId/log      Tail of stdout log + parsed metrics
GET    /api/jobs/:pbsId/full     Parsed `qstat -f`
GET    /api/jobs/history         DB-backed history with metrics
```

**Cluster**
```
GET    /api/cluster/summary      Dashboard stats
GET    /api/cluster/nodes        pbsnodes -a, parsed
GET    /api/cluster/gpus         Flattened per-GPU list
GET    /api/cluster/queue        qstat -a (full cluster)
```

**Files** — all paths are relative to the user's `home_dir` and validated.
```
GET    /api/files/list?path=
GET    /api/files/view?path=     Text or image
GET    /api/files/download?path=
POST   /api/files/upload?path=   multipart "files"
POST   /api/files/mkdir          { path }
DELETE /api/files/delete?path=
```

**Notifications**
```
GET    /api/notifications?limit=&unread=1
PUT    /api/notifications/read
PUT    /api/notifications/:id/read
```

**Socket.io** (authenticated via cookie)
```
server → client:  job:statusChange   { pbs_job_id, oldStatus, newStatus }
                  job:logUpdate      { jobId, lines }
                  notification       { id, type, title, message }
client → server:  job:watchLog       { jobId, path }
                  job:unwatchLog     { jobId, path }
```

## Security notes

- Every PBS command uses `execFile(argv)` — **never** string-concatenation with a shell.
- PBS job IDs are validated against `/^\d+(\.[\w\-\.]+)?$/` before being passed to `qdel` / `qstat`.
- Every user-supplied file path goes through `assertInside(target, user.home_dir)`, which resolves and rejects any `..` escape.
- The generated PBS script interpolates only fields that passed regex validation (job name, queue, walltime, GPU count).
- JWTs are stored in an `httpOnly; SameSite=Lax` cookie, plus returned in the response body for API clients.
- `/api/auth/login` and `/api/auth/register` are rate-limited (30/15min).

## Updating a deployment

```bash
cd ~/hpc-manager
git pull
npm install           # only if dependencies changed
pm2 restart hpc-manager
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `qstat: command not found` | Login node's `$PATH` doesn't include PBS. `source /etc/profile.d/pbs.sh` or add the PBS bin dir to your shell rc. |
| Cluster page shows "No nodes" | PBS is installed but `pbsnodes` returned an error. Check the server logs (`pm2 logs`). |
| Live log never updates | Your log is on an NFS mount that doesn't fire inotify. Already handled — we use polling. If still silent, verify the path reported in the log modal actually exists. |
| Port 3000 already in use | `lsof -t -i:3000 \| xargs kill` or change `PORT` in `.env` |
| Login loop | `JWT_SECRET` changed between restarts. Keep it stable in `.env`. |

## Roadmap

- [ ] Telegram bot integration (notify on job completion)
- [ ] SMTP email alerts
- [ ] Saved PBS templates per user
- [ ] Team workspaces with shared result views
- [ ] `nvidia-smi` integration (per-GPU util% — requires SSH to compute nodes)
- [ ] GPU-hour accounting per user

## License

MIT © Yogesh Rathia

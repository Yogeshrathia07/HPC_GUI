# HPC Job Manager

A local-server web dashboard for managing PBS GPU jobs. The app is intended to be run by one user on their own machine or HPC login node, so there is no login, registration, JWT, or account setup flow.

## Features

- Local-only profile created automatically at startup
- Dashboard with job stats, project summaries, and active jobs
- PBS job submission with generated script preview
- Live log streaming over Socket.io
- Cluster view from `qstat` and `pbsnodes`
- Job history and notifications stored in SQLite
- File browser scoped to the configured home directory
- Project workspace under `HPC_WEB`
- Mock PBS mode for local development without a real cluster

## Tech Stack

| Layer | Tool |
|---|---|
| Server | Express 4 + Socket.io 4 |
| DB | Node `node:sqlite` |
| Views | EJS + Tailwind CDN |
| Uploads | multer |
| File watch | chokidar |
| PBS commands | `execFile` wrappers around `qsub`, `qstat`, `qdel`, `pbsnodes` |

## Quick Start

```bash
npm install
USE_MOCK_PBS=1 npm start
```

Open [http://localhost:3000](http://localhost:3000).

On Windows PowerShell:

```powershell
$env:USE_MOCK_PBS='1'
npm start
```

## Local Profile

The app automatically creates one local user record in SQLite. You can customize it with environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `HPC_MANAGER_USERNAME` | OS username | Local app username |
| `HPC_MANAGER_DISPLAY_NAME` | `Local User` | Display name in the UI |
| `HPC_USERNAME` / `HPC_USER` | local username | Username passed to `qstat -u` |
| `HPC_HOME_DIR` | OS home directory | Root directory for files and job work dirs |
| `HPC_VENV_PATH` | empty | Default virtualenv path |
| `HPC_DEFAULT_QUEUE` | `gpu` | Default PBS queue |
| `HPC_DEFAULT_WALLTIME` | `04:00:00` | Default walltime |
| `HPC_DEFAULT_GPUS` | `1` | Default GPU count |
| `HPC_WEB_DIR` | `<HPC_HOME_DIR>/HPC_WEB` | Project workspace root |
| `USE_MOCK_PBS` | empty | Set to `1` to use mock PBS data |

## Main Commands

```bash
npm start
npm run dev
node scripts/test-parser.js
node scripts/check-views.js
```

## API Shape

All APIs use the local profile automatically. No token or cookie is required.

```txt
GET    /api/auth/me
PUT    /api/auth/me

GET    /api/jobs
POST   /api/jobs/submit
POST   /api/jobs/preview
DELETE /api/jobs/:pbsId
GET    /api/jobs/:pbsId/log
GET    /api/jobs/:pbsId/full
GET    /api/jobs/history

GET    /api/cluster/summary
GET    /api/cluster/nodes
GET    /api/cluster/gpus
GET    /api/cluster/queue

GET    /api/files/list
GET    /api/files/view
GET    /api/files/download
POST   /api/files/upload
POST   /api/files/mkdir
DELETE /api/files/delete

GET    /api/projects
POST   /api/projects
POST   /api/projects/register
DELETE /api/projects/:id
POST   /api/projects/:id/upload
GET    /api/projects/:id/files

GET    /api/notifications
PUT    /api/notifications/read
PUT    /api/notifications/:id/read
```

## Notes

- Real PBS mode calls `qsub`, `qstat`, `qdel`, and `pbsnodes`, so run it on a machine where those commands are available.
- Mock mode is safe for UI development and does not submit cluster jobs.
- File operations are constrained to `HPC_HOME_DIR`.

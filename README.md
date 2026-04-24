# HPC Job Manager

A web dashboard that can run on your laptop or a separate server while connecting to an HPC login node over SSH. Users log in with their HPC credentials, then commands, terminal access, file browsing, project folders, and PBS job actions run on the HPC machine.

## Flow

```txt
Browser
  -> Express app
  -> SSH session
  -> HPC login node
  -> qstat / qsub / qdel / pbsnodes / shell / files
```

The app does not store HPC passwords in SQLite. The password/private key is used only to open the live SSH session.

## Features

- SSH login to a remote HPC host
- Browser terminal backed by the user's SSH shell
- PBS command buttons that execute on the HPC node
- PBS job preview and remote `qsub`
- Remote file browser and uploads through SSH/SFTP
- Project folders under `<remote_home>/HPC_WEB`
- Cluster summary from remote `qstat` and `pbsnodes`
- SQLite storage for local metadata: user profile, job history, notifications, project records
- Mock SSH/PBS mode for development without a real HPC connection

## Quick Start

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000), then connect from the login screen with:

```txt
username: yogesh.rathia@10.16.1.50
password: your HPC password
```

For real HPC use, keep this setting in `.env`:

```env
USE_MOCK_PBS=0
```

If the app accepts a wrong password, or jobs/cluster pages show sample `phase3_finetune` style data, mock mode is still enabled.

For offline UI testing without an HPC server:

```bash
USE_MOCK_PBS=1 npm start
```

PowerShell:

```powershell
$env:USE_MOCK_PBS='1'
npm start
```

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Web server port |
| `SESSION_SECRET` | development fallback | Express session signing secret |
| `COOKIE_SECURE` | empty | Set `1` when serving only over HTTPS |
| `HPC_DEFAULT_HOST` | empty | Pre-fill login host |
| `HPC_WEB_DIR` | `<remote_home>/HPC_WEB` | Remote project workspace root |
| `DB_PATH` | `./db/database.sqlite` | Local SQLite metadata database |
| `MAX_UPLOAD_BYTES` | `524288000` | Upload limit |
| `USE_MOCK_PBS` | empty | Set `1` to mock SSH/PBS behavior |

## Deployment Notes

- The machine running this app must be able to SSH to the HPC login node.
- If the HPC is only reachable on college Wi-Fi or VPN, the app must run on a machine inside that network.
- Use HTTPS before asking real users to enter HPC passwords.
- Prefer SSH keys or institutional auth where possible.
- Do not expose this publicly without a strong session secret and TLS.

## Checks

```bash
node scripts/test-parser.js
node scripts/check-views.js
node -c server.js
```

## Main APIs

```txt
POST   /api/auth/login
POST   /api/auth/logout
GET    /api/auth/me

POST   /api/commands/run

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
DELETE /api/projects/orphan/:slug
POST   /api/projects/:id/upload
GET    /api/projects/:id/files
```

'use strict';

/**
 * SQLite bootstrap.
 *
 * Uses Node's built-in `node:sqlite` module (available in Node 22.5+ as an
 * experimental API, stable in Node 24). This avoids the native compilation
 * pain of `better-sqlite3` on Windows — no Visual Studio required.
 *
 * We wrap node:sqlite in a thin shim so the rest of the codebase can keep
 * using the familiar better-sqlite3 API:
 *   db.prepare(sql).run(...params)
 *   db.prepare(sql).get(...params)
 *   db.prepare(sql).all(...params)
 *   db.exec(sql)
 *   db.pragma(sql)
 */

const path = require('path');
const fs = require('fs');

// node:sqlite is experimental in 22.x, stable in 24.x
// Silence the experimental warning for a cleaner startup log
const origEmit = process.emit;
process.emit = function (name, data, ...rest) {
  if (name === 'warning' && data?.name === 'ExperimentalWarning' &&
      /sqlite/i.test(data.message || '')) {
    return false;
  }
  return origEmit.call(process, name, data, ...rest);
};

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (err) {
  console.error(`
❌ Your Node.js version doesn't have node:sqlite built in.
   node:sqlite requires Node.js 22.5 or newer.
   You are running: ${process.version}

   Fix: install Node 20 LTS (has better-sqlite3 prebuilts for Windows) or
        upgrade to Node 22.5+ / 24.x.
`);
  process.exit(1);
}

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', '..', 'db', 'database.sqlite');
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const raw = new DatabaseSync(dbPath);

// ---------------------------------------------------------------------------
// Shim: present a better-sqlite3-compatible surface
// ---------------------------------------------------------------------------

/**
 * Normalize params so callers can pass either (a, b, c) or ({a, b, c}).
 * node:sqlite accepts both; we just forward.
 */
function normalizeParams(params) {
  if (params.length === 1 && params[0] && typeof params[0] === 'object' && !Array.isArray(params[0])) {
    return [params[0]];
  }
  return params;
}

class Statement {
  constructor(stmt) {
    this._stmt = stmt;
  }

  /** Run an INSERT/UPDATE/DELETE. Returns { changes, lastInsertRowid }. */
  run(...params) {
    const result = this._stmt.run(...normalizeParams(params));
    return {
      changes: Number(result.changes ?? 0),
      lastInsertRowid: Number(result.lastInsertRowid ?? 0),
    };
  }

  /** Run a SELECT, return the first row or undefined. */
  get(...params) {
    return this._stmt.get(...normalizeParams(params));
  }

  /** Run a SELECT, return all rows. */
  all(...params) {
    return this._stmt.all(...normalizeParams(params));
  }
}

const db = {
  prepare(sql) {
    // node:sqlite requires named params to use `:name` or `$name`. Our code uses
    // `@name` (better-sqlite3 style). Translate at prepare time.
    const translated = sql.replace(/@(\w+)/g, ':$1');
    const stmt = raw.prepare(translated);

    // node:sqlite defaults to throwing on unknown params; allow bare params to
    // pass through for named-object binds
    if (typeof stmt.setAllowBareNamedParameters === 'function') {
      stmt.setAllowBareNamedParameters(true);
    }
    if (typeof stmt.setAllowUnknownNamedParameters === 'function') {
      stmt.setAllowUnknownNamedParameters(true);
    }
    return new Statement(stmt);
  },

  exec(sql) {
    raw.exec(sql);
  },

  /**
   * better-sqlite3 exposes `db.pragma('journal_mode = WAL')`. node:sqlite
   * doesn't — we emulate it via exec.
   */
  pragma(stmt) {
    raw.exec(`PRAGMA ${stmt};`);
  },

  close() {
    raw.close();
  },
};

// ---------------------------------------------------------------------------
// Pragmas + schema
// ---------------------------------------------------------------------------

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    username        TEXT UNIQUE NOT NULL,
    password_hash   TEXT NOT NULL,
    display_name    TEXT,
    hpc_username    TEXT NOT NULL,
    home_dir        TEXT NOT NULL,
    venv_path       TEXT,
    default_queue   TEXT DEFAULT 'gpu',
    default_walltime TEXT DEFAULT '04:00:00',
    default_gpus    INTEGER DEFAULT 1,
    is_admin        INTEGER DEFAULT 0,
    created_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    pbs_job_id      TEXT UNIQUE NOT NULL,
    user_id         INTEGER NOT NULL,
    name            TEXT NOT NULL,
    script_path     TEXT,
    base_dir        TEXT,
    queue           TEXT,
    gpus            INTEGER,
    walltime        TEXT,
    node            TEXT,
    status          TEXT,
    submitted_at    TEXT DEFAULT (datetime('now')),
    started_at      TEXT,
    completed_at    TEXT,
    duration_sec    INTEGER,
    best_accuracy   REAL,
    best_val_acc    REAL,
    final_loss      REAL,
    output_path     TEXT,
    error_path      TEXT,
    pbs_script      TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id);
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
  CREATE INDEX IF NOT EXISTS idx_jobs_pbsid ON jobs(pbs_job_id);

  CREATE TABLE IF NOT EXISTS notifications (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL,
    type            TEXT NOT NULL,
    title           TEXT NOT NULL,
    message         TEXT,
    job_id          INTEGER,
    is_read         INTEGER DEFAULT 0,
    created_at      TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);

  CREATE TABLE IF NOT EXISTS pbs_templates (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    template        TEXT NOT NULL,
    created_at      TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS projects (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    name        TEXT NOT NULL,
    slug        TEXT NOT NULL,
    path        TEXT NOT NULL,
    description TEXT,
    created_at  TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);
`);

module.exports = db;

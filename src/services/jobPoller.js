'use strict';

const pbs = require('./pbs');
const parser = require('./parser');
const fs = require('fs');

/**
 * JobPoller — every N seconds, runs `qstat -a` and compares with the previous
 * snapshot. On state changes, it updates the DB and emits socket events.
 */
class JobPoller {
  constructor({ db, io, intervalMs = 10000, logger = console }) {
    this.db = db;
    this.io = io;
    this.intervalMs = intervalMs;
    this.log = logger;
    this.previous = new Map();  // pbs_job_id -> status
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.log.info ? this.log.info(`[poller] starting every ${this.intervalMs}ms`)
                  : console.log(`[poller] starting every ${this.intervalMs}ms`);
    this.tick().catch(e => console.error('[poller] first tick failed:', e.message));
    this.timer = setInterval(() => {
      this.tick().catch(e => console.error('[poller] tick failed:', e.message));
    }, this.intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    const { jobs, error } = await pbs.qstatAll();
    if (error) {
      // Non-fatal — just skip this tick
      return;
    }

    const seen = new Set();
    for (const j of jobs) {
      seen.add(j.pbs_job_id);
      const prev = this.previous.get(j.pbs_job_id);
      this.previous.set(j.pbs_job_id, j.status);

      // Always keep DB status in sync
      this._updateDbStatus(j);

      if (prev && prev !== j.status) {
        this._onStatusChange(j, prev, j.status);
      }
    }

    // Any job we saw last tick but not this tick likely finished/disappeared
    for (const [pbsId, prevStatus] of this.previous) {
      if (seen.has(pbsId)) continue;
      if (prevStatus === 'C') {
        this.previous.delete(pbsId);
        continue;
      }
      this._onStatusChange({ pbs_job_id: pbsId }, prevStatus, 'F');
      this.previous.delete(pbsId);
    }
  }

  _updateDbStatus(pbsJob) {
    const row = this.db
      .prepare('SELECT id, user_id, status, started_at, output_path FROM jobs WHERE pbs_job_id = ?')
      .get(pbsJob.pbs_job_id);
    if (!row) return;

    const updates = { status: pbsJob.status };
    if (pbsJob.status === 'R' && !row.started_at) {
      updates.started_at = new Date().toISOString();
    }

    this.db.prepare(`
      UPDATE jobs SET
        status = @status,
        started_at = COALESCE(@started_at, started_at)
      WHERE id = @id
    `).run({ id: row.id, status: updates.status, started_at: updates.started_at || null });
  }

  _onStatusChange(pbsJob, oldStatus, newStatus) {
    const row = this.db
      .prepare('SELECT * FROM jobs WHERE pbs_job_id = ?')
      .get(pbsJob.pbs_job_id);
    if (!row) return;

    const now = new Date().toISOString();
    const finished = ['C', 'F', 'E'].includes(newStatus) || newStatus === 'F';

    if (finished && !row.completed_at) {
      const started = row.started_at ? new Date(row.started_at).getTime() : Date.now();
      const durationSec = Math.max(0, Math.floor((Date.now() - started) / 1000));

      // Try to parse the output log for metrics
      let summary = {};
      if (row.output_path && fs.existsSync(row.output_path)) {
        try {
          const text = fs.readFileSync(row.output_path, 'utf8');
          summary = parser.summarizeLog(text);
        } catch {}
      }

      this.db.prepare(`
        UPDATE jobs SET
          status = ?,
          completed_at = ?,
          duration_sec = ?,
          best_accuracy = COALESCE(?, best_accuracy),
          best_val_acc = COALESCE(?, best_val_acc),
          final_loss = COALESCE(?, final_loss)
        WHERE id = ?
      `).run(
        newStatus,
        now,
        durationSec,
        summary.best_accuracy,
        summary.best_val_acc,
        summary.final_loss,
        row.id
      );

      this._notify(row.user_id, {
        type: newStatus === 'F' ? 'job_failed' : 'job_completed',
        title: newStatus === 'F' ? 'Job failed' : 'Job completed',
        message: `${row.name} (${pbsJob.pbs_job_id}) finished after ${formatDuration(durationSec)}`,
        job_id: row.id,
      });
    } else if (newStatus === 'R' && oldStatus !== 'R') {
      this._notify(row.user_id, {
        type: 'job_started',
        title: 'Job started',
        message: `${row.name} (${pbsJob.pbs_job_id}) is now running`,
        job_id: row.id,
      });
    }

    this.io.emit('job:statusChange', {
      pbs_job_id: pbsJob.pbs_job_id,
      oldStatus,
      newStatus,
      jobId: row.id,
    });
  }

  _notify(userId, { type, title, message, job_id }) {
    const info = this.db.prepare(`
      INSERT INTO notifications (user_id, type, title, message, job_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, type, title, message, job_id);

    this.io.to(`user:${userId}`).emit('notification', {
      id: info.lastInsertRowid, type, title, message, job_id,
      created_at: new Date().toISOString(), is_read: 0,
    });
  }
}

function formatDuration(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

module.exports = JobPoller;

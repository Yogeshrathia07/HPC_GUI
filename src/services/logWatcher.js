'use strict';

const chokidar = require('chokidar');
const fs = require('fs');

/**
 * LogWatcher — watches log files and streams appended bytes to socket.io rooms.
 *
 * For each job, clients join the room "job:<jobId>". When a new line is
 * appended to the log, we emit "job:logUpdate" to that room.
 *
 * Only ONE fs watcher exists per unique file path, shared across all viewers.
 */
class LogWatcher {
  constructor(io) {
    this.io = io;
    // path -> { watcher, position, jobIds: Set<string> }
    this.watchers = new Map();
  }

  /**
   * Start watching a log file for a given job. Safe to call multiple times.
   */
  watch(jobId, filePath) {
    if (!filePath) return;

    let entry = this.watchers.get(filePath);
    if (!entry) {
      // Seed with current file size so we only stream appended bytes
      let position = 0;
      try {
        if (fs.existsSync(filePath)) position = fs.statSync(filePath).size;
      } catch (_) {}

      const watcher = chokidar.watch(filePath, {
        persistent: true,
        awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
        usePolling: true,      // HPC shared filesystems (NFS/Lustre) need polling
        interval: 1000,
      });

      entry = { watcher, position, jobIds: new Set() };
      this.watchers.set(filePath, entry);

      watcher.on('add', () => this._readNew(filePath));
      watcher.on('change', () => this._readNew(filePath));
    }

    entry.jobIds.add(String(jobId));
  }

  /**
   * Read whatever bytes have been appended since the last read and emit
   * them to every subscribed job room.
   */
  _readNew(filePath) {
    const entry = this.watchers.get(filePath);
    if (!entry) return;

    let stats;
    try { stats = fs.statSync(filePath); } catch { return; }

    // File was truncated or rotated
    if (stats.size < entry.position) entry.position = 0;
    if (stats.size === entry.position) return;

    const stream = fs.createReadStream(filePath, {
      start: entry.position,
      end: stats.size - 1,
      encoding: 'utf8',
    });

    let buffer = '';
    stream.on('data', chunk => { buffer += chunk; });
    stream.on('end', () => {
      entry.position = stats.size;
      if (!buffer) return;
      const lines = buffer.split('\n');
      // Keep last partial line for the next read
      if (!buffer.endsWith('\n')) {
        entry.position -= Buffer.byteLength(lines.pop(), 'utf8');
      }
      const payload = lines.filter(Boolean);
      if (payload.length === 0) return;

      for (const jobId of entry.jobIds) {
        this.io.to(`job:${jobId}`).emit('job:logUpdate', { jobId, lines: payload });
      }
    });
    stream.on('error', () => {});
  }

  /**
   * Stop watching a log for a specific job. The underlying fs watcher is
   * closed only when the last subscriber leaves.
   */
  unwatch(jobId, filePath) {
    const entry = this.watchers.get(filePath);
    if (!entry) return;
    entry.jobIds.delete(String(jobId));
    if (entry.jobIds.size === 0) {
      entry.watcher.close();
      this.watchers.delete(filePath);
    }
  }

  /**
   * Read the last N lines of a log file. Used for the initial render before
   * live streaming takes over.
   */
  async tail(filePath, maxBytes = 200 * 1024) {
    return new Promise((resolve) => {
      fs.stat(filePath, (err, stats) => {
        if (err) return resolve('');
        const start = Math.max(0, stats.size - maxBytes);
        const stream = fs.createReadStream(filePath, { start, encoding: 'utf8' });
        let buf = '';
        stream.on('data', c => { buf += c; });
        stream.on('end', () => resolve(buf));
        stream.on('error', () => resolve(''));
      });
    });
  }
}

module.exports = LogWatcher;

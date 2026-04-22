'use strict';

/**
 * Parsers for PBS Professional command output.
 *
 * These are defensive — PBS output format varies slightly between versions.
 * We parse line-by-line and skip anything that doesn't match.
 */

/**
 * Parse `qstat -a` output.
 * Typical header:
 *   Job ID   Username  Queue  Jobname  SessID  NDS  TSK  Memory  Time  S  Elapsed
 * We detect the separator line (dashes) and parse every subsequent non-empty line.
 */
function parseQstatA(stdout) {
  const lines = stdout.split('\n');
  const jobs = [];
  let dataStarted = false;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    // The separator line is made of dashes and spaces
    if (/^[-\s]+$/.test(line) && line.includes('---')) {
      dataStarted = true;
      continue;
    }
    if (!dataStarted) continue;

    // Columns are whitespace-separated
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;

    // qstat -a format: JobID User Queue Jobname SessID NDS TSK Memory Time S Elapsed
    const [jobId, user, queue, jobname, sessId, nds, tsk, memory, reqTime, status, elapsed] = cols;
    if (!jobId || !/^\d+/.test(jobId)) continue;

    jobs.push({
      pbs_job_id: jobId,
      user,
      queue,
      name: jobname,
      session_id: sessId,
      nodes: nds,
      tasks: tsk,
      memory,
      req_time: reqTime,
      status,              // Q=queued, R=running, E=exiting, H=held, C=completed
      elapsed: elapsed || '--',
    });
  }
  return jobs;
}

/**
 * Parse `qstat -f <jobId>` (full job info) into a flat object.
 *
 * Real qstat -f output indents top-level keys with ~4 spaces (or a tab) and
 * continuation lines with MORE whitespace (typically 8 spaces or 2 tabs).
 * We use the first key's indentation as the reference width and treat any
 * line indented further as a continuation.
 */
function parseQstatF(stdout) {
  const result = {};
  const lines = stdout.split('\n');
  let currentKey = null;
  let currentValue = '';
  let keyIndent = null;

  const flush = () => {
    if (currentKey) result[currentKey] = currentValue.trim();
    currentKey = null;
    currentValue = '';
  };

  const indentWidth = (line) => {
    let n = 0;
    for (const ch of line) {
      if (ch === ' ') n++;
      else if (ch === '\t') n += 8;
      else break;
    }
    return n;
  };

  for (const line of lines) {
    if (!line.trim()) continue;

    const indent = indentWidth(line);
    const kvMatch = line.match(/^\s*([A-Za-z][\w\.]*)\s*=\s*(.*)$/);

    // Pin the key indent from the first key we see
    if (kvMatch && keyIndent === null) keyIndent = indent;

    // It's a continuation if we're currently accumulating a value AND this
    // line is indented more than the key indent (or more than 4 spaces if
    // we haven't seen a key yet, which shouldn't happen in practice).
    const isContinuation = currentKey !== null &&
      keyIndent !== null && indent > keyIndent;

    if (!isContinuation && kvMatch) {
      flush();
      currentKey = kvMatch[1];
      currentValue = kvMatch[2];
    } else if (currentKey) {
      currentValue += line.trim();
    }
  }
  flush();
  return result;
}

/**
 * Parse `pbsnodes -a` output into an array of node objects.
 * Each node is a block of "key = value" lines, separated by blank lines.
 */
function parsePbsnodes(stdout) {
  const blocks = stdout.split(/\n\s*\n/);
  const nodes = [];

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd()).filter(Boolean);
    if (lines.length === 0) continue;

    // First non-indented line is the node name
    const nameLine = lines[0].trim();
    if (!nameLine || nameLine.startsWith('#')) continue;

    const node = { name: nameLine, raw: {} };
    for (let i = 1; i < lines.length; i++) {
      const m = lines[i].match(/^\s*([\w\.]+)\s*=\s*(.*)$/);
      if (m) node.raw[m[1]] = m[2].trim();
    }

    // Extract common fields
    node.state = node.raw.state || 'unknown';
    node.ncpus_avail = parseInt(node.raw['resources_available.ncpus'] || '0', 10);
    node.ncpus_assigned = parseInt(node.raw['resources_assigned.ncpus'] || '0', 10);
    node.ngpus_avail = parseInt(node.raw['resources_available.ngpus'] || '0', 10);
    node.ngpus_assigned = parseInt(node.raw['resources_assigned.ngpus'] || '0', 10);
    node.mem_avail = node.raw['resources_available.mem'] || '';
    node.mem_assigned = node.raw['resources_assigned.mem'] || '';
    node.jobs = node.raw.jobs ? node.raw.jobs.split(/,\s*/) : [];

    // Only include nodes that look real
    if (node.ncpus_avail > 0 || node.ngpus_avail > 0 || node.state !== 'unknown') {
      nodes.push(node);
    }
  }
  return nodes;
}

/**
 * Parse typical training log lines.
 * Handles Keras/PyTorch/transformers-style outputs.
 */
function parseTrainingLine(line) {
  const result = {};

  // "Epoch 3/30" or "Epoch: 3/30"
  const epochMatch = line.match(/epoch[:\s]+(\d+)\s*\/\s*(\d+)/i);
  if (epochMatch) {
    result.epoch = parseInt(epochMatch[1], 10);
    result.total_epochs = parseInt(epochMatch[2], 10);
    result.progress = result.epoch / result.total_epochs;
  }

  // A single training log line often has BOTH `accuracy: X` and `val_accuracy: Y`
  // (and same for loss). Use matchAll so we capture every "<key>: <num>" pair,
  // then bucket them by whether the key starts with val_.
  const metricRe = /\b(val_accuracy|val_acc|val_loss|accuracy|acc|loss)\s*[:=]\s*([0-9]*\.?[0-9]+)/gi;
  for (const m of line.matchAll(metricRe)) {
    const rawKey = m[1].toLowerCase();
    const val = parseFloat(m[2]);
    if (rawKey === 'val_loss')                    result.val_loss = val;
    else if (rawKey.startsWith('val'))            result.val_accuracy = val;
    else if (rawKey === 'loss')                   result.loss = val;
    else                                          result.accuracy = val;
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Scan an entire log buffer for best accuracy / val_accuracy / final loss.
 */
function summarizeLog(text) {
  const summary = { best_accuracy: null, best_val_acc: null, final_loss: null, epochs_seen: 0 };
  const lines = text.split('\n');
  let lastEpoch = 0;

  for (const line of lines) {
    const m = parseTrainingLine(line);
    if (!m) continue;
    if (m.epoch) {
      lastEpoch = Math.max(lastEpoch, m.epoch);
    }
    if (m.accuracy != null) {
      summary.best_accuracy = Math.max(summary.best_accuracy ?? 0, m.accuracy);
    }
    if (m.val_accuracy != null) {
      summary.best_val_acc = Math.max(summary.best_val_acc ?? 0, m.val_accuracy);
    }
    if (m.loss != null) {
      summary.final_loss = m.loss;
    }
  }
  summary.epochs_seen = lastEpoch;
  return summary;
}

/**
 * Extract the numeric prefix of a PBS job ID ("12345.pbsserver" -> "12345").
 */
function shortJobId(pbsId) {
  if (!pbsId) return '';
  const m = String(pbsId).match(/^(\d+)/);
  return m ? m[1] : String(pbsId);
}

module.exports = {
  parseQstatA,
  parseQstatF,
  parsePbsnodes,
  parseTrainingLine,
  summarizeLog,
  shortJobId,
};

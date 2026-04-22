'use strict';

const assert = require('assert');
const p = require('../src/services/parser');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log(`OK    ${name}`); pass++; }
  catch (e) { console.log(`FAIL  ${name}: ${e.message}`); fail++; }
}

// -- qstat -a -------------------------------------------------------------
test('parseQstatA - empty input', () => {
  assert.deepStrictEqual(p.parseQstatA(''), []);
});

test('parseQstatA - real output', () => {
  const sample = `
pbsserver:
                                                            Req'd  Req'd   Elap
Job ID          Username Queue    Jobname    SessID NDS TSK Memory Time  S Time
--------------- -------- -------- ---------- ------ --- --- ------ ----- - -----
100234.pbsserv  yogesh   gpu      tumor_effn 12345    1   8  32gb  04:00 R 01:23
100235.pbsserv  yogesh   gpu      tumor_conv    --    1   8  32gb  04:00 Q   --
100240.pbsserv  alice    workq    inference  67890    1   4  16gb  02:00 R 00:45
`;
  const jobs = p.parseQstatA(sample);
  assert.strictEqual(jobs.length, 3);
  assert.strictEqual(jobs[0].pbs_job_id, '100234.pbsserv');
  assert.strictEqual(jobs[0].user, 'yogesh');
  assert.strictEqual(jobs[0].status, 'R');
  assert.strictEqual(jobs[1].status, 'Q');
  assert.strictEqual(jobs[2].queue, 'workq');
});

// -- pbsnodes -------------------------------------------------------------
test('parsePbsnodes - real output', () => {
  const sample = `gpu01
     Mom = gpu01.cluster
     ntype = PBS
     state = free
     pcpus = 64
     resources_available.ncpus = 64
     resources_available.ngpus = 8
     resources_available.mem = 512gb
     resources_assigned.ncpus = 8
     resources_assigned.ngpus = 1
     resources_assigned.mem = 32gb
     jobs = 100234.pbsserver

gpu02
     Mom = gpu02.cluster
     state = job-busy
     resources_available.ncpus = 64
     resources_available.ngpus = 8
     resources_available.mem = 512gb
     resources_assigned.ncpus = 64
     resources_assigned.ngpus = 8
     resources_assigned.mem = 480gb
     jobs = 100220.pbsserver, 100221.pbsserver
`;
  const nodes = p.parsePbsnodes(sample);
  assert.strictEqual(nodes.length, 2);
  assert.strictEqual(nodes[0].name, 'gpu01');
  assert.strictEqual(nodes[0].state, 'free');
  assert.strictEqual(nodes[0].ngpus_avail, 8);
  assert.strictEqual(nodes[0].ngpus_assigned, 1);
  assert.strictEqual(nodes[1].ngpus_assigned, 8);
  assert.strictEqual(nodes[1].jobs.length, 2);
});

// -- qstat -f -------------------------------------------------------------
test('parseQstatF - multi-line values', () => {
  const sample = `Job Id: 100234.pbsserver
    Job_Name = tumor_effnet
    Job_Owner = yogesh@login01
    resources_used.cput = 00:15:30
    resources_used.mem = 8456kb
    job_state = R
    queue = gpu
    exec_host = gpu01/0*8
    Variable_List = PBS_O_HOME=/home/yogesh,
        PBS_O_LANG=en_US.UTF-8,PBS_O_LOGNAME=yogesh
`;
  const info = p.parseQstatF(sample);
  assert.strictEqual(info['Job_Name'], 'tumor_effnet');
  assert.strictEqual(info['job_state'], 'R');
  assert.strictEqual(info['queue'], 'gpu');
  assert.ok(info['Variable_List'].includes('PBS_O_LOGNAME=yogesh'));
});

// -- training log parsing -------------------------------------------------
test('parseTrainingLine - Keras style', () => {
  const r = p.parseTrainingLine('Epoch 5/30 - loss: 0.2134 - accuracy: 0.8756 - val_accuracy: 0.8234');
  assert.strictEqual(r.epoch, 5);
  assert.strictEqual(r.total_epochs, 30);
  assert.ok(Math.abs(r.accuracy - 0.8756) < 1e-6);
  assert.ok(Math.abs(r.val_accuracy - 0.8234) < 1e-6);
});

test('parseTrainingLine - no match', () => {
  const r = p.parseTrainingLine('Loading dataset...');
  assert.strictEqual(r, null);
});

test('summarizeLog - tracks best metrics', () => {
  const log = `
Epoch 1/10 accuracy: 0.42 loss: 1.8 val_accuracy: 0.38
Epoch 2/10 accuracy: 0.61 loss: 1.2 val_accuracy: 0.55
Epoch 3/10 accuracy: 0.78 loss: 0.6 val_accuracy: 0.72
Epoch 4/10 accuracy: 0.85 loss: 0.3 val_accuracy: 0.81
`;
  const s = p.summarizeLog(log);
  assert.strictEqual(s.epochs_seen, 4);
  assert.ok(Math.abs(s.best_accuracy - 0.85) < 1e-6);
  assert.ok(Math.abs(s.best_val_acc - 0.81) < 1e-6);
  assert.ok(Math.abs(s.final_loss - 0.3) < 1e-6);
});

// -- shortJobId -----------------------------------------------------------
test('shortJobId - strips server suffix', () => {
  assert.strictEqual(p.shortJobId('12345.pbsserver'), '12345');
  assert.strictEqual(p.shortJobId('999'), '999');
  assert.strictEqual(p.shortJobId(''), '');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

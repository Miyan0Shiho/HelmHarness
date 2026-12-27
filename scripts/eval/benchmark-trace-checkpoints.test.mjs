import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkpointComparison } from './benchmark-trace-checkpoints.mjs';

function row(mode,ms,base) {
  const span = {total:ms/2, p99:ms/10, high:base};
  return {mode, ms, workload:{calls:624,shape:'traffic',reports:'inventory',rows:14985},
    commits:span, returns:span, workers:mode === 'baseline' ? [] : [{errors:0}]};
}

test('compare within inventory pairs and sum long transaction counts without pooling latencies', () => {
  const samples = [[100,110],[120,60],[80,80],[200,220]].map(([a,b])=>({
    baseline:row('baseline',a,4),returned:row('returned',b,1),
  }));
  const v = checkpointComparison(samples,'returned');
  assert.equal(v.submitMs.baseline,110);
  assert.equal(v.submitMs.assisted,95);
  assert.ok(Math.abs(v.submitMs.pairedPct-5) < 1e-10);
  assert.equal(v.submitMs.faster,1);
  assert.equal(v.commitMs.baseline,55);
  assert.deepEqual(v.commitsOver30Ms,[16,4]);
  assert.deepEqual(v.returnsOver30Ms,[16,4]);
});

test('do not accept unequal stimuli, failed probes or the wrong treatment as a speedup', () => {
  const example = [{baseline:row('baseline',100,2),paced:row('paced',80,1)}];
  for (const field of ['calls','shape','reports','rows']) {
    const samples = structuredClone(example);
    samples[0].paced.workload[field] = 'changed';
    assert.throws(()=>checkpointComparison(samples,'paced'), /Different workload/);
  }
  const failed = structuredClone(example);
  failed[0].paced.workers[0].errors++;
  assert.throws(()=>checkpointComparison(failed,'paced'), /observer failed/);
  const wrong = structuredClone(example);
  wrong[0].paced.mode = 'returned';
  assert.throws(()=>checkpointComparison(wrong,'paced'));
  assert.throws(()=>checkpointComparison([], 'paced'));
  assert.throws(()=>checkpointComparison(example,'baseline'));
});

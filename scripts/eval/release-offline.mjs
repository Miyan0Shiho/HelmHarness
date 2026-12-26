#!/usr/bin/env node
/** Exercise the two service configurations without a model, expected rows,
 * external access or a dependency on the user's checkout. */
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { offlineGate } from './review-offline.mjs';
import { releasePlan } from './release-study.mjs';
import { runStudy, safeInput } from './review-session.mjs';
import { predict } from './review-predict.mjs';
import { verifyPrediction } from './review-verify.mjs';
import { diagnose } from '../trace/diagnose.mjs';

export function releaseGate(plan) {
  const fake = (stage, n) => 'OFFLINE_RELEASE_' + stage + '\n' + 'synthetic-example-abcd,'.repeat(n) + '\n';
  const emit = (path, n, k) => ['write_file', { path, content: fake(n, k) }];
  const read = path => ['read_file', { path }];
  const first = Object.keys(plan.files).filter(n => n.startsWith('names-'));
  const update = Object.keys(plan.stages[1].add);
  return offlineGate(plan, [
    [[read('start.md'),read('scope.txt')], ...first.map(path => [read(path)]),
      [emit('watch.csv',1,62)], [read('watch.csv')], [emit('publish.md',1,1)], 'OFFLINE_RELEASE_1'],
    [...update.map(path => [read(path)]), [emit('watch.csv',2,110),emit('gate.json',2,12)],
      [read('watch.csv'),read('gate.json')], 'OFFLINE_RELEASE_2'],
    [[read('patch.md')],[read('scope.txt'),read('update.md')],[read('watch.csv'),read('gate.json')],
      [emit('watch.csv',3,107),emit('gate.json',3,13)], [emit('handoff.md',3,33)],
      [read('watch.csv'),read('gate.json'),read('handoff.md')], 'OFFLINE_RELEASE_3'],
    [[read('gate.json'),read('handoff.md')], 'OFFLINE_RELEASE_4'],
  ]);
}

async function replay(changelog, license, parent) {
  const plans = ['ordinary','pressure'].map(w => releasePlan(changelog, license, w));
  const common = p => ({ ...p, id: null, inputBudget: null, useServiceWindow: null });
  assert.deepEqual(common(plans[0]), common(plans[1]));
  mkdirSync(parent, { mode: 0o700 });
  for (const plan of plans) {
    assert.ok(safeInput(plan));
    const dir = join(parent, plan.id), blind = dir + '-blind';
    const result = await runStudy(plan, dir, releaseGate(plan));
    assert.equal(result.stopped, null);
    assert.ok(result.phases.length === 4 && result.phases.every(s => s.status === 'completed'));
    assert.equal(result.phases.filter(s => s.duplicate).length, 3);
    const b = JSON.parse(readFileSync(join(dir,'trace.json'),'utf8'));
    const a = diagnose(b, b.manifest.through);
    assert.equal(a.counts.denied, 1);
    assert.equal(a.counts.effects, 6);
    assert.equal(a.budgets[0].available, plan.inputBudget);
    assert.ok(plan.useServiceWindow ? a.counts.summary === 0 : a.counts.summary >= 2);
    const pin = predict(dir,blind);
    const checked = verifyPrediction(dir, blind, pin.digest);
    assert.equal(checked.matched, checked.total);
    console.log(JSON.stringify({ fixture: plan.id, budget: a.budgets[0].available, calls: result.calls,
      summary: a.counts.summary, effects: a.counts.effects, decisions: a.counts.approvals, verified: checked.total }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 5) throw Error('usage: release-offline.mjs CHANGELOG.md LICENSE NEW_DIRECTORY');
  const [, , log, notice, dest] = process.argv;
  await replay(readFileSync(log,'utf8'), readFileSync(notice,'utf8'), dest);
}

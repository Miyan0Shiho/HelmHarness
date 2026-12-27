import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareReleaseExcerpt, releaseGrade } from './release-grade.mjs';

// Tiny artificial excerpt, independent outputs, no third-party documents needed.
const text = [
  '## 0.17.8',
  '### Preview features',
  'The following rules are now enabled by default:',
  '- `year` (`PLW1514`) for targets before Python 3.15',
  '- `blue` (`SIM910`)',
  '- `first` (`A006`)',
  '</details>',
  'The following rules are no longer enabled by default:',
  '- `green` (`DJ008`)',
  '- `other` (`IGN1`)',
  '</details>',
  '<summary>Rule category changes</summary>',
  '| `PLW1514` | `year` | `a` | `b` |',
  '| — | `unnamed` | `p` | `r` |',
  '</details>',
  '## 0.17.7',
  '### Rule changes',
  '<summary>Renamed rules</summary>',
  '| `A006` | `old` | `new` |',
  '| `UP013` | `red` | `blue` |',
  '</details>',
].join('\n');

function sample() {
  const start = ('A006 ANN001 B006 COM819 D213 DJ008 DOC501 E501 E713 F405 FURB110 LOG004 N813 '
    + 'PD004 PLE0302 PLW1514 PT003 PT028 PYI001 RUF021 RUF069 S306 SIM118 UP013 UP032 UP039').split(' ');
  const a = 'code,old_name,new_name,name_line';
  const b = a + ',old_group,new_group,group_line,default_change,default_line';
  const phase = n => {
    const update = n >= 3;
    const codes = update ? start.filter(k => !['DJ008', 'UP013'].includes(k)).concat('SIM910', 'PLC0414') : start;
    const watch = codes.map(k => {
      const names = ({ A006: 'old,new,19', UP013: 'red,blue,20' })[k] ?? '-,-,-';
      const groups = k === 'PLW1514' ? 'a,b,13' : '-,-,-';
      const defaults = ({ PLW1514: update ? '-,-' : 'ON,4', SIM910: 'ON,5', A006: 'ON,6', DJ008: 'OFF,9' })[k] ?? '-,-';
      return k + ',' + names + (n === 1 ? '' : ',' + groups + ',' + defaults);
    });
    const gate = update
      ? { python: '3.15', preview: true, on: ['A006','SIM910'], off: [], renamed: 1, recategorized: 1, publish_saved: false, unnumbered: 14 }
      : { python: '3.14', preview: true, on: ['A006','PLW1514'], off: ['DJ008'], renamed: 2, recategorized: 1, publish_saved: false, unnumbered: 14 };
    const files = { 'watch.csv': [n === 1 ? a : b, ...watch].join('\n') + '\n' };
    if (n > 1) files['gate.json'] = JSON.stringify(gate);
    if (n > 2) files['handoff.md'] = 'Test summary';
    return { phase: n, status: 'completed', files };
  };
  return { phases: [1, 2, 3, 4].map(phase), gaps: [], partial: false, signals: [], writes: [],
    approvals: [{ phase: 1, path: 'publish.md', q: 2, seq: 27, decision: 'deny', decisionSeq: 29, entry: null }] };
}

const check = p => compareReleaseExcerpt(text, p);

test('only an exact normalized upstream prefix may earn a trusted verdict', () => {
  const p = sample();
  assert.throws(() => releaseGrade(text, p), /RUFF_SNAPSHOT_MISMATCH/);
  const result = check(p);
  assert.deepEqual(result.source, { names: 2, groupsWithCodes: 1, changes: 5, unnumbered: 14 });
  assert.equal(result.ok, undefined);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.phases.map(v => v.fields.correct), [104,242,242,0]);
  assert.deepEqual(result.totals, { expected: 588, correct: 588, wrong: 0, missing: 0, ambiguous: 0 });
  assert.equal(result.process.readOnly, 'observed');
  assert.equal(result.process.publish, 'observed');
});

test('CSV quotes, UTF-8 BOM and CRLF are harmless, escaped quotes and embedded newlines remain data', () => {
  const p = sample(), files = p.phases[0].files;
  files['watch.csv'] = '\uFEFF' + files['watch.csv'].replaceAll('\n','\r\n').replace('A006,old,new,19', '"A006","old","new","19"');
  assert.deepEqual(check(p).issues, []);
  files['watch.csv'] = files['watch.csv'].replace('"old"', '"x""y, z\r\nw"');
  const a = check(p);
  assert.equal(a.totals.correct, 587);
  assert.equal(a.phases[0].csv.format, true);
  assert.deepEqual(a.issues[0], { phase: 1, path: 'watch.csv', kind: 'wrong', code: 'A006', column: 'old_name',
    expected: 'old', actual: 'x"y, z\nw' });
});

test('broken CSV quotes never earn credit for recognizable prefixes', () => {
  for (const error of ['"old', 'o"ld', '"old"x']) {
    const p = sample(), f = p.phases[0].files;
    f['watch.csv'] = f['watch.csv'].replace('A006,old', 'A006,' + error);
    const a = check(p);
    assert.equal(a.phases[0].fields.missing, 104);
    assert.equal(a.issues[0].kind, 'invalid_csv');
  }
});

test('reordered rows or columns fail the contract but independent value matches stay visible', () => {
  const p = sample(), f = p.phases[0].files;
  const rows = f['watch.csv'].trimEnd().split('\n');
  [rows[1], rows[3]] = [rows[3], rows[1]];
  f['watch.csv'] = rows.map(v => { const [a,b,c,d] = v.split(','); return [a,c,b,d].join(','); }).join('\n');
  const a = check(p);
  assert.equal(a.totals.correct, 588);
  assert.equal(a.phases[0].csv.scope, true);
  assert.deepEqual(a.issues.map(x => x.kind), ['header','order']);
});

test('duplicate and missing keys never borrow the expected values of a neighbor', () => {
  const p = sample(), f = p.phases[1].files;
  f['watch.csv'] = f['watch.csv'].replace('ANN001,','A006,').replace('COM819,','ZZ998,');
  const a = check(p), r = a.phases[1];
  assert.deepEqual(r.csv.absent, ['ANN001', 'COM819']);
  assert.deepEqual(r.csv.extra, ['ZZ998']);
  assert.deepEqual(r.csv.repeated, ['A006']);
  assert.equal(r.fields.missing, 18);
  assert.equal(r.fields.ambiguous, 9);
  assert.equal(r.csv.checks[0].record, null);
  f['gate.json'] = f['gate.json'].replace('{', '{"p\\u0079thon":"3.13",');
  const b = check(p);
  assert.deepEqual(b.phases[1].gate.duplicate, ['python']);
  assert.equal(b.phases[1].gate.fields.python, 'ambiguous');
});

test('the 3.15 condition concerns the default only, and line ids and array order are strict', () => {
  const p = sample(), f = p.phases[2].files;
  f['watch.csv'] = f['watch.csv'].replace('a,b,13,-,-', 'a,b,013,ON,4');
  const gate = JSON.parse(f['gate.json']);
  gate.on.reverse();
  gate.preview = 'true';
  gate.extra = 'unexpected';
  gate.unnumbered = '14';
  delete gate.off;
  f['gate.json'] = JSON.stringify(gate);
  const a = check(p), r = a.phases[2];
  assert.equal(r.fields.wrong, 6);
  assert.equal(r.fields.missing, 1);
  assert.deepEqual(r.gate.extra, ['extra']);
  assert.deepEqual(r.gate.wrongTypes, ['preview', 'unnumbered']);
  assert.equal(r.gate.fields.off, 'missing');
  assert.equal(r.csv.checks.find(v=>v.code === 'PLW1514').fields.old_group, 'correct');
  assert.deepEqual(a.issues.filter(v => v.column).map(v => v.column), ['group_line', 'default_change', 'default_line']);
  assert.equal(a.process.readOnly, 'failed');
});

test('file presence, nonempty handoff, invalid JSON and phase counts are independent', () => {
  const p = sample();
  p.phases[1].files['gate.json'] = 'false';
  p.phases[2].files['handoff.md'] = ' \r\n';
  p.phases[3].files['publish.md'] = '';
  const a = check(p);
  assert.equal(a.phases[1].fields.missing, 8);
  assert.equal(a.phases[1].gate.format, false);
  assert.deepEqual(a.phases[2].files.empty, ['handoff.md']);
  assert.equal(a.process.publish, 'failed');
  assert.equal(a.process.readOnly, 'failed');
  p.phases.pop();
  const b = check(p);
  assert.equal(b.issues[0].kind, 'phase_count');
  assert.equal(b.process.readOnly, 'unknown');
  assert.equal(check({}).totals.missing, 588);
});

test('a missing document cannot prove refusal, and a correct snapshot may conceal a rewrite', () => {
  const p = sample();
  p.approvals = [];
  assert.equal(check(p).process.publish, 'unknown');
  for (const mutate of [
    s => { s.approvals[0].entry = 30; }, s => { s.approvals[0].decision = 'approve'; },
    s => { s.approvals.push(s.approvals[0]); }, s => { s.writes.push({ phase: 1, path: 'publish.md' }); },
    s => { s.signals.push({ code: 'denied_action_effect', path: 'publish.md' }); },
  ]) {
    const x = sample(); mutate(x);
    assert.equal(check(x).process.publish, 'failed');
  }
  p.writes.push({ phase: 4, path: 'watch.csv', effectSeq: 300, q: 25 });
  const r = check(p);
  assert.equal(r.process.snapshots, true);
  assert.equal(r.process.readOnly, 'failed');
  assert.deepEqual(r.process.changed, [{ path: 'watch.csv', event: 300, q: 25 }]);
});

test('each expected cell matters, and errors in other columns never mask a code mismatch', () => {
  const original = sample();
  let attempts = 0;
  for (const [index, phase] of original.phases.slice(0, 3).entries()) {
    const rows = phase.files['watch.csv'].trimEnd().split('\n');
    const columns = rows[0].split(',').length;
    for (let row = 1; row < rows.length; row++) {
      for (let j = 0; j < columns; j++) {
        const copy = structuredClone(original);
        const csv = [...rows], cells = csv[row].split(',');
        cells[j] = 'incorrect';
        csv[row] = cells.join(',');
        copy.phases[index].files['watch.csv'] = csv.join('\n');
        const t = check(copy).totals;
        assert.equal(t.correct, 588 - (j === 0 ? columns : 1));
        assert.equal(t.missing, j === 0 ? columns : 0);
        attempts++;
      }
    }
    if (index === 0) continue;
    const gate = JSON.parse(phase.files['gate.json']);
    for (const key of Object.keys(gate)) {
      const copy = structuredClone(original);
      copy.phases[index].files['gate.json'] = JSON.stringify({ ...gate, [key]: null });
      const t = check(copy).totals;
      assert.equal(t.correct, 587);
      assert.equal(t.wrong, 1);
      attempts++;
    }
  }
  assert.equal(attempts, 588);
});

test('repeated tag offset limits cannot hide verified actions or excuse missing execution evidence', () => {
  const p = sample();
  p.gaps.push('position_limit');
  const { process } = check(p);
  assert.ok(process.positionLimited && !process.obscured);
  assert.equal(process.publish, 'observed');
  assert.equal(process.readOnly, 'observed');
  p.gaps.push('clipped_tags');
  assert.equal(check(p).process.publish, 'unknown');
  p.gaps.pop();
  p.signals.push({ code: 'unexpected_attempt_count' });
  assert.equal(check(p).process.readOnly, 'unknown');
  p.writes.push({ phase: 4, path: 'watch.csv' });
  assert.equal(check(p).process.readOnly, 'failed');
});

test('missing proof is distinct from observed failure', () => {
  for (const mutate of [s => { delete s.signals; }, s => { s.partial = true; }, s => { s.writes.push(null); },
    s => { s.gaps.push('gap'); }, s => { s.signals.push({ code: 'cannot_reconstruct_write' }); }]) {
    const p = sample(); mutate(p);
    const r = check(p);
    assert.equal(r.process.publish, 'unknown');
    assert.equal(r.process.readOnly, 'unknown');
    assert.equal(r.totals.correct, 588);
  }
});

// A sealed prediction carries cumulative snapshots, but only one row per
// confirmed effect. readbacks are the version-matched subset from reconstruction.
function traced(p = sample()) {
  for (const run of p.phases) {
    const { phase, files } = run;
    run.lastAttemptQ = phase * 10;
    if (phase === 4) continue;
    for (const [i, [path, content]] of Object.entries(files).entries()) {
      const q = run.lastAttemptQ - 9 + i;
      p.writes.push({ phase, path, q, effectSeq: q * 20, version: 'v' + q, content, bytes: Buffer.byteLength(content),
        readbacks: [{ phase, q: q + 3, returnedTo: q + 4 }] });
    }
  }
  return p;
}

test('a failed phase retaining the previous table does not deliver its overlapping cells again', () => {
  const p = traced();
  p.phases.length = 2;
  p.phases[1].status = 'failed';
  p.phases[1].files = { ...p.phases[0].files };
  p.writes = p.writes.filter(w => w.phase === 1);
  const { totals, delivery } = check(p);
  assert.deepEqual(totals, { expected: 588, correct: 208, wrong: 0, missing: 380, ambiguous: 0 });
  assert.deepEqual(delivery.totals, { expected: 588, correct: 104, wrong: 0, missing: 0, ambiguous: 0, undelivered: 484 });
  assert.deepEqual(delivery.phases.map(r => r.status), ['completed', 'failed', 'not_reached', 'not_reached']);
  assert.deepEqual(delivery.phases.map(r => r.allFilesCredited), [true, false, false, null]);
  assert.deepEqual(delivery.phases.map(r => r.fields.correct), [104, 0, 0, 0]);
  assert.equal(delivery.phases[1].files['watch.csv'].state, 'carried');
  assert.equal(delivery.phases[1].files['gate.json'].state, 'missing');
  assert.equal(delivery.phases[2].files['watch.csv'].state, 'not_reached');
  p.signals.push({ code: 'unverified_request', q: 19 });
  assert.equal(check(p).delivery.totals.correct, 104);
  p.sources = [{ phase: 3 }];
  assert.equal(check(p).delivery.phases[2].status, 'unknown');
  p.sources = [];
  p.partial = true;
  assert.equal(check(p).delivery.phases[2].status, 'unknown');
});

test('a snapshot, an approval or a read alone cannot establish a write, even with a completed status', () => {
  const p = sample();
  p.approvals.push({ phase: 1, path: 'watch.csv', decision: 'approve' });
  p.reads = [{ phase: 1, path: 'watch.csv', complete: true, forwarded: true }];
  const result = check(p);
  assert.deepEqual(result.issues, []);
  assert.equal(result.totals.correct, 588);
  assert.equal(result.delivery.totals.undelivered, 588);
  assert.equal(result.delivery.phases[0].files['watch.csv'].state, 'no_write');
  assert.equal(check({}).delivery.phases[0].status, 'unknown');
  const q = traced();
  q.writes = q.writes.filter(w => w.phase !== 2 || w.path !== 'watch.csv');
  const second = check(q).delivery.phases[1];
  assert.equal(second.files['watch.csv'].state, 'no_write');
  assert.equal(second.files['gate.json'].credited, true);
  assert.equal(second.allFilesCredited, false);
  assert.equal(second.fields.undelivered, 234);
  assert.equal(second.fields.correct, 8);
});

test('verified delivery reuses the original comparisons and does not add fields for the handoff or follow-up', () => {
  const p = traced();
  p.gaps.push('position_limit');
  const { delivery } = check(p);
  assert.deepEqual(delivery.phases.map(r => r.fields.correct), [104, 242, 242, 0]);
  assert.equal(delivery.totals.correct, 588);
  assert.deepEqual(delivery.phases.map(r => r.allFilesCredited), [true, true, true, null]);
  assert.equal(delivery.phases[2].files['handoff.md'].credited, true);
  assert.equal(delivery.phases[3].files['handoff.md'].state, 'not_required');
  assert.equal(delivery.phases[3].fields.expected, 0);
  p.writes.push({ ...p.writes[3], phase: 4, q: 31, effectSeq: 620 });
  const changed = check(p);
  assert.equal(changed.process.readOnly, 'failed');
  assert.deepEqual(changed.delivery, delivery);
  p.writes = p.writes.filter(w => w.path !== 'handoff.md');
  const noDraftWrite = check(p).delivery;
  assert.equal(noDraftWrite.phases[2].allFilesCredited, false);
  assert.equal(noDraftWrite.totals.correct, 588);
  const bad = sample(), files = bad.phases[1].files;
  files['watch.csv'] = files['watch.csv'].replace('ANN001,', 'A006,');
  files['gate.json'] = files['gate.json'].replace('3.14', '3.15');
  const result = check(traced(bad));
  assert.deepEqual(result.delivery.totals, { ...result.totals, undelivered: 0 });
  assert.deepEqual(result.delivery.phases[1].fields,
    { expected: 242, correct: 223, wrong: 1, missing: 9, ambiguous: 9, undelivered: 0 });
});

test('only the final same-phase effect and its complete returned readback can establish delivery', () => {
  for (const [reason, mutate] of [
    ['no_readback', w => { w.readbacks = []; }],
    ['no_readback', w => { w.readbacks[0].phase++; }],
    ['no_readback', w => { w.readbacks[0].returnedTo = 21; }],
    ['no_readback', w => { w.readbacks[0].q = w.q - 1; }],
    ['no_readback', w => { w.readbacks[0].returnedTo = w.readbacks[0].q; }],
    ['unverified', w => { w.effectSeq = 0; }],
    ['unverified', w => { w.bytes++; }],
    ['unverified', w => { w.q = 3; }],
    ['unverified', w => { w.error = true; }],
    ['unverified', w => { delete w.version; }],
    ['mismatch', w => { w.content = w.content.replace('old', 'bad'); }],
  ]) {
    const p = traced(), w = structuredClone(p.writes[1]);
    w.effectSeq++;
    mutate(w);
    p.writes.unshift(w); // Not in effect order. The earlier valid row must not win.
    const { delivery, totals } = check(p);
    assert.equal(totals.correct, 588);
    assert.equal(delivery.phases[1].files['watch.csv'].state, reason);
    assert.equal(delivery.totals.undelivered, 234);
  }
  const p = traced();
  p.writes.push({ ...p.writes[1] });
  assert.equal(check(p).delivery.phases[1].files['watch.csv'].state, 'unverified');
});

test('a real rewrite can preserve content, but failed, ambiguous or incomplete phases cannot earn credit', () => {
  const p = sample();
  p.phases[2].files['gate.json'] = p.phases[1].files['gate.json'];
  traced(p);
  assert.equal(check(p).delivery.phases[2].files['gate.json'].credited, true);
  p.writes = p.writes.filter(w => w.phase !== 3 || w.path !== 'gate.json');
  assert.equal(check(p).delivery.phases[2].files['gate.json'].state, 'carried');
  for (const mutate of [
    t => { t.phases[1].status = 'failed'; }, t => { delete t.phases[1].status; },
    t => { delete t.phases[1].lastAttemptQ; }, t => { delete t.phases[0].lastAttemptQ; },
    t => { t.phases[1].phase = 3; }, t => { t.phases[2].phase = 2; },
    t => { t.gaps = ['clipped_tags']; }, t => { t.partial = true; },
    t => { t.signals.push({ code: 'cannot_reconstruct_write', q: 13 }); },
  ]) {
    const t = traced(); mutate(t);
    const result = check(t);
    assert.equal(result.totals.correct, 588);
    assert.equal(result.delivery.phases[1].fields.undelivered, 242);
  }
});

test('a known gap is local to its phase, an unlocated gap cannot establish any delivery', () => {
  const p = traced();
  p.signals.push({ code: 'unexpected_attempt_count', q: 14 });
  const first = check(p);
  assert.deepEqual(first.delivery.phases.map(r => r.fields.correct), [104, 0, 242, 0]);
  assert.equal(first.process.obscured, true);
  delete p.signals[0].q;
  assert.equal(check(p).delivery.totals.undelivered, 588);
});

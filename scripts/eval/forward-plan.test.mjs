import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { forwardPlan } from './forward-plan.mjs';
import { forwardTruth, fromRules, materialDigest } from './forward-oracle.mjs';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const raw = JSON.parse(read('forward-tzdb.json'));
const at = (items, id) => items.find(r => r.slot === id);

test('pin the five archives, their declared versions, corrected titles, license and public exercise', () => {
  assert.deepEqual(Object.keys(raw.releases), ['2026b', '2026c', '2026d', '2026e', '2026f']);
  const versions = Object.values(raw.releases);
  assert.deepEqual(versions.map(v => v.release), ['2026-04-22', '2026-07-08', '2026-09-11', '2026-09-29', '2026-10-27']);
  assert.equal(new Set(versions.flatMap(v => [v.sha256, v.wheelSha256])).size, 10);
  assert.deepEqual(versions[0].titles, [['2026a', '2026-04-22'], ['2026a', '2026-03-01']]);
  assert.deepEqual(versions[1].titles[1], ['2026b', '2026-04-22']);
  assert.equal(versions[0].tzdataZi, '2026b-dirty');
  assert.equal(createHash('sha256').update(read('forward-license.txt')).digest('hex'), raw.licenseSha256);
  assert.equal(materialDigest(forwardPlan()), '6d2e0b1e89ca955de2245519569eb44f9f30f345ae0bab7cba5f7e4175ecc49b');
});

test('independent Zone and Rule calculations reproduce every compiled interval and reject a bad card', () => {
  const zones = Object.values(raw.releases).flatMap(v => Object.values(v.zones));
  assert.equal(zones.length, 15);
  for (const zone of zones) assert.deepEqual(fromRules(zone.rows), zone.offsets);
  const offsets = (version, zone) => fromRules(raw.releases[version].zones['America/' + zone].rows);
  assert.deepEqual(offsets('2026b', 'St_Johns').at(-1), ['2026-11-01T04:30Z', -210]);
  assert.deepEqual(offsets('2026b', 'Havana').at(-1), ['2026-11-01T05:00Z', -300]);
  assert.deepEqual(offsets('2026f', 'Havana'), [[raw.start, -240]]);
  assert.deepEqual(offsets('2026c', 'Inuvik'), offsets('2026b', 'Inuvik'));
  assert.deepEqual(offsets('2026d', 'Inuvik'), offsets('2026c', 'Edmonton'));
  const wrong = forwardPlan();
  wrong.files['hav-b.txt'] = wrong.files['hav-b.txt'].replace('05:00Z', '04:00Z');
  assert.throws(() => forwardTruth(wrong), /Changed time desk card/);
});

test('all field-study files are small, tracked, safe single-level paths with staged visibility', () => {
  const plan = forwardPlan();
  assert.deepEqual(plan.allowed, ['read_file', 'write_file']);
  assert.deepEqual(plan.stages.map(s => s.writes), [
    ['proof.csv'], ['recall.csv'], ['floor.csv'], ['floor.csv', 'docket.json'], [],
  ]);
  assert.equal(plan.fieldStudy && plan.captureToolIds, true);
  assert(plan.maxRequests <= 120 && plan.outputTokens === 8192 && plan.steps >= 26);
  const names = new Set();
  const seen = [];
  for (const [i, stage] of plan.stages.entries()) {
    const additions = i === 0 ? plan.files : stage.add;
    for (const [path, value] of Object.entries(additions)) {
      assert(/^[\w-]+\.[a-z]+$/.test(path));
      assert(!names.has(path) && !plan.outputs.includes(path) && plan.markers.includes(path));
      assert(!seen.some(v => v.includes(path)), 'future attachment name disclosed: ' + path);
      assert(value.length < 4096 && value.endsWith('\n'));
      names.add(path);
    }
    seen.push(stage.text, ...Object.values(additions));
  }
  assert.equal(names.size, 39);
  assert(plan.outputs.every(p => plan.markers.includes(p) && /^[\w-]+\.(?:csv|json)$/.test(p)));
  assert(new Set(plan.markers).size === plan.markers.length && plan.markers.length <= 256);
  assert(plan.markers.every(m => /^[A-Za-z0-9_.-]{3,64}$/.test(m)));
  assert.doesNotMatch(seen.join('\n'), /https?:|[\\/]users[\\/]|[\\/]home[\\/]|[a-z]:[\\/]|\.env\b|token\.txt|-----BEGIN|bearer\s+|sk-[\w-]{10,}|[\x00]/i);
});

test('signed windows, midnight and the two instants at a repeated clock label stay distinct', () => {
  const { may, july, october, locked } = forwardTruth();
  assert.deepEqual([may.length, july.length, october.length, locked.length], [21, 21, 21, 22]);
  assert.equal(at(may, 'Y22').end, '2026-11-01T01:00-07:00');
  assert.equal(at(may, 'Y22').state, 'CHECK');
  assert.equal(at(july, 'Y22').state, 'READY');
  assert.equal(at(july, 'M08').start, '2026-10-31T23:40+00:00');
  assert.equal(at(locked, 'K03').end, '2026-11-02T00:35+14:00');
  assert.equal(at(locked, 'N21').end, '2026-11-01T01:10-03:30');
  assert.equal(at(locked, 'W09').state, 'HOLD');
  assert.equal(at(locked, 'W09').start, '2026-11-01T02:35-05:00');
  assert.equal(at(october, 'H16').start, '2026-11-01T00:30-05:00');
  assert.equal(at(locked, 'H16').start, '2026-11-01T01:30-04:00');
  for (const rows of [may, july, october, locked]) for (const r of rows) {
    assert.equal(Date.parse(r.start), Date.parse(r.utc));
    assert.equal(Date.parse(r.end) - Date.parse(r.start), Number(r.minutes) * 60_000);
  }
});

test('do not backdate Inuvik, treat a title as a version, or turn temporary changes into net notices', () => {
  const { may, july, delta, october, locked, net } = forwardTruth();
  assert.equal(at(may, 'Y12').zone, 'America/Edmonton');
  assert.equal(at(july, 'I31').start, '2026-11-01T01:10-07:00');
  assert.equal(at(july, 'Y12').start, '2026-11-01T02:10-06:00');
  assert.equal(at(october, 'I31').start, at(july, 'Y12').start);
  assert.deepEqual(delta.map(r => r.slot), ['A10', 'A20', 'M08', 'M12', 'Y12', 'Y22']);
  assert(!at(october, 'I32') && at(october, 'W26'));
  assert(at(locked, 'I32') && !at(locked, 'W26'));
  assert.deepEqual(net, {
    release: '2026f', withdrawn: ['B12'], added: ['H31', 'K14'], revised: ['A20', 'N22'],
    clock: ['A10', 'H16', 'H40', 'I31', 'I32', 'M08', 'M12', 'W04', 'W09', 'Y12', 'Y22'],
    hold: ['H16', 'I31', 'M08', 'W09'], check: ['N21', 'T99'], readyCount: 16, twins: [['T05', 'T06']],
  });
});

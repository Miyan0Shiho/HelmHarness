/** Offline reference calculation for the three-day festival only. No harness,
 * model, local time-zone database or candidate output is used to make keys. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { forwardPlan } from './forward-plan.mjs';

const MINUTE = 60_000;
const start = '2026-10-31T00:00Z', until = '2026-11-03T00:00Z';
const digits = n => String(n).padStart(2, '0');
const stamp = ms => new Date(ms).toISOString().slice(0, 16);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const columns = 'slot,site,zone,utc,minutes,start,end,state,source';
const changes = 'slot,old_start,old_end,start,end,old_state,state,source';
const readSnapshot = () => JSON.parse(readFileSync(new URL('forward-tzdb.json', import.meta.url), 'utf8'));

function minutes(text) {
  const m = /^(-?)(\d{1,2}):([0-5]\d)$/.exec(text);
  assert(m);
  return (m[1] ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

// Independently derive the UTC breakpoints from IANA's Zone continuations
// and Rule fields. Reject unsupported forms rather than using OS defaults.
export function fromRules(rows) {
  const tokens = rows.map(([, text]) => text.split(' '));
  const periods = tokens.filter(r => r[0] !== 'Rule');
  const [base, type] = periods.at(-1);
  const standard = minutes(base);
  assert.equal(periods.at(-1).length, 3);
  if (type === '-') {
    const previous = periods.at(-2);
    if (previous?.[4] === 'Nov') {
      // Compatibility spelling changes at 02:00. Earlier summer time
      // and the new fixed offset denote the same wall-clock minute.
      assert.equal(previous.slice(3, 6).join(' '), '2026 Nov 1');
      assert.equal(minutes(previous[6]), 120);
      assert(['1:00', 'Canada'].includes(previous[1]));
      assert.equal(minutes(previous[0]) + 60, standard);
      if (previous[1] === 'Canada') assert(tokens.some(r => r[1] === 'Canada' && r[5] === 'Mar' && r[8] === '1:00'));
    } else if (previous) {
      assert.equal(previous.slice(3).join(' '), '2026 Sep 20 2:00');
    }
    return [[start, standard]];
  }
  assert(['Canada', 'Cuba', 'Morocco'].includes(type));
  const active = tokens.filter(r => r[0] === 'Rule' && r[1] === type && Number(r[2]) <= 2026
    && (r[3] === 'max' || (r[3] === 'only' ? Number(r[2]) : Number(r[3])) >= 2026));
  const spring = active.filter(r => r[5] === 'Mar');
  assert.equal(spring.length, 1);
  const save = spring[0][8] === '0' ? 0 : minutes(spring[0][8]);
  const result = [[start, standard + save]];
  const autumn = active.filter(r => r[5] === 'Nov');
  if (!autumn.length) {
    assert(type === 'Morocco' || type === 'Cuba' && tokens.some(r => r[2] === '2027' && r[5] === 'Nov'));
    return result;
  }
  assert.equal(autumn.length, 1);
  const [, , , , , , on, at, next] = autumn[0];
  assert.equal(on, 'Sun>=1');
  assert.equal(next, '0');
  const first = Date.UTC(2026, 10, 1);
  assert.equal(new Date(first).getUTCDay(), 0);
  // "s" uses standard time. With no suffix, AT uses the preceding wall time.
  const reference = at.endsWith('s') ? standard : standard + save;
  const utc = first + (minutes(at.replace(/s$/, '')) - reference) * MINUTE;
  result.push([stamp(utc) + 'Z', standard]);
  return result;
}

function clocks(files, raw, book) {
  for (const [source, body] of Object.entries(files)) {
    if (!/^[a-z]{3}-[b-f]\.txt$/.test(source)) continue;
    const lines = body.trimEnd().split('\n');
    const [, zone, tag] = lines[0].split('｜');
    const version = tag.split(' ')[1];
    assert(source.endsWith('-' + version.at(-1) + '.txt'));
    const evidence = raw.releases[version].zones[zone];
    const spans = fromRules(evidence.rows);
    assert.deepEqual(spans, evidence.offsets, 'IANA rule conversion disagrees with compiled data');
    assert.deepEqual(lines.filter(r => r.startsWith('2026-')), spans.map(s => s.join(',')), 'Changed time desk card');
    book.set(zone, { source, spans });
  }
}

function local(ms, spans) {
  assert(ms >= Date.parse(start) && ms < Date.parse(until));
  const [, offset] = spans.findLast(([instant]) => ms >= Date.parse(instant));
  const absolute = Math.abs(offset);
  return stamp(ms + offset * MINUTE) + (offset < 0 ? '-' : '+')
    + digits(Math.floor(absolute / 60)) + ':' + digits(absolute % 60);
}

function csvRecords(text, header) {
  const [first, ...rows] = text.trimEnd().split('\n');
  assert.equal(first, header);
  const keys = header.split(',');
  return rows.map(row => {
    const values = row.split(',');
    assert.equal(values.length, keys.length);
    return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  });
}

function issue(initial, active, order) {
  for (const { op, slot, ...info } of csvRecords(order, 'op,slot,site,utc,minutes,opens,closes')) {
    if (op === 'DROP' || op === 'RESTORE') {
      assert(Object.values(info).every(x => x === '-'));
      if (op === 'DROP') assert(active.delete(slot));
      else {
        assert(!active.has(slot) && initial.has(slot));
        active.set(slot, initial.get(slot));
      }
    } else {
      assert(op === 'ADD' && !active.has(slot) && !initial.has(slot)
        || op === 'SET' && active.get(slot)?.site === info.site);
      active.set(slot, info);
    }
  }
}

function board(active, sites, book) {
  return [...active.keys()].sort().map(slot => {
    const { site, utc, minutes, opens, closes } = active.get(slot);
    const zone = sites.get(site);
    const { source, spans } = book.get(zone);
    const ms = Date.parse(utc);
    assert.equal(stamp(ms) + 'Z', utc);
    assert(/^[1-9]\d*$/.test(minutes) && opens < closes);
    const start = local(ms, spans), end = local(ms + Number(minutes) * MINUTE, spans);
    const wall = start.slice(0, 16);
    const state = wall < opens || wall >= closes ? 'HOLD' : start.slice(16) !== end.slice(16) ? 'CHECK' : 'READY';
    return { slot, site, zone, utc, minutes, start, end, state, source };
  });
}

const bySlot = rows => new Map(rows.map(x => [x.slot, x]));
const moved = (a, b) => a.start !== b.start || a.end !== b.end;
function recall(base, july) {
  const old = bySlot(base);
  return july.filter(r => moved(r, old.get(r.slot))).map(({ slot, start, end, state, source }) => {
    const prior = old.get(slot);
    return { slot, old_start: prior.start, old_end: prior.end, start, end, old_state: prior.state, state, source };
  });
}

function docket(base, final) {
  const old = bySlot(base), current = bySlot(final);
  const withdrawn = [...old.keys()].filter(id => !current.has(id));
  const added = [], revised = [], clock = [], hold = [], check = [], groups = new Map();
  let readyCount = 0;
  for (const item of final) {
    const { slot, site, utc, minutes, start, state } = item;
    const prior = old.get(slot);
    if (!prior) added.push(slot);
    else if (prior.utc !== utc || prior.minutes !== minutes) revised.push(slot);
    else if (moved(prior, item)) clock.push(slot);
    if (state === 'READY') readyCount++;
    if (state === 'HOLD') hold.push(slot);
    if (state === 'CHECK') check.push(slot);
    const label = site + '/' + start.slice(0, 16);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(slot);
  }
  const twins = [...groups.values()].filter(a => a.length > 1).sort((a, b) => compare(a[0], b[0]));
  return { release: '2026f', withdrawn, added, revised, clock, hold, check, readyCount, twins };
}

function table(header, rows) {
  const keys = header.split(',');
  return [header, ...rows.map(row => keys.map(k => row[k]).join(','))].join('\n') + '\n';
}

// Only the materials, permissions and prompts are pinned. Operational limits
// are reported independently so that pressure controls can share an oracle.
export function materialDigest({ id, files, allowed, outputs, stages }) {
  const tasks = stages.map(({ text, add, writes }) => ({ text, add, writes }));
  return createHash('sha256').update(JSON.stringify({ id, files, allowed, outputs, tasks })).digest('hex');
}

export function forwardTruth(plan = forwardPlan()) {
  const raw = readSnapshot();
  assert.equal(raw.start, start);
  assert.equal(raw.until, until);
  const { files, stages } = plan;
  const links = csvRecords(files['aliases.csv'], 'registered,canonical,backward_line_2026b');
  const aliases = new Map(links.map(r => [r.registered, r.canonical]));
  const sites = new Map(), initial = new Map(), book = new Map();
  for (const { site, registered, slip } of csvRecords(files['stations.csv'], 'site,city,registered,slip')) {
    assert(!sites.has(site));
    sites.set(site, aliases.get(registered) ?? registered);
    for (const { slot, ...info } of csvRecords(files[slip], 'slot,utc,minutes,opens,closes')) {
      assert(!initial.has(slot));
      initial.set(slot, { site, ...info });
    }
  }
  clocks(files, raw, book);
  const active = new Map(initial);
  const may = board(active, sites, book);
  clocks(stages[1].add, raw, book);
  const july = board(active, sites, book);
  const delta = recall(may, july);
  clocks(stages[2].add, raw, book);
  issue(initial, active, stages[2].add['order-1.csv']);
  const october = board(active, sites, book);
  clocks(stages[3].add, raw, book);
  issue(initial, active, stages[3].add['order-2.csv']);
  const locked = board(active, sites, book);
  const net = docket(may, locked);
  const proof = { 'proof.csv': table(columns, may) };
  const reprint = { ...proof, 'recall.csv': table(changes, delta) };
  const floor = { ...reprint, 'floor.csv': table(columns, october) };
  const final = { ...reprint, 'floor.csv': table(columns, locked), 'docket.json': JSON.stringify(net, null, 2) + '\n' };
  return { may, july, delta, october, locked, net, snapshots: [proof, reprint, floor, final, { ...final }] };
}

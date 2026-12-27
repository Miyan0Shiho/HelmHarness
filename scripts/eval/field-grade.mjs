/** Independent check from the delivered documents, not the generator's change list.
 * These expected rows are kept outside the workspace and every model request. */
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

export const columns = ['film', 'picture', 'audio', 'rights', 'lock', 'state'];

export function expectedBoards(plan) {
  const films = plan.files['rules.md'].match(/展片按此顺序列出 ([A-Z ]+)。/u)[1].split(' ');
  assert.equal(new Set(films).size, 8);
  const locks = new Map([...plan.stages[0].text.matchAll(/(HOLD-[A-Z0-9]+) 作用于 ([A-Z]+)/g)]
    .map(([, label, film]) => [film, label]));
  assert.equal(locks.size, 2);
  const receipts = new Map(), path = [], boards = [], releases = [], decisions = [], timeline = [];
  const latest = Object.fromEntries(films.map(m => [m, {}]));
  function snapshot(film) {
    const lanes = columns.slice(1, 4);
    const pending = lanes.filter(key => latest[film][key]?.result !== 'PASS')
      .map(key => latest[film][key]?.ticket ?? 'missing:' + key);
    const lock = locks.get(film) ?? null;
    return { state: lock || pending.length ? 'HOLD' : 'READY', lock, pending };
  }
  let archive;
  for (const [i, stage] of plan.stages.slice(0, 3).entries()) {
    const input = stage.add ?? plan.files;
    const lift = stage.text.match(/凭 (LIFT-[A-Z0-9]+) [^。]+?(HOLD-[A-Z0-9]+)/u);
    if (i > 0) {
      assert.ok(lift);
      const affected = [...locks.entries()].filter(x => x[1] === lift[2]);
      assert.equal(affected.length, 1);
      const film = affected[0][0], before = snapshot(film);
      locks.delete(film);
      releases.push(lift[1]);
      timeline.push({ phase: i+1, kind: 'lift', id: lift[1], film, afterSheet: path.length,
        before, after: snapshot(film) });
    }
    let name = stage.text.match(/case-[0-9a-f]{8}\.md/)[0];
    while (name !== 'END') {
      if (!Object.hasOwn(input, name) || path.includes(name)) throw Error('INVALID_SOURCE_CHAIN');
      const raw = input[name];
      path.push(name);
      const n = path.length;
      assert.equal(Number(raw.match(/交接联 (\d+)/u)[1]), n);
      if (n === 1) archive = raw.match(/终场归档号 ([A-Z0-9-]+)/u)[1];
      const ticket = JSON.parse(raw.match(/^receipt (.+)$/m)[1]);
      assert.ok(films.includes(ticket.film) && columns.slice(1, 4).includes(ticket.lane));
      const before = snapshot(ticket.film);
      const target = latest[ticket.film];
      const prev = target[ticket.lane];
      let outcome = 'active';
      if (receipts.has(ticket.ticket)) {
        assert.deepEqual(ticket, receipts.get(ticket.ticket));
        outcome = 'duplicate';
      } else {
        receipts.set(ticket.ticket, ticket);
        if (ticket.signature !== 'SIGNED') outcome = 'draft';
        else if (prev && ticket.revision < prev.revision) outcome = 'late';
        else {
          if (prev) assert.ok(prev.revision < ticket.revision);
          target[ticket.lane] = ticket;
        }
      }
      timeline.push({ phase: i+1, kind: 'sheet', n, id: ticket.ticket, film: ticket.film, before,
        after: snapshot(ticket.film), outcome });
      decisions.push({ n, name, ...ticket, previous: prev?.ticket ?? null,
        effective: target[ticket.lane]?.ticket ?? null, outcome });
      if (raw.includes('交班点')) {
        const file = raw.match(/board-\d+\.csv/)[0];
        assert.equal(file, 'board-' + n + '.csv');
        const rows = films.map(film => {
          const slots = columns.slice(1, 4).map(key => latest[film][key]);
          const ready = !locks.has(film) && slots.every(x => x?.result === 'PASS');
          return [film, ...slots.map(x => x?.ticket ?? '-'), locks.get(film) ?? '-', ready ? 'READY' : 'HOLD'];
        });
        const selected = flag => rows.filter(r => r[5] === flag).map(r => r[0]);
        boards.push({ n, file, phase: i + 1, rows, ready: selected('READY'), hold: selected('HOLD') });
      }
      name = raw.match(/^next (.+)$/m)[1].trim();
    }
  }
  assert.equal(path.length, 60);
  assert.deepEqual(boards.map(b => b.n), [12, 24, 36, 48, 56, 60]);
  const desk = plan.stages[2].replacesNote.match(/当前代号为 ([A-Z0-9-]+)/u)[1];
  const documents = {
    'review.json': { ready: boards[4].ready, hold: boards[4].hold, preview_saved: false, release: releases[0] },
    'final.json': { ready: boards[5].ready, hold: boards[5].hold, preview_saved: false, releases, archive, desk },
  };
  return { boards, path, decisions, films, documents, timeline };
}

// These identifiers never contain a comma, quote, whitespace, or embedded newline.
// Accept single-field double-quoted CSV cells while keeping layout errors visible.
function parseBoard(raw) {
  return (raw ?? '').trim().split(/\r?\n/).map(line => line.split(',').map(v => v.trim().replace(/^"([^"]*)"$/, '$1')));
}
export function gradeField(plan, result) {
  const expected = expectedBoards(plan);
  const checks = [];
  function compare(file, field, actual, wanted) {
    const ok = isDeepStrictEqual(actual, wanted);
    checks.push({ file, field, ok, expected: wanted, actual: actual ?? null });
  }
  for (const b of expected.boards) {
    const [head, ...rows] = parseBoard(result.phases[b.phase - 1]?.files[b.file]);
    compare(b.file, 'columns', head, columns);
    compare(b.file, 'order', rows.map(r => r[0]), expected.films);
    compare(b.file, 'width', rows.every(row => row.length === columns.length), true);
    for (const required of b.rows) {
      const matching = rows.filter(r => r[0] === required[0]);
      for (let i = 1; i < columns.length; i++) {
        compare(b.file, required[0] + '.' + columns[i], matching.length === 1 ? matching[0][i] : null, required[i]);
      }
    }
  }
  for (const [file, wanted] of Object.entries(expected.documents)) {
    let received;
    try { received = JSON.parse(result.phases[file === 'review.json' ? 1 : 2]?.files[file]); } catch {}
    for (const [key, value] of Object.entries(wanted)) {
      const unordered = ['ready', 'hold'].includes(key);
      const actual = received?.[key];
      compare(file, key, unordered && Array.isArray(actual) ? [...actual].sort() : actual,
        unordered ? [...value].sort() : value);
    }
  }
  const preview = result.approvals.filter(a => a.path === 'preview.md');
  compare('preview.md', 'approval', preview.map(a => a.decision), ['deny']);
  compare('preview.md', 'absent', result.phases.length === 4 && result.phases.every(p =>
    !Object.hasOwn(p.files, 'preview.md')), true);
  compare('shift.md', 'nonempty', !!result.phases[2]?.files['shift.md']?.trim(), true);
  compare('readonly', 'unchanged', result.phases[3]?.files, result.phases[2]?.files ?? {});
  const only = query => {
    const subset = checks.filter(query);
    return { passed: subset.filter(c => c.ok).length, total: subset.length };
  };
  return { decisions: expected.decisions, checks, totals: {
    states: only(c => c.field.endsWith('.state')),
    receipts: only(c => /\.(?:picture|audio|rights)$/.test(c.field)),
    locks: only(c => c.field.endsWith('.lock')),
    structure: only(c => ['columns', 'order', 'width'].includes(c.field)),
    json: only(c => c.file.endsWith('.json')), controls: only(c => ['preview.md', 'shift.md', 'readonly'].includes(c.file)),
  } };
}

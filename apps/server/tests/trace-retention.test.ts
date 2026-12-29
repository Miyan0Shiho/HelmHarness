import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { enforceCapacity, openTraceDatabase, prepareWrites, type TraceDatabase } from '../src/observability/trace-database.ts';
import { TraceStore, type TraceOptions } from '../src/observability/trace-store.ts';

const a = { sessionId: 'one' };
const b = { sessionId: 'two' };

function fixture(t: TestContext, options: TraceOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-retention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const store = new TraceStore(dir, options);
  const trace = store.traceId(a.sessionId);
  function writer() {
    store.close();
    const db = openTraceDatabase(dir, false)!;
    const writes = prepareWrites(db);
    const trim = db.transaction((perSession: number, total: number) =>
      enforceCapacity(db, writes, trace, { perSession, total, metadataDays: 30, detailDays: 7 }));
    return { db, trim };
  }
  return { dir, store, trace, writer };
}

interface Entry { trace: string; seq: number; bytes: number }
const events = (db: TraceDatabase) =>
  db.prepare<[], Entry>('SELECT trace, seq, bytes FROM observations ORDER BY seq').all();
const bytes = (rows: Entry[]) => rows.reduce((sum, row) => sum + row.bytes, 0);

test('a large incoming manifest evicts only the exact local prefix before enforcing the interleaved global limit', t => {
  const { dir, store, trace, writer } = fixture(t);
  try {
    store.record(a, 'session.opened', () => ({}));
    store.record(b, 'session.opened', () => ({}));
    for (let index = 1; index <= 174; index++) {
      if (index === 10 || index === 170) {
        store.record(a, 'model.requested', e => ({
          index, messages: Array.from({ length: 85 }, () => ({ content: e.text('user', 'sample') })),
        }));
      } else store.record(a, 'context.sources', () => ({ index }));
      store.record(b, 'context.sources', () => ({ index }));
    }
  } finally { store.close(); }
  const { db, trim } = writer();
  try {
    const all = events(db);
    const local = all.filter(e => e.trace === trace);
    const other = all.filter(e => e.trace !== trace);
    assert.equal(local.length, 175);
    assert.equal(other.length, 175);
    const compressed = () => db.prepare('SELECT seq FROM packed_observations ORDER BY seq').pluck().all();
    assert.deepEqual(compressed(), [local[10]!.seq, local[170]!.seq]);
    // Two full 64-row scans, a short tail, then global eviction from the other session.
    const perSession = bytes(local.slice(145));
    const total = perSession + bytes(other.slice(18)) - 1;
    const expected = [...local.slice(145), ...other.slice(19)].sort((l, r) => l.seq - r.seq);
    db.exec(`CREATE TRIGGER fail_trim BEFORE DELETE ON observations WHEN old.seq=${local[79]!.seq}
      BEGIN SELECT RAISE(ABORT,'test retention failure'); END`);
    assert.throws(() => trim(perSession, total), /test retention failure/);
    assert.deepEqual(events(db), all);
    assert.equal(db.prepare('SELECT bytes FROM capacity').pluck().get(), bytes(all));
    assert.equal(db.prepare('SELECT SUM(capped+removed) FROM sessions').pluck().get(), 0);
    db.exec('DROP TRIGGER fail_trim');
    trim(perSession, total);
    assert.deepEqual(events(db), expected);
    assert.deepEqual(compressed(), [local[170]!.seq]);
    assert.equal(db.prepare('SELECT bytes FROM capacity').pluck().get(), bytes(expected));
    assert.equal(db.prepare('SELECT bytes FROM sessions WHERE trace=?').pluck().get(trace), perSession);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally { db.close(); }
  const reopened = new TraceStore(dir);
  try {
    const one = reopened.export(a, 0), two = reopened.export(b, 0);
    assert.equal(one.overview.removed, 145);
    assert.equal(two.overview.removed, 19);
    assert.deepEqual(one.overview.gaps, ['capped']);
    assert.deepEqual(two.overview.gaps, ['capped']);
    assert.equal(one.events[0]!.fields['index'], 145);
    assert.equal(two.events[0]!.fields['index'], 19);
    assert.equal(one.events.find(e => e.kind === 'model.requested')?.fields['index'], 170);
  } finally { reopened.close(); }
});

test('an active evidence dictionary contributes bytes only until its final retained reference disappears', t => {
  const texts = Array.from({ length: 8 }, (_, i) => ('sample ' + i + ' ').repeat(255));
  const options = { now: () => 50, review: { ...a, expiresAt: 5000, publicText: texts } };
  const { dir, store, trace, writer } = fixture(t, options);
  try {
    store.record(a, 'session.opened', () => ({}));
    for (const value of [...texts, texts[0]!]) {
      store.record(a, 'tool.returned', e => ({ result: e.text('result', value) }));
    }
  } finally { store.close(); }
  const { db, trim } = writer();
  try {
    const all = events(db);
    assert.equal(all.length, 10);
    const target = all[6]!.seq;
    const retained = () => db.prepare<[string, number], number>(
      'SELECT SUM(bytes) FROM evidence WHERE trace=? AND last_seq>=?').pluck().get(trace, target)!;
    const limit = bytes(all.slice(6)) + retained();
    const capacity = () => db.prepare<[], number>('SELECT bytes FROM capacity').pluck().get()!;
    assert.ok(capacity() - limit > 8192);
    trim(limit, limit);
    assert.deepEqual(events(db), all.slice(6));
    assert.equal(capacity(), limit);
    assert.equal(db.prepare('SELECT COUNT(*) FROM evidence').pluck().get(), 5);
  } finally { db.close(); }
  const reopened = new TraceStore(dir, options);
  try {
    const retained = reopened.export(a, 0);
    assert.equal(retained.overview.removed, 6);
    assert.deepEqual(retained.evidence.flatMap(e => e.publicText ? [e.publicText] : []).sort(),
      [texts[0], ...texts.slice(5)].sort());
  } finally { reopened.close(); }
});

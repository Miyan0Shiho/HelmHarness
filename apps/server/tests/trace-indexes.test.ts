import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { page } from '../src/observability/trace-reader.ts';
import { TraceStore } from '../src/observability/trace-store.ts';

// Preserve the exact fixture rows while restoring the previous v1 index definitions.
function legacyIndexes(db: Database.Database) {
  db.exec(`
    DROP INDEX idx_trace_seq;
    DROP INDEX idx_trace_run;
    CREATE INDEX idx_trace_seq ON observations(trace, seq);
    CREATE INDEX idx_trace_run ON observations(trace, run, seq);
    CREATE INDEX idx_trace_meter ON observations(trace, seq) WHERE meter IS NOT NULL;
    CREATE INDEX idx_trace_run_meter ON observations(trace, run, seq) WHERE meter IS NOT NULL;
  `);
}

function indexes(dir: string, setup?: (db: Database.Database) => void) {
  const db = new Database(join(dir, 'diagnostics.sqlite'), { fileMustExist: true });
  try {
    if (setup) db.transaction(setup)(db);
    assert.equal(db.pragma('user_version', { simple: true }), 1);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal(db.prepare('SELECT COUNT(*) FROM packed_observations').pluck().get(), 1);
    return {
      generation: db.pragma('schema_version', { simple: true }),
      definitions: db.prepare(`
        SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='observations' ORDER BY name
      `).all(),
    };
  } finally { db.close(); }
}

// Capture the actual page queries on this fixture. Both include an upper
// and a lower cursor, which can otherwise hide the selectivity of run=?.
function checkRunCursors(dir: string, trace: string, run: string) {
  const reads: string[] = [];
  const db = new Database(join(dir, 'diagnostics.sqlite'), {
    readonly: true, fileMustExist: true,
    verbose(sql) {
      if (typeof sql === 'string' && /^\s*SELECT\b.*\bFROM\s+observations\b/is.test(sql)) reads.push(sql);
    },
  });
  try {
    const scope = {
      db, trace, run, mode: 'review' as const, now: 50, owner: 'reader', journalThrough: 2, lost: 0,
      retention: { perSession: 65536, total: 131072, metadataDays: 30, detailDays: 7 },
    };
    page(scope, 0, 15, { section: 'model' });
    page(scope, 0, 15, { step: 4 });
    assert.equal(reads.length, 2);
    const plan = reads.map(sql => db.prepare<[], { detail: string }>('EXPLAIN QUERY PLAN ' + sql).all());
    assert.match(plan[0]![0]!.detail, /\bidx_trace_run\b/);
    assert.match(plan[1]![0]!.detail, /\bidx_trace_step\b/);
  } finally { db.close(); }
}

test('range indexes and pre-existing sparse v1 indexes produce the same views across reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-trace-views-'));
  const session = { sessionId: 'fixture' };
  const run = { ...session, runId: 'run_' + randomUUID() };
  const second = { ...run, runId: 'run_' + randomUUID() };
  const other = { ...run, sessionId: 'sibling' };
  const attempt = { ...run, purpose: 'answer' as const, attemptId: randomUUID() };
  const summary = { ...run, purpose: 'summary' as const, compactionId: 'cmp_' + randomUUID(), journalSeq: 2 };
  const options = { now: () => 50, review: { ...session, expiresAt: 1000, publicText: ['sample'] } };
  const state = (store: TraceStore) => ({
    all: store.export(session, 2), byRun: store.export(run, 2), through: store.overview({ ...run, through: 3 }, 0),
    attribution: store.attribution(run), first: store.page({ ...run, step: 4 }, 0),
    sibling: store.overview(other, 0), section: store.page({ ...run, section: 'model' }, 0),
  });
  let store = new TraceStore(dir, options);
  try {
    store.record(session, 'session.opened', () => ({}));
    store.record({ ...run, step: 4 }, 'context.budget', () => ({ memoryTokens: 3, tailTokens: 5 }));
    store.record({ ...run, step: 4 }, 'hook.finished', e => ({ result: e.text('result', 'sample') }));
    store.record({ ...run, journalSeq: 1 }, 'tool.decision', () => ({ stage: 'delivery', elapsedMs: 7 }));
    store.record(attempt, 'model.requested', () => ({}));
    store.record(second, 'model.requested', e => ({
      messages: Array.from({ length: 80 }, () => ({ role: 'user', content: e.text('user', 'sample') })),
    }));
    store.record(attempt, 'provider.attempted', () => ({}));
    store.record(other, 'session.opened', () => ({}));
    store.record(attempt, 'provider.finished', () => ({
      usageState: 'settled', validTerminal: true, finish: 'stop', usage: { totalTokens: 11 },
    }));
    store.record(summary, 'journal.link', () => ({ type: 'compaction.finished' }));
    store.record(summary, 'journal.link', () => ({ type: 'compaction.finished' }));

    const expected = state(store);
    assert.equal(expected.all.overview.overall.modelCalls, 2);
    assert.equal(expected.all.overview.disclosure.reviewedItems, 2);
    assert.deepEqual(expected.all.overview.gaps, []);
    assert.equal(expected.byRun.overview.overall.modelCalls, 1);
    assert.equal(expected.byRun.overview.overall.totalTokens, 11);
    assert.equal(expected.byRun.overview.hookRecords, 1);
    assert.equal(expected.byRun.overview.disclosure.reviewedItems, 1);
    assert.equal(expected.through.overall.modelCalls, 0);
    assert.equal(expected.sibling.overall.modelCalls, 0);
    assert.equal(expected.byRun.events.filter(e => e.kind === 'journal.link').length, 1);
    assert.equal(expected.attribution.steps.get(run.runId)?.get(4)?.tailTokens, 5);
    assert.equal(expected.attribution.delivery.get(1)?.executionMs, 7);
    assert.equal(expected.attribution.related.get(2), summary.compactionId);
    assert.equal(expected.attribution.compactions.get(summary.compactionId), run.runId);

    store.close();
    const fresh = indexes(dir);
    checkRunCursors(dir, expected.all.overview.traceId, run.runId);
    store = new TraceStore(dir, options);
    assert.deepEqual(state(store), expected);
    store.close();
    assert.deepEqual(indexes(dir), fresh);

    const previous = indexes(dir, legacyIndexes);
    checkRunCursors(dir, expected.all.overview.traceId, run.runId);
    store = new TraceStore(dir, options);
    assert.deepEqual(state(store), expected);
    store.record(run, 'model.requested', () => ({}));
    assert.equal(store.overview(run, 2).overall.modelCalls, 2);
    store.close();
    assert.deepEqual(indexes(dir), previous);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

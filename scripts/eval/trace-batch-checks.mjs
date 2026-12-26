/** Process termination and SQL-level checks for the offline batch layout only. */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, openTrial, partition, verify } from './trace-batch-store.mjs';

const self = fileURLToPath(import.meta.url);
if (process.send && process.argv[2] === '--kill-fixture') {
  const [{ groups, before }] = await once(process, 'message');
  const { db, write, commit } = openTrial('fixture', 'batch');
  for (const batch of groups.slice(0, -1)) commit(batch);
  function stop() {
    writeSync(1, '1');
    // Freeze this exact boundary until the controller kills us. No timing sample uses this path.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    process.exit(87);
  }
  const last = groups.at(-1);
  if (before) db.transaction(() => { write(last); stop(); })();
  else { commit(last); stop(); }
}

async function killAt(dir, groups, before) {
  mkdirSync(dir, { mode: 0o700 });
  const child = fork(self, ['--kill-fixture'], {
    execArgv: [], cwd: dir, windowsHide: true, env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    timeout: 20_000, killSignal: 'SIGKILL',
  });
  let stopped = false, error = '';
  child.stderr.on('data', chunk => { error += chunk.toString(); });
  child.stdout.once('data', chunk => { if (chunk.toString() === '1') stopped = child.kill('SIGKILL'); });
  const closed = once(child, 'close');
  child.send({ groups, before });
  const [code, signal] = await closed;
  assert.ok(stopped && (signal === 'SIGKILL' || process.platform === 'win32' && code !== 0), error || 'Missed exit');
  return verify(join(dir, 'fixture'), 'batch', before ? groups.slice(0, -1) : groups);
}

export async function checkFailures(root, batches) {
  const exits = {};
  for (const kind of ['usage.observed', 'tool.executing', 'tool.returned', 'journal.link']) {
    const i = batches.findIndex(group => {
      const last = group.at(-1);
      return last.kind === kind && (kind !== 'journal.link' || JSON.parse(last.payload).fields.type === 'approval.requested');
    });
    assert.ok(i > 0);
    const name = kind === 'journal.link' ? 'approval.requested' : kind;
    const groups = batches.slice(0, i + 1);
    exits[name] = {
      before: await killAt(join(root, name + '-before'), groups, true),
      after: await killAt(join(root, name + '-after'), groups, false),
    };
  }
  const i = batches.findIndex(group => partition(group).length > 1);
  assert.ok(i > 0, 'Expected a change of run scope within a batch');
  const dir = join(root, 'rollback');
  const { db, commit } = openTrial(dir, 'batch');
  try {
    for (const group of batches.slice(0, i)) commit(group);
    const through = batches.slice(0, i).flat().length + partition(batches[i])[0].length;
    db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON parts WHEN NEW.seq > ${through}
      BEGIN SELECT RAISE(ABORT,'rejected second part'); END`);
    assert.throws(() => commit(batches[i]), /rejected second part/);
    const rolledBack = verify(dir, 'batch', batches.slice(0, i));
    db.exec('DROP TRIGGER reject_second');
    commit(batches[i]);
    return { exits, rolledBack, replayed: verify(dir, 'batch', batches.slice(0, i + 1)) };
  } finally { db.close(); }
}

export async function checkRunScope(root) {
  const { TraceStore } = await import('../../apps/server/src/observability/trace-store.ts');
  const Database = createRequire(new URL('../../apps/server/package.json', import.meta.url))('better-sqlite3');
  const sessionId = randomUUID(), dir = join(root, 'scale-v1');
  mkdirSync(dir, { mode: 0o700 });
  let target;
  const batches = await collect(() => {
    const trace = new TraceStore(dir);
    try {
      trace.record({ sessionId }, 'session.opened', () => ({ origin: 'local' }));
      for (let run = 1; run <= 1000; run++) {
        const runId = randomUUID();
        if (run === 501) target = runId;
        for (const [j, type] of ['message.user', 'message.assistant', 'run.status'].entries()) {
          const journalSeq = (run - 1) * 3 + j + 1;
          trace.record({ sessionId, runId, journalSeq }, 'journal.link', e => ({ type, id: e.ref('row-' + journalSeq) }));
        }
      }
    } finally { trace.close(); }
  });
  assert.equal(batches.flat().length, 3001);
  const trial = join(root, 'scale-batch');
  const { db, commit } = openTrial(trial, 'batch');
  try { for (const group of batches) commit(group); } finally { db.close(); }

  verify(dir, 'v1', batches);
  verify(trial, 'batch', batches);
  function probe(folder, table) {
    const reader = new Database(join(folder, 'diagnostics.sqlite'), { readonly: true, fileMustExist: true });
    try {
      const sql = `SELECT payload FROM ${table} WHERE trace=? AND run=? ORDER BY seq`;
      const args = [batches[0][0].trace, target];
      const plan = reader.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail);
      assert.ok(plan.some(line => line.includes('SEARCH')));
      const read = reader.prepare(sql).pluck();
      for (let i = 0; i <= 30; i++) {
        const rows = read.all(...args).flatMap(s => s.split('\n').map(line => JSON.parse(line)));
        assert.ok(rows.every(r => r.runId === target));
        assert.deepEqual(rows.map(r => r.journalSeq), [1501, 1502, 1503]);
      }
      return { plan, queries: 31, rowsPerQuery: 3 };
    } finally { reader.close(); }
  }
  return { v1: probe(dir, 'observations'), batch: probe(trial, 'parts') };
}

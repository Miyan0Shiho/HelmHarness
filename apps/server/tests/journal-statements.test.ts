import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { SqliteStore } from '../src/storage/sqlite-store.ts';

test('cached statements read committed cursors and message positions after rollback, retry and another writer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hh-statements-'));
  const filePath = join(root, 'messages.sqlite');
  const a = SqliteStore.open({ filePath });
  let b: SqliteStore | undefined;
  t.after(() => { b?.close(); a.close(); rmSync(root, { recursive: true, force: true }); });
  const sessionId = 'shared';
  await a.createSession({ sessionId, cwd: root });
  await a.reserveRun({ sessionId, runId: 'run', requestId: 'r', at: 1 });
  const event = (id: string, at: number) => ({
    id, sessionId, runId: 'run', at, type: 'message.user' as const,
    message: { role: 'user' as const, content: id },
  });
  assert.equal((await a.appendEvent(event('one', 2))).seq, 1);
  const command = (sql: string) => {
    const db = createDatabaseHandle(filePath);
    try { db.exec(sql); } finally { db.close(); }
  };
  command("CREATE TRIGGER abort_projection BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'forced rollback'); END");
  await assert.rejects(a.appendEvent(event('two', 3)), { code: 'STORE_FAILURE' });
  assert.equal((await a.listEvents({ sessionId })).length, 1);
  command('DROP TRIGGER abort_projection');
  // Exercise the store directly. The service still requires the instance lock.
  b = SqliteStore.open({ filePath });
  assert.equal((await b.appendEvent(event('two', 3))).seq, 2);
  assert.equal((await a.appendEvent(event('two', 3))).seq, 2);
  await assert.rejects(a.appendEvent(event('two', 4)), { code: 'STORE_FAILURE' });
  assert.equal((await a.appendEvent(event('three', 5))).seq, 3);
  assert.equal((await b.appendEvent(event('four', 6))).seq, 4);
  assert.deepEqual((await a.loadSession(sessionId)).messages.map(m => m.content), ['one', 'two', 'three', 'four']);
  const db = createDatabaseHandle(filePath);
  try {
    assert.deepEqual(db.prepare('SELECT position FROM messages ORDER BY position').pluck().all(), [0, 1, 2, 3]);
    assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally { db.close(); }
});

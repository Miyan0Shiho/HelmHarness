import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { SqliteStore } from '../src/storage/sqlite-store.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-branches-'));
  const filePath = join(root, 'branches.sqlite');
  const store = SqliteStore.open({ filePath, now: () => 42 });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const create = (sessionId: string) => store.createSession({ sessionId, cwd: root, title: sessionId });
  const branch = (sourceSessionId: string, sessionId: string) => store.forkSession({ sourceSessionId, sessionId, title: sessionId });
  return { store, filePath, create, branch };
}

test('branch lookup from a leaf is complete beyond a page and stable on timestamp ties', async t => {
  const { store, create, branch } = setup(t);
  await create('root');
  await create('unrelated');
  const parents = new Map<string, string | null>([['root', null]]);
  for (let i = 0; i < 300; i++) {
    const parent = i < 2 ? 'root' : 'child-' + Math.floor((i - 2) / 2);
    const id = 'child-' + i;
    parents.set(id, parent);
    await branch(parent, id);
  }
  const current = 'child-290';
  const rows = await store.listSessionBranches(current);
  assert.deepEqual(rows.map(row => row.sessionId), [...parents.keys()]);
  for (const row of rows) {
    assert.equal(row.isCurrent, row.sessionId === current);
    assert.equal(row.parentSessionId, parents.get(row.sessionId));
    assert.equal(row.messageCount, 0);
    assert.equal(row.forkMessageCount, row.sessionId === 'root' ? null : 0);
    assert.equal(row.title, row.sessionId);
    assert.equal(row.updatedAt, 42);
  }
  assert.equal((await store.listSessionBranches('unrelated')).length, 1);
  await assert.rejects(store.listSessionBranches('unknown'), { code: 'INVALID_INPUT' });
});

test('deleting a parent splits its subtrees without splicing unrelated history', async t => {
  const { store, create, branch } = setup(t);
  await create('root');
  await branch('root', 'parent');
  await branch('parent', 'left');
  await branch('parent', 'right');
  await branch('left', 'leaf');
  await store.deleteSession('parent');
  assert.deepEqual((await store.listSessionBranches('leaf')).map(row => row.sessionId), ['left', 'leaf']);
  assert.equal((await store.listSessionBranches('right'))[0]?.parentSessionId, null);
  assert.deepEqual((await store.listSessionBranches('root')).map(row => row.sessionId), ['root']);
});

test('a cycle in a legacy lineage terminates and each member is returned once', async t => {
  const { store, filePath, create, branch } = setup(t);
  await create('one');
  await branch('one', 'two');
  await branch('two', 'three');
  const db = createDatabaseHandle(filePath);
  try { db.prepare("INSERT INTO session_lineage VALUES ('one','three',0,0,42)").run(); }
  finally { db.close(); }
  assert.deepEqual((await store.listSessionBranches('three')).map(row => row.sessionId), ['one', 'two', 'three']);
});

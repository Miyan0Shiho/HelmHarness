import assert from 'node:assert/strict';
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CheckpointStore } from '../src/checkpoints/store.ts';
import { GoalStore } from '../src/goals/store.ts';
import { HooksStore } from '../src/hooks/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { openTraceDatabase } from '../src/observability/trace-database.ts';
import { createDatabaseHandle } from '../src/storage/database.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

const stores: [string, (dataDir: string) => { close(): void }][] = [
  ['checkpoints.sqlite', dir => new CheckpointStore(dir)],
  ['hooks.sqlite', dir => new HooksStore(dir)],
  ['memories.sqlite', dataDir => MemoryStore.open({ dataDir })],
  ['goals.sqlite', dataDir => GoalStore.open({ dataDir })],
  ['diagnostics.sqlite', dir => openTraceDatabase(dir, false)!],
];

for (const [name, open] of stores) {
  test(name + ' protects its database, WAL and shared memory on open and reopen', () => {
    const { workspace } = createTestWorkspace();
    for (let n = 0; n < 2; n++) {
      const store = open(workspace);
      try {
        for (const suffix of ['', '-wal', '-shm']) assertPrivateFile(join(workspace, name + suffix));
      } finally { store.close(); }
    }
  });

  test(name + ' refuses ambiguous file ownership before opening SQLite', () => {
    const { workspace, protectedDir } = createTestWorkspace();
    const other = join(protectedDir, 'other-file');
    writeFileSync(other, 'unrelated');
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = join(workspace, name + suffix);
      linkSync(other, path);
      try {
        assert.throws(() => {
          const store = open(workspace);
          store.close();
        }, /single link/u);
        assert.equal(readFileSync(other, 'utf8'), 'unrelated');
      } finally { unlinkSync(path); }
    }
  });
}

test('unrelated databases in a configured location are left without any new application tables', () => {
  const { workspace } = createTestWorkspace();
  // Diagnostics can extend an existing legacy recording with extra tables.
  for (const [name, open] of stores) {
    if (name === 'diagnostics.sqlite') continue;
    const file = join(workspace, name);
    const db = createDatabaseHandle(file);
    try {
      db.exec("CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('original')");
    } finally { db.close(); }
    assert.throws(() => open(workspace), /unrecognized|unknown schema/iu);
    const check = createDatabaseHandle(file);
    try {
      assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), [{ name: 'unrelated' }]);
      assert.deepEqual(check.prepare('SELECT * FROM unrelated').get(), { value: 'original' });
    } finally { check.close(); }
  }
});

test('checkpoint writes private snapshot bytes in a caller-provided directory', () => {
  const { workspace } = createTestWorkspace();
  const store = new CheckpointStore(workspace);
  try {
    const data = Buffer.from('fixture');
    const digest = store.saveBlob(data);
    assert.deepEqual(store.readBlob(digest), data);
    assertPrivateFile(join(workspace, 'checkpoints', 'blobs', digest));
  } finally { store.close(); }
});

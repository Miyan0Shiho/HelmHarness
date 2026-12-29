import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

const sessionId = 'ses_1';

test('process exit after real publication cannot leave an apparently complete stage restore', t => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const first = new CheckpointManager({ dataDir });
  t.after(cleanupTestWorkspaces);
  try {
    const snapshots = first.captureBefore({ cwd, paths: ['prior.txt'] });
    writeFileSync(join(cwd, 'prior.txt'), 'known change');
    first.recordAfter({ sessionId, cwd, runId: 'previous', toolCallId: 'prior', toolName: 'write_file', snapshots });
  } finally { first.close(); }
  // The first reservation must also work on a database predating failure flags.
  const legacy = new Database(join(dataDir, 'checkpoints.sqlite'));
  try { legacy.exec('ALTER TABLE non_recoverable_ops DROP COLUMN capture_failed'); }
  finally { legacy.close(); }
  const child = spawnSync(process.execPath, [
    fileURLToPath(new URL('./fixtures/checkpoint-exit.ts', import.meta.url)), cwd, dataDir,
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(child.status, 77, child.error?.message ?? child.stderr);
  const interrupted = join(cwd, 'interrupted.txt');
  assert.equal(readFileSync(interrupted, 'utf8'), 'published before exit');
  const manager = new CheckpointManager({ dataDir });
  try {
    const stages = manager.listCheckpoints(sessionId, cwd);
    for (const stage of stages) for (const force of [false, true]) {
      assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId,
        scope: 'stage', force, expectedFiles: stage.files }), { code: 'CHECKPOINT_INCOMPLETE' });
    }
    assert.deepEqual(stages.map(stage => stage.runId), ['previous', 'run_1']);
    assert.deepEqual(stages[1]!.files, []);
    assert.equal(stages[1]!.nonRecoverableOps.length, 1);
    const warning = stages[1]!.nonRecoverableOps[0]!;
    assert.equal(warning.toolCallId, 'interrupted');
    assert.match(warning.summary, /未完成/);
    assert.equal(readFileSync(join(cwd, 'prior.txt'), 'utf8'), 'known change');
    const result = manager.restore({ sessionId, cwd, checkpointId: stages[0]!.checkpointId,
      scope: 'file', path: 'prior.txt', expectedFiles: stages[0]!.files });
    assert.deepEqual(result.restored, ['prior.txt']);
    assert.deepEqual(result.nonRecoverableWarning, [warning]);
    assert.equal(readFileSync(interrupted, 'utf8'), 'published before exit');
    manager.deleteSession(sessionId);
    assert.deepEqual(manager.listCheckpoints(sessionId, cwd), []);
  } finally { manager.close(); }
});

function fixture(t: TestContext) {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  // Locate the actual auxiliary connection without changing production APIs.
  // query_only prevents every SQLite write, including a fallback warning.
  const spy = t.mock.method(Database.prototype, 'pragma');
  let manager = new CheckpointManager({ dataDir });
  const db = spy.mock.calls[0]?.this;
  spy.mock.restore();
  const local = createLocalTools({ workspace: cwd, dataDir });
  t.after(async () => { manager.close(); await local.close(); cleanupTestWorkspaces(); });
  assert.ok(db instanceof Database && db.name.endsWith('checkpoints.sqlite'));
  const reopen = () => { manager.close(); manager = new CheckpointManager({ dataDir }); return manager; };
  const stages = () => manager.listCheckpoints(sessionId, cwd);
  const tools = wrapToolsWithCheckpoints(local, manager, { sessionId, cwd });
  const prepare = (path: string) => {
    const input = { path, content: 'fixture' };
    return tools.prepare({ id: 'same', name: 'write_file', argumentsJson: JSON.stringify(input) }, input);
  };
  return { cwd, db, local, manager, reopen, stages, tools, prepare };
}

test('a read-only checkpoint database stops mutations before execution and permits reads', async t => {
  const { cwd, db, local, stages, tools, prepare } = fixture(t);
  const executions = t.mock.method(local, 'execute');
  db.pragma('query_only = ON');
  await assert.rejects(tools.execute(await prepare('blocked.txt'), context('same')), {
    code: 'CHECKPOINT_RESERVATION_FAILED',
  });
  assert.equal(executions.mock.callCount(), 0);
  assert.equal(existsSync(join(cwd, 'blocked.txt')), false);
  writeFileSync(join(cwd, 'input.txt'), 'read me');
  const input = { path: 'input.txt' };
  const read = await tools.prepare({ name: 'read_file', id: 'read', argumentsJson: JSON.stringify(input) }, input);
  const result = await tools.execute(read, context('read'));
  assert.equal(result.isError, false, result.content);
  assert.match(result.content, /read me/);
  assert.deepEqual(stages(), []);
});

test('a reservation insert that silently fails rolls back the new stage before a shell tool runs', async t => {
  const { cwd, db, manager, stages } = fixture(t);
  db.exec(`CREATE TRIGGER skip_warning BEFORE INSERT ON non_recoverable_ops
    BEGIN SELECT RAISE(IGNORE); END`);
  let calls = 0;
  const shell = wrapToolsWithCheckpoints({
    list: () => [],
    async prepare(call, input) { return { call, input }; },
    async execute() { calls++; return { content: 'unexpected', isError: false }; },
  }, manager, { sessionId, cwd });
  const call = await shell.prepare({ name: 'shell', id: 'shell', argumentsJson: '{}' }, {});
  await assert.rejects(shell.execute(call, context('shell')), { code: 'CHECKPOINT_RESERVATION_FAILED' });
  assert.equal(calls, 0);
  assert.deepEqual(stages(), []);
});

for (const table of ['file_checkpoints', 'tracked_hashes']) {
  test('a silently skipped ' + table + ' row cannot clear the warning', async t => {
    const { db, stages, tools, prepare } = fixture(t);
    db.exec('CREATE TRIGGER skip_row BEFORE INSERT ON ' + table + ' BEGIN SELECT RAISE(IGNORE); END');
    await assert.rejects(tools.execute(await prepare('published.txt'), context('same')), {
      code: 'CHECKPOINT_CAPTURE_FAILED',
    });
    assert.deepEqual(stages()[0]!.files, []);
    assert.equal(stages()[0]!.nonRecoverableOps.length, 1);
    assert.deepEqual(db.prepare('SELECT * FROM tracked_hashes').all(), []);
  });
}

test('no-op cleanup preserves concurrent reservations, prior failures and complete entries sharing a call ID', async t => {
  const { cwd, db, local, manager, stages, tools, prepare } = fixture(t);
  const write = async (name: string) => tools.execute(await prepare(name), context('same'));
  writeFileSync(join(cwd, 'unchanged.txt'), 'fixture');
  assert.equal((await write('unchanged.txt')).isError, false);
  assert.deepEqual(stages(), []);
  // Fail during the last step, after otherwise valid file and tracking rows
  // have been inserted. All rows must roll back together except the barrier.
  db.exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON non_recoverable_ops
    BEGIN SELECT RAISE(FAIL, 'cleanup failed'); END`);
  await assert.rejects(write('untracked.txt'), { code: 'CHECKPOINT_CAPTURE_FAILED' });
  db.exec('DROP TRIGGER fail_cleanup');
  const failed = stages()[0]!;
  assert.equal(failed.nonRecoverableOps.length, 1);
  assert.deepEqual(failed.files, []);
  assert.deepEqual(db.prepare('SELECT * FROM tracked_hashes').all(), []);
  assert.equal((await write('unchanged.txt')).isError, false);
  assert.deepEqual(stages(), [failed]);
  const execute = local.execute.bind(local);
  const outer = await prepare('known.txt');
  t.mock.method(local, 'execute', async (...args: Parameters<typeof execute>) => {
    if (args[0] === outer) {
      const pending = stages()[0]!;
      assert.equal(pending.nonRecoverableOps.length, 2);
      assert.equal((await write('unchanged.txt')).isError, false);
      assert.deepEqual(stages(), [pending]);
    }
    return execute(...args);
  });
  assert.equal((await tools.execute(outer, context('same'))).isError, false);
  const known = stages()[0]!;
  assert.equal(known.checkpointId, failed.checkpointId);
  assert.deepEqual(known.nonRecoverableOps, failed.nonRecoverableOps);
  assert.deepEqual(known.files.map(f => f.relPath), ['known.txt']);
  assert.equal((await write('unchanged.txt')).isError, false);
  assert.deepEqual(stages(), [known]);
  const scope = { sessionId, cwd, checkpointId: known.checkpointId };
  assert.throws(() => manager.restore({ ...scope, scope: 'stage', force: true }), { code: 'CHECKPOINT_INCOMPLETE' });
  assert.deepEqual(manager.restore({ ...scope, scope: 'file', path: 'known.txt' }).restored, ['known.txt']);
  assert.equal(readFileSync(join(cwd, 'untracked.txt'), 'utf8'), 'fixture');
});

for (const throws of [false, true]) {
  test('a database refusing every post-publication write preserves the warning, tool throws=' + throws, async t => {
    const { cwd, db, local, stages, tools, prepare, reopen } = fixture(t);
    const failure = new Error('tool failed after publication');
    const execute = local.execute.bind(local);
    const spy = t.mock.method(local, 'execute', async (...args: Parameters<typeof execute>) => {
      const result = await execute(...args);
      db.pragma('query_only = ON');
      if (throws) throw failure;
      return result;
    });
    const pending = tools.execute(await prepare('published.txt'), context('same'));
    if (throws) await assert.rejects(pending, error => error === failure);
    else await assert.rejects(pending, { code: 'CHECKPOINT_CAPTURE_FAILED' });
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(readFileSync(join(cwd, 'published.txt'), 'utf8'), 'fixture');
    const manager = reopen();
    const stage = stages()[0]!;
    assert.equal(stages().length, 1);
    assert.deepEqual(stage.files, []);
    assert.equal(stage.nonRecoverableOps.length, 1);
    assert.match(stage.nonRecoverableOps[0]!.summary, /未完成/);
    assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId,
      scope: 'stage', force: true }), { code: 'CHECKPOINT_INCOMPLETE' });
  });
}

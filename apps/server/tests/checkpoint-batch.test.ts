import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { TraceStore } from '../src/observability/trace-store.ts';
import { createCompositeTools } from '../src/tools/composite.ts';
import { createLocalTools } from '../src/tools/local-tools.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

for (const source of ['apply_patch', 'shell'] as const) {
  test('late SQLite failure leaves no partial ' + source + ' checkpoint, including after restart', async t => {
    const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
    const sessionId = 'ses_1';
    const traces = new TraceStore(dataDir);
    let manager = new CheckpointManager({ dataDir, diagnostics: traces });
    const db = new Database(join(dataDir, 'checkpoints.sqlite'));
    const local = createLocalTools({ workspace: cwd, dataDir });
    t.after(async () => { db.close(); manager.close(); traces.close(); await local.close(); cleanupTestWorkspaces(); });
    const paths = ['a.txt', 'b.txt', 'c.txt'];
    const text = (path: string) => readFileSync(join(cwd, path), 'utf8');
    for (const path of paths) writeFileSync(join(cwd, path), 'before\n');
    // A known-good earlier stage must not be advertised as a complete rewind
    // across the failed stage. Its unrelated single-file entry remains usable.
    const snapshots = manager.captureBefore({ cwd, paths: ['prior.txt'] });
    writeFileSync(join(cwd, 'prior.txt'), 'previous stage');
    manager.recordAfter({ sessionId, cwd, runId: 'previous', toolCallId: 'prior', toolName: 'write_file', snapshots });
    const history = () => db.prepare('SELECT * FROM tracked_hashes ORDER BY rowid').all();
    const original = history();
    const priorEvents = traces.export({ sessionId }, 0).events.length;
    db.exec("CREATE TRIGGER fail_b BEFORE INSERT ON file_checkpoints WHEN NEW.rel_path = 'b.txt' " +
      "BEGIN SELECT RAISE(FAIL, 'simulated-full-disk'); END");
    let calls = 0;
    const registry = source === 'apply_patch' ? createCompositeTools([local]) : {
      list: () => [], prepare: local.prepare.bind(local),
      async execute() {
        calls++;
        for (const path of paths) writeFileSync(join(cwd, path), 'after\n');
        return { content: 'published', isError: false };
      },
    };
    const tools = wrapToolsWithCheckpoints(registry, manager, { sessionId, cwd });
    const patch = paths.map(path => [
      'diff --git a/' + path + ' b/' + path, '--- a/' + path, '+++ b/' + path,
      '@@ -1 +1 @@', '-before', '+after', '',
    ].join('\n')).join('');
    const input = source === 'apply_patch' ? { patch } : { command: 'fixture' };
    const call = { id: 'batch', name: source, argumentsJson: JSON.stringify(input) };
    const prepared = await tools.prepare(call, input);
    await assert.rejects(tools.execute(prepared, context('batch')), { code: 'CHECKPOINT_CAPTURE_FAILED' });
    if (source === 'shell') assert.equal(calls, 1);
    assert.deepEqual(paths.map(text), ['after\n', 'after\n', 'after\n']);
    assert.deepEqual(history(), original);
    const events = traces.export({ sessionId }, 0).events.slice(priorEvents).filter(event => event.kind === 'tool.effect');
    assert.ok(events.some(event => event.fields.stage === 'checkpoint_error'));
    assert.equal(events.filter(event => event.fields.stage === 'changed').length, 0);
    db.exec('DROP TRIGGER fail_b');
    manager.close();
    manager = new CheckpointManager({ dataDir });
    const stages = manager.listCheckpoints(sessionId, cwd);
    assert.equal(stages.length, 2);
    assert.deepEqual(stages[1]!.files, []);
    assert.match(stages[1]!.nonRecoverableOps[0]!.summary, /记录失败/);
    for (const stage of stages) for (const force of [false, true]) {
      assert.throws(() => manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId,
        scope: 'stage', force, expectedFiles: stage.files }), { code: 'CHECKPOINT_INCOMPLETE' });
    }
    assert.equal(text('prior.txt'), 'previous stage');
    assert.deepEqual(history(), original);
    assert.deepEqual(manager.restore({ sessionId, cwd, checkpointId: stages[0]!.checkpointId,
      scope: 'file', path: 'prior.txt' }).restored, ['prior.txt']);
    assert.deepEqual(paths.map(text), ['after\n', 'after\n', 'after\n']);
  });
}

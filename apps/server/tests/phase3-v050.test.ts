import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import Database from 'better-sqlite3';
import type { ToolRegistry } from '@helmharness/runtime';
import { createDemoProvider } from '../src/demo-provider.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { collectReview } from '../src/workflows/index.ts';
import { openHarnessStore } from '../src/storage/index.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const p = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(p);
  return p;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
}

test('Phase 3: Shadow-Git captures shell file mutations and restores them cleanly (including empty parent dir)', async () => {
  const dataDir = tempDir('hh-p3-data-');
  const workspace = tempDir('hh-p3-ws-');
  writeFileSync(join(workspace, 'existing.txt'), 'original\n');

  const manager = new CheckpointManager({ dataDir });
  const fakeShellRegistry: ToolRegistry = {
    list: () => [{ name: 'shell', description: 'shell', inputSchema: {}, requiresApproval: true }],
    async prepare(call, input) { return { call, input }; },
    async execute(_prepared) {
      // Simulate a shell script modifying existing.txt and creating nested/generated.txt
      writeFileSync(join(workspace, 'existing.txt'), 'mutated-by-shell\n');
      mkdirSync(join(workspace, 'nested', 'deep'), { recursive: true });
      writeFileSync(join(workspace, 'nested', 'deep', 'generated.txt'), 'created-by-shell\n');
      return { content: 'ok', isError: false };
    },
  };

  const wrapped = wrapToolsWithCheckpoints(fakeShellRegistry, manager, { sessionId: 'ses-shadow', cwd: workspace });
  const prepared = await wrapped.prepare({ id: 'tc-1', name: 'shell', argumentsJson: '{"command":"gen"}' }, { command: 'gen' });
  await wrapped.execute(prepared, { runId: 'run-1', sessionId: 'ses-shadow', toolCallId: 'tc-1', signal: new AbortController().signal });

  const stages = manager.listCheckpoints('ses-shadow', workspace);
  assert.equal(stages.length, 1);
  const paths = stages[0]!.files.map(f => f.relPath).sort();
  assert.deepEqual(paths, ['existing.txt', 'nested/deep/generated.txt']);

  // Restore stage -> existing.txt returns to original, generated.txt & empty nested/deep are deleted!
  const restored = manager.restore({
    sessionId: 'ses-shadow',
    cwd: workspace,
    checkpointId: stages[0]!.checkpointId,
    scope: 'stage',
  });
  assert.deepEqual([...restored.restored].sort(), ['existing.txt', 'nested/deep/generated.txt']);
  assert.equal(readFileSync(join(workspace, 'existing.txt'), 'utf8'), 'original\n');
  assert.equal(existsSync(join(workspace, 'nested', 'deep', 'generated.txt')), false);
  assert.equal(existsSync(join(workspace, 'nested')), false);

  manager.deleteSession('ses-shadow');
  assert.equal(manager.listCheckpoints('ses-shadow', workspace).length, 0);
  manager.close();
});

test('shadow checkpoints restore raw CJK and CRLF bytes without applying workspace Git attributes', () => {
  const dataDir = tempDir('hh-shadow-bytes-');
  const cwd = tempDir('hh-shadow-ws-');
  const sessionId = 'ses-raw';
  const attributes = '*.txt text eol=lf ident\n';
  const raw = Buffer.from('原始文本\r\n$Id: literal $\r\n');
  const path = join(cwd, '中文 file.txt');
  git(cwd, 'init');
  writeFileSync(path, raw);
  writeFileSync(join(cwd, '.gitattributes'), attributes);
  git(cwd, 'add', '--', '.gitattributes');
  const realIndex = readFileSync(join(cwd, '.git', 'index'));
  const manager = new CheckpointManager({ dataDir });
  try {
    const beforeTree = manager.captureShadowBefore(sessionId, cwd);
    assert.ok(beforeTree);
    writeFileSync(path, 'changed\n');
    manager.recordShadowAfter({ sessionId, cwd, runId: 'r', toolCallId: 'c', toolName: 'shell', beforeTree });
    const stage = manager.listCheckpoints(sessionId, cwd)[0]!;
    assert.deepEqual(stage.files.map(file => file.relPath), ['中文 file.txt']);
    manager.restore({ sessionId, cwd, checkpointId: stage.checkpointId, scope: 'stage' });
    assert.deepEqual(readFileSync(path), raw);
    assert.equal(readFileSync(join(cwd, '.gitattributes'), 'utf8'), attributes);
    assert.deepEqual(readFileSync(join(cwd, '.git', 'index')), realIndex);
  } finally { manager.close(); }
});

test('nested checkpoints keep a single identity and conflict hash across native and displayed paths after restart', () => {
  const dataDir = tempDir('hh-nested-data-');
  const cwd = tempDir('hh-nested-ws-');
  const native = join('子目录', 'test.txt');
  const displayed = '子目录/test.txt';
  const path = join(cwd, native);
  mkdirSync(join(cwd, '子目录'));
  writeFileSync(path, 'original');
  const sessionId = 'ses-nested';
  let manager = new CheckpointManager({ dataDir });
  try {
    const edit = (name: string, runId: string, text: string) => {
      const snapshots = manager.captureBefore({ cwd, paths: [name] });
      writeFileSync(path, text);
      manager.recordAfter({ sessionId, runId, toolCallId: text, toolName: 'edit', cwd, snapshots });
    };
    edit(native, 'run-1', 'first');
    manager.close();
    const db = new Database(join(dataDir, 'checkpoints.sqlite'), { readonly: true });
    try {
      for (const table of ['file_checkpoints', 'tracked_hashes']) {
        assert.deepEqual(db.prepare('SELECT rel_path FROM ' + table).pluck().all(), [native]);
      }
    } finally { db.close(); }
    manager = new CheckpointManager({ dataDir });
    edit(displayed, 'run-1', 'second');
    edit(native, 'run-2', 'third');
    const stage = manager.listCheckpoints(sessionId, cwd)[0]!;
    assert.deepEqual(stage.files.map(entry => entry.relPath), [displayed]);
    assert.equal(stage.files[0]!.externallyModified, false);
    const restore = (name: string) => manager.restore({
      sessionId, cwd, checkpointId: stage.checkpointId, scope: 'file', path: name,
    });
    writeFileSync(path, 'external');
    assert.throws(() => restore(native), { code: 'CHECKPOINT_CONFLICT' });
    assert.equal(readFileSync(path, 'utf8'), 'external');
    writeFileSync(path, 'third');
    assert.deepEqual(restore(displayed).restored, [displayed]);
    assert.equal(readFileSync(path, 'utf8'), 'original');
    assert.deepEqual(restore(native).restored, [displayed]);
  } finally {
    manager.close();
  }
});

test('Phase 3: Multi-stage restore rolls back later stages in one atomic stage restore', () => {
  const dataDir = tempDir('hh-p3-multi-data-');
  const workspace = tempDir('hh-p3-multi-ws-');
  writeFileSync(join(workspace, 'app.ts'), 'v0\n');

  const manager = new CheckpointManager({ dataDir });

  // Stage 1: app.ts v0 -> v1
  const s1 = manager.captureBefore({ cwd: workspace, paths: ['app.ts'] });
  writeFileSync(join(workspace, 'app.ts'), 'v1\n');
  manager.recordAfter({ sessionId: 'ses-m', runId: 'run-1', toolCallId: 'tc-1', toolName: 'write_file', snapshots: s1 });

  // Stage 2: app.ts v1 -> v2 and new.ts created
  const s2 = manager.captureBefore({ cwd: workspace, paths: ['app.ts', 'new.ts'] });
  writeFileSync(join(workspace, 'app.ts'), 'v2\n');
  writeFileSync(join(workspace, 'new.ts'), 'later\n');
  manager.recordAfter({ sessionId: 'ses-m', runId: 'run-2', toolCallId: 'tc-2', toolName: 'write_file', snapshots: s2 });

  const stages = manager.listCheckpoints('ses-m', workspace);
  assert.equal(stages.length, 2);

  // Restoring Stage 1 must roll back BOTH Stage 2 (deleting new.ts) AND Stage 1 (restoring app.ts to v0)!
  const res = manager.restore({
    sessionId: 'ses-m',
    cwd: workspace,
    checkpointId: stages[0]!.checkpointId,
    scope: 'stage',
  });
  assert.deepEqual([...res.restored].sort(), ['app.ts', 'new.ts']);
  assert.equal(readFileSync(join(workspace, 'app.ts'), 'utf8'), 'v0\n');
  assert.equal(existsSync(join(workspace, 'new.ts')), false);
  manager.close();
});

test('Phase 3: Conversation DAG rewind, branch listing, and worktree HTTP lifecycle', async () => {
  const dataDir = tempDir('hh-p3-http-data-');
  const workspace = tempDir('hh-p3-http-ws-');
  git(workspace, 'init', '-b', 'main');
  git(workspace, 'config', 'user.email', 'test@localhost');
  git(workspace, 'config', 'user.name', 'Test');
  writeFileSync(join(workspace, 'README.md'), '# hello\n');
  git(workspace, 'add', '.');
  git(workspace, 'commit', '-m', 'init');

  const opened = await openHarnessStore({ dataDir });
  const settings = new SettingsStore({ dataDir });
  const service = createHarnessService({
    store: opened.store,
    settings,
    dataDir,
    defaultWorkspace: workspace,
    demo: true,
    providerFactory: () => createDemoProvider(),
  });
  const app = createHttpServer({ service });

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { cwd: workspace, title: 'Main Branch' },
    });
    assert.equal(createRes.statusCode, 200);
    const root = createRes.json() as { sessionId: string };

    // Turn 1
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${root.sessionId}/messages`,
      payload: { requestId: 'req-1', text: 'hello' },
    });
    assert.equal(msgRes.statusCode, 200);
    // Wait until idle
    for (let i = 0; i < 40; i++) {
      const view = (await app.inject({ method: 'GET', url: `/api/sessions/${root.sessionId}` })).json() as { activity: { kind: string } };
      if (view.activity.kind === 'idle') break;
      await new Promise(r => setTimeout(r, 50));
    }

    // Rewind at messageCount=0 with a new prompt -> creates a sibling branch in the DAG!
    const rewindRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${root.sessionId}/rewind`,
      payload: { messageCount: 0, newPrompt: 'branch B prompt', title: 'Branch B' },
    });
    assert.equal(rewindRes.statusCode, 200);
    const rewound = rewindRes.json() as { session: { sessionId: string }; run?: { runId: string } };
    assert.ok(rewound.session.sessionId !== root.sessionId);
    assert.ok(rewound.run?.runId);

    for (let i = 0; i < 40; i++) {
      const view = (await app.inject({ method: 'GET', url: `/api/sessions/${rewound.session.sessionId}` })).json() as { activity: { kind: string } };
      if (view.activity.kind === 'idle') break;
      await new Promise(r => setTimeout(r, 50));
    }

    // List branches from Branch B -> should return both Root and Branch B with lineage metadata
    const branchesRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${rewound.session.sessionId}/branches`,
    });
    assert.equal(branchesRes.statusCode, 200);
    const { branches } = branchesRes.json() as { branches: Array<{ sessionId: string; parentSessionId: string | null; isCurrent: boolean }> };
    assert.equal(branches.length, 2);
    const bNode = branches.find(b => b.sessionId === rewound.session.sessionId);
    assert.equal(bNode?.parentSessionId, root.sessionId);
    assert.equal(bNode?.isCurrent, true);

    // Fork into a managed worktree & verify GET /api/worktrees, /diff, DELETE /api/worktrees/:id
    const wtForkRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${root.sessionId}/fork`,
      payload: { title: 'WT Fork', worktree: true },
    });
    assert.equal(wtForkRes.statusCode, 200);
    const wtSession = wtForkRes.json() as { sessionId: string; cwd: string };

    const listWtRes = await app.inject({ method: 'GET', url: '/api/worktrees' });
    assert.equal(listWtRes.statusCode, 200);
    const { worktrees } = listWtRes.json() as { worktrees: Array<{ record: { id: string; branch: string; path: string }; dirty: boolean }> };
    assert.equal(worktrees.length, 1);
    assert.match(worktrees[0]!.record.branch, /^helm\//);
    assert.equal(worktrees[0]!.dirty, false);

    writeFileSync(join(wtSession.cwd, 'README.md'), '# edited in worktree\n');
    const diffWtRes = await app.inject({ method: 'GET', url: `/api/worktrees/${worktrees[0]!.record.id}/diff` });
    assert.equal(diffWtRes.statusCode, 200);
    assert.match((diffWtRes.json() as { diff: string }).diff, /\+# edited in worktree/);

    const delWtRes = await app.inject({
      method: 'DELETE',
      url: `/api/worktrees/${worktrees[0]!.record.id}?force=true&deleteBranch=true`,
    });
    assert.equal(delWtRes.statusCode, 200);
    const afterList = (await app.inject({ method: 'GET', url: '/api/worktrees' })).json() as { worktrees: unknown[] };
    assert.equal(afterList.worktrees.length, 0);
  } finally {
    await app.close();
    await service.close();
    opened.close();
  }
});

test('Phase 3: Review supports unborn HEAD git repo and excludes lockfiles from inline diff', async () => {
  const repo = tempDir('hh-p3-unborn-');
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, 'index.ts'), 'export const x = 1;\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(repo, 'add', 'index.ts', 'pnpm-lock.yaml');

  const snapshot = await collectReview({ cwd: repo, target: { kind: 'uncommitted' } });
  assert.equal(snapshot.headCommit, '(unborn)');
  assert.deepEqual(snapshot.files, ['index.ts']);
  assert.equal(snapshot.diff.includes('lockfileVersion'), false);
});

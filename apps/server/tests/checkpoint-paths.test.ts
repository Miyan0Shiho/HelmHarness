import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CheckpointManager } from '../src/checkpoints/index.ts';
import { hostGit } from '../src/execution/host-process.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

function fixture() {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new CheckpointManager({ dataDir });
  const scope = { sessionId: 'session', cwd };
  const call = { ...scope, runId: 'run', toolCallId: 'call', toolName: 'shell' };
  const target = join(cwd, 'original');
  const alias = join(cwd, 'alias');
  mkdirSync(target);
  writeFileSync(join(target, 'file.txt'), 'unchanged');
  return { manager, scope, call, target, alias, dataDir };
}

test('private shadow objects exclude protected roots, the service store, environment files and linked directories', () => {
  const { workspace: cwd, protectedDir: external } = createTestWorkspace();
  const dataDir = join(cwd, '.service');
  const privateDir = join(cwd, 'nested', 'literal[abc]');
  mkdirSync(privateDir, { recursive: true });
  const manager = new CheckpointManager({ dataDir, protectedPaths: [privateDir] });
  const gitDir = join(dataDir, 'checkpoints', 'shadow', 'test.git');
  const git = (args: string[], input?: string) => execFileSync(hostGit, ['--git-dir', gitDir, ...args], {
    cwd, encoding: 'utf8', input, windowsHide: true,
  });
  try {
    const marker = 'synthetic private marker';
    for (const path of [
      join(cwd, '.env.fake'),
      join(cwd, 'nested', '.env'),
      join(privateDir, 'private.txt'),
      join(dataDir, 'internal.txt'),
      join(external, 'outside.txt'),
    ]) writeFileSync(path, marker);
    symlinkSync(external, join(cwd, 'alias'), 'junction');
    writeFileSync(join(cwd, '.env.example'), 'example');
    writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n.helmharness/\n.service/\n.env*\n!.env.example\n!nested/.env\n/generated/\n/生成/\n');
    for (const name of ['node_modules', '.helmharness', 'generated', '生成']) {
      mkdirSync(join(cwd, name));
      writeFileSync(join(cwd, name, 'marker'), marker);
    }
    mkdirSync(join(cwd, 'nested', 'generated'));
    writeFileSync(join(cwd, 'nested', 'generated', 'public.txt'), 'public');
    writeFileSync(join(cwd, 'nested', 'visible.txt'), 'visible');
    writeFileSync(join(cwd, 'nested', 'literala'), 'also visible');
    const before = manager.captureShadowBefore('test', cwd);
    assert.ok(before);
    const files = git(['ls-tree', '--name-only', '-r', '-z', before.sha]).split('\0').filter(Boolean);
    assert.deepEqual(files, ['.env.example', '.gitignore', 'nested/generated/public.txt', 'nested/literala', 'nested/visible.txt']);
    const markerId = git(['hash-object', '--stdin'], marker).trim();
    const objects = git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).trim().split(/\s+/u);
    assert.equal(objects.includes(markerId), false);
  } finally { manager.close(); }
});

test('an ignored directory stays protected when root rules change, including across the next call', () => {
  const { manager, scope, call } = fixture();
  const ignore = join(scope.cwd, '.gitignore');
  const old = join(scope.cwd, 'original', 'file.txt');
  try {
    writeFileSync(ignore, '/original/\n');
    const beforeTree = manager.captureShadowBefore(scope.sessionId, scope.cwd);
    assert.ok(beforeTree);
    assert.equal(manager.captureShadowBefore(scope.sessionId, scope.cwd)?.sha, beforeTree.sha);
    writeFileSync(ignore, '# track everything now\n');
    assert.equal(manager.recordShadowAfter({ ...call, beforeTree }), false);
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    assert.deepEqual(stage.files.map(f => f.relPath), ['.gitignore']);
    const next = manager.captureShadowBefore(scope.sessionId, scope.cwd);
    assert.ok(next);
    writeFileSync(old, 'tracked');
    assert.equal(manager.recordShadowAfter({ ...call, toolCallId: 'next', beforeTree: next }), true);
    manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage' });
    assert.equal(readFileSync(old, 'utf8'), 'unchanged');
    assert.equal(readFileSync(ignore, 'utf8'), '/original/\n');
  } finally { manager.close(); }
});

test('a narrower policy after restart rebuilds only the private index and stops capturing the protected path', () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const selected = join(cwd, 'hidden');
  mkdirSync(selected);
  writeFileSync(join(selected, 'internal.txt'), 'previously permitted');
  writeFileSync(join(cwd, 'public.txt'), 'visible');
  const initial = new CheckpointManager({ dataDir });
  try {
    const before = initial.captureShadowBefore('test', cwd);
    assert.ok(before);
  } finally { initial.close(); }
  const guarded = new CheckpointManager({ dataDir, protectedPaths: [selected] });
  try {
    const current = guarded.captureShadowBefore('test', cwd);
    assert.ok(current);
    const gitDir = join(dataDir, 'checkpoints', 'shadow', 'test.git');
    const visible = execFileSync(hostGit, ['--git-dir', gitDir, 'ls-tree', '--name-only', '-r', '-z', current.sha],
      { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(visible, 'public.txt\0');
    assert.equal(readFileSync(join(selected, 'internal.txt'), 'utf8'), 'previously permitted');
  } finally { guarded.close(); }
});

test('loosening ignore rules cannot turn a previously ignored file into a restorable addition', () => {
  const { manager, scope, call } = fixture();
  const ignore = join(scope.cwd, '.gitignore');
  const ignored = join(scope.cwd, 'original', 'ignored.log');
  const created = join(scope.cwd, 'original', 'created.txt');
  try {
    writeFileSync(ignore, '*.log\n');
    writeFileSync(ignored, 'pre-existing');
    const beforeTree = manager.captureShadowBefore(scope.sessionId, scope.cwd);
    assert.ok(beforeTree);
    unlinkSync(ignore);
    writeFileSync(created, 'genuinely new');
    assert.equal(manager.recordShadowAfter({ ...call, beforeTree }), false);
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    assert.deepEqual(stage.files.map(f => f.relPath).sort(), ['.gitignore', 'original/created.txt']);
    manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage', force: true });
    assert.equal(readFileSync(ignored, 'utf8'), 'pre-existing');
    assert.equal(readFileSync(ignore, 'utf8'), '*.log\n');
    assert.equal(existsSync(created), false);
  } finally { manager.close(); }
});

test('a shadow addition through a link must never authorize removal of the original file', () => {
  const { manager, scope, call, target, alias } = fixture();
  const plain = join(scope.cwd, 'empty.txt');
  try {
    const beforeTree = manager.captureShadowBefore(scope.sessionId, scope.cwd);
    assert.ok(beforeTree);
    symlinkSync(target, alias, 'junction');
    writeFileSync(plain, '');
    assert.equal(manager.recordShadowAfter({ ...call, beforeTree }), false);
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    assert.deepEqual(stage.files.map(file => file.relPath), ['empty.txt']);
    const result = manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage', force: true });
    assert.deepEqual(result.restored, ['empty.txt']);
    assert.equal(existsSync(plain), false);
    assert.equal(readFileSync(join(target, 'file.txt'), 'utf8'), 'unchanged');
    assert.equal(readFileSync(join(alias, 'file.txt'), 'utf8'), 'unchanged');
  } finally { manager.close(); }
});

test('restore refuses a replaced ancestor even for identical bytes and force, before modifying other files', () => {
  const { manager, scope, call, target, alias } = fixture();
  const first = join(scope.cwd, 'a.txt');
  try {
    const snapshots = manager.captureBefore({ cwd: scope.cwd, paths: ['a.txt', 'alias/file.txt'] });
    writeFileSync(first, 'keep');
    mkdirSync(alias);
    writeFileSync(join(alias, 'file.txt'), 'unchanged');
    manager.recordAfter({ ...call, toolName: 'write_file', snapshots });
    renameSync(alias, join(scope.cwd, 'moved'));
    symlinkSync(target, alias, 'junction');
    const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
    const changed = stage.files.find(f => f.relPath === 'alias/file.txt');
    assert.equal(changed?.externallyModified, true);
    assert.equal(changed?.currentSha256, null);
    for (const force of [false, true]) {
      assert.throws(() => manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage', force }),
        { code: 'CHECKPOINT_CONFLICT' });
      assert.equal(readFileSync(first, 'utf8'), 'keep');
      assert.equal(readFileSync(join(target, 'file.txt'), 'utf8'), 'unchanged');
      assert.equal(readFileSync(join(scope.cwd, 'moved', 'file.txt'), 'utf8'), 'unchanged');
    }
  } finally { manager.close(); }
});

for (const source of ['direct', 'shadow'] as const) {
  test(source + ' rollback removes only newly created empty directories and keeps existing empty ancestors', () => {
    const { manager, scope, call } = fixture();
    const existing = join(scope.cwd, 'parent', 'empty');
    mkdirSync(existing, { recursive: true });
    const paths = ['parent/empty/new/a.txt', 'parent/empty/new/b.txt', 'other/add.txt'];
    try {
      const beforeTree = source === 'shadow' ? manager.captureShadowBefore(scope.sessionId, scope.cwd) : null;
      const snapshots = source === 'direct' ? manager.captureBefore({ cwd: scope.cwd, paths }) : [];
      mkdirSync(join(existing, 'new'));
      mkdirSync(join(scope.cwd, 'other'));
      for (const path of paths) writeFileSync(join(scope.cwd, path), 'created');
      if (source === 'shadow') {
        assert.ok(beforeTree);
        assert.equal(manager.recordShadowAfter({ ...call, beforeTree }), true);
      } else {
        manager.recordAfter({ ...call, toolName: 'write_file', snapshots });
      }
      writeFileSync(join(scope.cwd, 'other', 'user.txt'), 'keep');
      const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
      const result = manager.restore({ ...scope, checkpointId: stage.checkpointId, scope: 'stage' });
      assert.deepEqual([...result.restored].sort(), [...paths].sort());
      assert.equal(existsSync(join(existing, 'new')), false);
      assert.equal(existsSync(existing), true);
      assert.equal(readFileSync(join(scope.cwd, 'other', 'user.txt'), 'utf8'), 'keep');
    } finally { manager.close(); }
  });
}

for (const mode of ['replaced', 'replaced-empty', 'reopened'] as const) {
  test(mode + ' parent without matching creation evidence stays in place during file rollback', () => {
    const fixtureData = fixture();
    const { scope, call, dataDir } = fixtureData;
    let manager = fixtureData.manager;
    const parent = join(scope.cwd, 'created');
    const file = join(parent, 'child.txt');
    try {
      const snapshots = manager.captureBefore({ cwd: scope.cwd, paths: ['created/child.txt'] });
      mkdirSync(parent);
      writeFileSync(file, 'created');
      manager.recordAfter({ ...call, toolName: 'write_file', snapshots });
      if (mode !== 'reopened') {
        renameSync(parent, join(scope.cwd, 'old'));
        mkdirSync(parent);
        if (mode === 'replaced') writeFileSync(file, 'created');
      } else {
        manager.close();
        manager = new CheckpointManager({ dataDir });
      }
      const stage = manager.listCheckpoints(scope.sessionId, scope.cwd)[0]!;
      const request = { ...scope, checkpointId: stage.checkpointId, scope: 'file' as const, path: 'created/child.txt' };
      if (mode !== 'reopened') {
        assert.equal(stage.files[0]?.externallyModified, true);
        for (const force of [false, true]) {
          assert.throws(() => manager.restore({ ...request, force }), { code: 'CHECKPOINT_CONFLICT' });
        }
        if (mode === 'replaced') assert.equal(readFileSync(file, 'utf8'), 'created');
        else assert.equal(existsSync(file), false);
        assert.equal(readFileSync(join(scope.cwd, 'old', 'child.txt'), 'utf8'), 'created');
      } else {
        assert.deepEqual(manager.restore(request).restored, ['created/child.txt']);
        assert.equal(existsSync(file), false);
      }
      assert.equal(existsSync(parent), true);
    } finally { manager.close(); }
  });
}

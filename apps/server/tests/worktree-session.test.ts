import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { ManagedWorktrees } from '../src/workflows/index.ts';

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hh-wt-session-'));
  const cwd = join(root, 'source'), dataDir = join(root, 'data');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@localhost');
  git('config', 'user.name', 'Test');
  mkdirSync(join(cwd, 'sub'));
  writeFileSync(join(cwd, 'sub', 'source.txt'), 'committed\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store, dataDir, defaultWorkspace: cwd, settings: new SettingsStore({ dataDir, environment: {} }),
    providerFactory: () => { throw new Error('unexpected provider call'); },
  });
  t.after(async () => {
    await service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const parent = await service.createSession({});
  const owner = await service.forkSession({ sessionId: parent.sessionId, worktree: true });
  return { service, owner, store: db.store, cwd };
}

test('session cleanup keeps the checkout until the last session at its root is removed', async t => {
  const { service, owner } = await setup(t);
  const child = await service.forkSession({ sessionId: owner.sessionId });
  assert.equal(child.cwd, owner.cwd);
  await service.deleteSession({ sessionId: owner.sessionId });
  assert.ok(existsSync(child.cwd), 'checkout has a second owner');
  assert.equal((await service.listWorktrees()).length, 1);
  await service.deleteSession({ sessionId: child.sessionId });
  assert.equal(existsSync(child.cwd), false);
  assert.deepEqual(await service.listWorktrees(), []);
});

test('a nested workspace outside the first session page also keeps a managed checkout alive', async t => {
  const { service, owner, store, cwd } = await setup(t);
  const sub = await service.createSession({ cwd: join(owner.cwd, 'sub') });
  for (let i = 0; i < 205; i++) await store.createSession({ cwd, sessionId: 'padding-' + i });
  await service.deleteSession({ sessionId: owner.sessionId });
  assert.ok(existsSync(join(sub.cwd, 'source.txt')));
  assert.equal((await service.listWorktrees()).length, 1);
});

test('automatic removal fences concurrent workspace adoption and releases on failure', async t => {
  const { service, owner } = await setup(t);
  let onStart!: () => void, onRelease!: () => void;
  const started = new Promise<void>(resolve => { onStart = resolve; });
  const release = new Promise<void>(resolve => { onRelease = resolve; });
  t.mock.method(ManagedWorktrees.prototype, 'remove', async () => {
    onStart();
    await release;
    throw new Error('simulated busy checkout');
  });
  const deletion = service.deleteSession({ sessionId: owner.sessionId });
  await Promise.race([started, deletion.then(() => assert.fail('checkout removal was not attempted'))]);
  try {
    await assert.rejects(service.createSession({ cwd: join(owner.cwd, 'sub') }), { code: 'WORKTREE_REMOVING' });
  } finally {
    onRelease();
    await deletion;
  }
  assert.equal((await service.createSession({ cwd: owner.cwd })).cwd, owner.cwd);
});

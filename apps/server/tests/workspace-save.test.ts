import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { GlobalEventBus } from '../src/event-stream.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { competeAtPublication } from './concurrent-create.ts';
import { windowsDacl } from './file-permissions.ts';

const version = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function setup() {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'helm-save-'));
  const dataDir = join(root, 'data');
  const dir = join(root, 'workspace');
  mkdirSync(dir);
  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    store: db.store, settings: new SettingsStore({ dataDir, environment: {} }), defaultWorkspace: dir, dataDir,
    demo: true, providerFactory: () => { throw new Error('Workspace edits never need a model.'); },
  });
  const globalBus = new GlobalEventBus();
  const app = createHttpServer({ service, globalBus });
  const first = await service.createSession({});
  const second = await service.createSession({});
  const changes: string[] = [];
  const unsubscribe = globalBus.subscribe(raw => {
    const event = JSON.parse(raw);
    if (event.type === 'workspace.changed') changes.push(event.sessionId);
  });
  const api = (sessionId: string) => '/api/sessions/' + sessionId + '/workspace/file';
  const get = (path: string, extra = '') =>
    app.inject({ url: api(first.sessionId) + '?path=' + encodeURIComponent(path) + extra });
  const put = (path: string, content: string, expectedVersion?: string, sessionId = first.sessionId) =>
    app.inject({ method: 'PUT', url: api(sessionId), payload: { path, content, expectedVersion } });
  return { get, put, first, second, dir, changes, async close() {
    unsubscribe();
    await app.close();
    await service.close();
    db.close();
    if (dirname(root) === parent && realpathSync(root) === root) {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  } };
}

test('a user creation after the final stat conflicts with a new workspace save without firing change events', async t => {
  const f = await setup();
  try {
    const target = join(f.dir, 'new.txt');
    const result = await competeAtPublication(t, target, () => f.put('new.txt', 'agent'));
    assert.equal(readFileSync(target, 'utf8'), 'concurrent save');
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, 'WORKSPACE_FILE_CONFLICT');
    assert.deepEqual(f.changes, []);
    assert.deepEqual(readdirSync(f.dir), ['new.txt']);
    // A later unconditional request to an existing file keeps the legacy overwrite contract.
    assert.equal((await f.put('new.txt', 'explicit replacement')).statusCode, 200);
    assert.equal(readFileSync(target, 'utf8'), 'explicit replacement');
    assert.deepEqual(f.changes, [f.first.sessionId]);
  } finally { await f.close(); }
});

test('conditional save checks the exact preview bytes, preserves mode and reports only committed changes', async () => {
  const f = await setup();
  try {
    const path = '中文 file.txt';
    const full = join(f.dir, path);
    const first = '\uFEFF第一行\r\n第二行\r\n';
    writeFileSync(full, first, { mode: 0o700 });
    const mode = statSync(full).mode & 0o777;
    const dacl = process.platform === 'win32' ? windowsDacl(full) : null;
    const preview = (await f.get(path)).json();
    assert.equal(preview.content, first);
    assert.equal(preview.version, version(readFileSync(full)));
    assert.equal(preview.sizeBytes, Buffer.byteLength(first));
    const second = first.replace('二', '三');
    writeFileSync(full, second);
    const stale = await f.put(path, 'stale', preview.version);
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'WORKSPACE_FILE_CONFLICT');
    assert.deepEqual(f.changes, []);
    assert.equal(readFileSync(full, 'utf8'), second);
    assert.deepEqual(readdirSync(f.dir), [path]);

    const saved = await f.put(path, first, version(second));
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().sizeBytes, Buffer.byteLength(first));
    assert.equal(readFileSync(full, 'utf8'), first);
    assert.equal(statSync(full).mode & 0o777, mode);
    if (dacl !== null) assert.ok(windowsDacl(full) === dacl, 'conditional save preserves the original DACL');
    assert.deepEqual(f.changes, [f.first.sessionId]);
    assert.deepEqual(readdirSync(f.dir), [path]);
  } finally { await f.close(); }
});

test('two sessions editing one file from the same preview have at most one winner', async () => {
  const f = await setup();
  try {
    const path = 'shared.txt';
    writeFileSync(join(f.dir, path), '');
    const original = (await f.get(path)).json();
    assert.equal(original.version, version(''));
    const results = await Promise.all([
      f.put(path, 'one', original.version), f.put(path, 'two', original.version, f.second.sessionId),
    ]);
    assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 409]);
    const firstWon = results[0].statusCode === 200;
    assert.equal(readFileSync(join(f.dir, path), 'utf8'), firstWon ? 'one' : 'two');
    assert.deepEqual(f.changes, [firstWon ? f.first.sessionId : f.second.sessionId]);
    assert.deepEqual(readdirSync(f.dir), [path]);
  } finally { await f.close(); }
});

test('conditional save cannot recreate a deleted file, overwrite a directory, bypass protection or accept malformed versions', async () => {
  const f = await setup();
  try {
    const path = 'change.txt';
    const full = join(f.dir, path);
    writeFileSync(full, 'before');
    const previous = version('before');
    assert.equal((await f.put(path, 'bad', 'bogus')).statusCode, 400);
    assert.equal((await f.put('.env', 'blocked', previous)).statusCode, 403);
    assert.equal((await f.put('../other', 'blocked', previous)).statusCode, 403);
    assert.equal((await f.put('missing/file.txt', 'gone', previous)).statusCode, 409);
    assert.ok(!existsSync(join(f.dir, 'missing')));
    assert.equal(readFileSync(full, 'utf8'), 'before');
    unlinkSync(full);
    assert.equal((await f.put(path, 'gone', previous)).statusCode, 409);
    assert.ok(!existsSync(full));
    mkdirSync(full);
    assert.equal((await f.put(path, 'folder', previous)).statusCode, 409);
    assert.ok(statSync(full).isDirectory());
    assert.deepEqual(f.changes, []);
    assert.equal((await f.put('new/file.txt', 'created')).statusCode, 200);
    assert.equal(readFileSync(join(f.dir, 'new/file.txt'), 'utf8'), 'created');
  } finally { await f.close(); }
});

test('redirecting a previewed directory to a same-content file cannot redirect its conditional save', async () => {
  const f = await setup();
  try {
    const previous = join(f.dir, 'original');
    const other = join(f.dir, 'other');
    for (const dir of [previous, other]) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'same.txt'), 'same');
    }
    const preview = (await f.get('original/same.txt')).json();
    renameSync(previous, join(f.dir, 'old'));
    symlinkSync(other, previous, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await f.put(preview.relPath, 'unexpected', preview.version)).statusCode, 409);
    assert.equal(readFileSync(join(other, 'same.txt'), 'utf8'), 'same');
    assert.deepEqual(f.changes, []);
  } finally { await f.close(); }
});

test('only complete round-trippable UTF-8 text previews are editable, including at byte boundaries', async () => {
  const f = await setup();
  try {
    const plain = 'a'.repeat(1023) + '中';
    writeFileSync(join(f.dir, 'split.txt'), plain);
    const truncated = (await f.get('split.txt', '&maxBytes=1024')).json();
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.version, undefined);
    assert.equal((await f.get('split.txt', '&maxBytes=1026')).json().version, version(plain));
    for (const [name, data] of [
      ['invalid.txt', Buffer.from([0xc3, 0x28])],
      ['late-nul.txt', Buffer.from('a'.repeat(10_000) + '\0')],
      ['image.png', Buffer.from('fixture image')],
    ] as const) {
      writeFileSync(join(f.dir, name), data);
      const preview = (await f.get(name)).json();
      assert.equal(preview.version, undefined);
      assert.notEqual(preview.kind, 'text');
    }
    assert.equal((await f.put('split.txt', 'bad\0value', version(plain))).statusCode, 400);
    assert.equal((await f.put('split.txt', '\uD800', version(plain))).statusCode, 400);
    assert.equal((await f.put('split.txt', '中'.repeat(700_000), version(plain))).statusCode, 400);
    assert.equal(readFileSync(join(f.dir, 'split.txt'), 'utf8'), plain);
    assert.deepEqual(f.changes, []);
  } finally { await f.close(); }
});

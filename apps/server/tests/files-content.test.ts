import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { afterEach, test } from 'node:test';
import { FileArtifactManager } from '../src/files/index.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('registered references must still belong to the current workspace and pass current protected roots', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const original = join(cwd, 'report.txt');
  writeFileSync(original, 'original');
  const sessionId = 's1';
  let manager = new FileArtifactManager({ dataDir });
  try {
    const [record] = await manager.uploadFiles({ sessionId, cwd, items: [{ kind: 'workspace_ref', path: 'report.txt' }] });
    assert.ok(record);
    const { fileId } = record;
    writeFileSync(original, 'edited in place');
    assert.equal((await buffer(manager.openFileContent(cwd, record).stream)).toString(), 'edited in place');
    assert.throws(() => manager.resolveReadableTarget({ sessionId, cwd: root, fileId }), { code: 'PATH_FORBIDDEN' });

    // The already-authorized descriptor must survive replacement between
    // request handling and asynchronous stream consumption.
    const opened = manager.openFileContent(cwd, record);
    renameSync(original, join(cwd, 'earlier.txt'));
    writeFileSync(original, 'later');
    assert.equal((await buffer(opened.stream)).toString(), 'edited in place');
    assert.equal((await buffer(manager.openFileContent(cwd, record).stream)).toString(), 'later');
    manager.close();
    manager = new FileArtifactManager({ dataDir, protectedPaths: [original] });
    assert.throws(() => manager.resolveReadableTarget({ sessionId, cwd, fileId }), { code: 'PATH_FORBIDDEN' });
    await assert.rejects(manager.inspectDocument({ sessionId, cwd, fileId }), { code: 'PATH_FORBIDDEN' });
    await assert.rejects(manager.readDocument({ sessionId, cwd, fileId }), { code: 'PATH_FORBIDDEN' });
  } finally {
    manager.close();
  }
});

test('session downloads, PDF previews and model attachments reject links substituted after registration', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const image = join(cwd, 'image.png');
  const pdf = join(cwd, 'example.pdf');
  const outside = join(root, 'outside.txt');
  writeFileSync(image, 'original image');
  writeFileSync(pdf, '%PDF-1.7');
  writeFileSync(outside, 'must stay outside');
  const db = await openHarnessStore({ dataDir });
  let dispatched = 0;
  const service = createHarnessService({
    store: db.store,
    dataDir,
    defaultWorkspace: cwd,
    settings: new SettingsStore({ dataDir, environment: {} }),
    providerFactory: () => ({
      id: 'controlled',
      async *stream() {
        dispatched++;
        throw new Error('attachment validation should precede provider dispatch');
      },
    }),
  });
  const app = createHttpServer({ service });
  try {
    const { sessionId } = await service.createSession({ cwd });
    const [record] = await service.files.uploadFiles({ sessionId, cwd, items: [{ kind: 'workspace_ref', path: 'image.png' }] });
    assert.ok(record);
    const artifact = await service.files.registerArtifact({ sessionId, cwd, path: 'example.pdf', renderPreview: false });
    const get = (suffix: string) => app.inject({
      method: 'GET',
      url: '/api/sessions/' + sessionId + '/' + suffix,
      headers: { host: '127.0.0.1:4317' },
    });
    const content = 'files/' + record.fileId + '/content';
    const published = 'artifacts/' + artifact.artifactId;
    assert.equal((await get(content)).body, 'original image');
    assert.equal((await get(published + '/download')).body, '%PDF-1.7');
    assert.equal((await get(published + '/preview/pdf')).body, '%PDF-1.7');
    for (const file of [image, pdf]) {
      unlinkSync(file);
      symlinkSync(outside, file);
    }
    for (const url of [content, published + '/download', published + '/preview', published + '/preview/pdf']) {
      const response = await get(url);
      assert.equal(response.statusCode, 403, url);
      assert.equal(response.json().error.code, 'PATH_FORBIDDEN');
      assert.ok(!response.body.includes('must stay outside'));
    }
    await assert.rejects(service.submit({ sessionId, requestId: 'attachment', text: 'describe', attachments: [record.fileId] }),
      { code: 'PATH_FORBIDDEN' });
    assert.equal(dispatched, 0);
  } finally {
    await app.close();
    await service.close();
    db.close();
  }
});

test('managed file paths reject aliases, substituted directories, hard links and traversal', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  const sessionId = 's1';
  const item = { kind: 'paste', name: 'note.txt', dataBase64: Buffer.from('real').toString('base64') } as const;
  try {
    await assert.rejects(manager.uploadFiles({ sessionId: '..', cwd, items: [item] }), { code: 'PATH_FORBIDDEN' });
    const [record] = await manager.uploadFiles({ sessionId, cwd, items: [item] });
    assert.ok(record);
    assert.equal((await manager.readAttachment(cwd, record, 4))?.toString(), 'real');
    assert.equal(await manager.readAttachment(cwd, record, 3), null);
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'other');
    linkSync(outside, join(cwd, 'linked.txt'));
    await assert.rejects(manager.registerArtifact({ sessionId, cwd, path: 'linked.txt' }), { code: 'PATH_FORBIDDEN' });
    assert.throws(() => manager.resolveWritableTarget(cwd, 'linked.txt'), { code: 'PATH_FORBIDDEN' });
    assert.throws(() => manager.openFileContent(cwd, { ...record, storedPath: outside }), { code: 'PATH_FORBIDDEN' });
    const dir = join(dataDir, 'uploads', sessionId);
    const moved = join(root, 'moved');
    renameSync(dir, moved);
    symlinkSync(moved, dir, 'junction');
    assert.throws(() => manager.openFileContent(cwd, record), { code: 'PATH_FORBIDDEN' });
    await assert.rejects(manager.uploadFiles({ sessionId, cwd, items: [item] }), { code: 'PATH_FORBIDDEN' });
    assert.equal(readFileSync(record.storedPath, 'utf8'), 'real');
  } finally {
    manager.close();
  }
});

test('a preview page must be an ordinary file inside its own artifact directory', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  try {
    writeFileSync(join(cwd, 'sample.txt'), 'report');
    const record = await manager.registerArtifact({ sessionId: 's', cwd, path: 'sample.txt' });
    const dir = join(dataDir, 'artifacts', 'files', record.artifactId);
    mkdirSync(dir);
    const page = join(dir, 'page-1.png');
    const outside = join(root, 'outside.png');
    writeFileSync(page, 'preview');
    writeFileSync(outside, 'other');
    const preview = { ...record, previewPages: [page] };
    assert.equal((await buffer(manager.openArtifactContent(cwd, preview, 1).stream)).toString(), 'preview');
    assert.throws(() => manager.openArtifactContent(cwd, { ...record, previewPages: [outside] }, 1), { code: 'PATH_FORBIDDEN' });
    unlinkSync(page);
    symlinkSync(outside, page);
    assert.throws(() => manager.openArtifactContent(cwd, preview, 1), { code: 'PATH_FORBIDDEN' });
  } finally {
    manager.close();
  }
});

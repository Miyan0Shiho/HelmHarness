import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { afterEach, test } from 'node:test';
import { createFileTools, FileArtifactManager } from '../src/files/index.ts';
import { publicDocument } from '../src/files/public.ts';
import { createHttpServer } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import { blankPdf } from './pdf-fixture.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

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

test('session downloads and previews reject stale versions, and attachments reject substituted links', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const image = join(cwd, 'image.png');
  const pdf = join(cwd, 'example.pdf');
  const outside = join(root, 'outside.txt');
  writeFileSync(image, 'original image');
  writeFileSync(pdf, blankPdf());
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
    const files = (await get('files')).json().files;
    const artifacts = (await get('artifacts')).json().artifacts;
    assert.equal(files[0].storedPath, undefined);
    assert.equal(files[0].workspaceRelPath, 'image.png');
    assert.equal(artifacts[0].filePath, undefined);
    assert.equal(artifacts[0].workspaceRelPath, 'example.pdf');
    assert.equal(artifacts[0].previewPdfPath, '/api/sessions/' + sessionId + '/' + published + '/preview/pdf');
    assert.equal((await get(published + '/preview')).json().pdfUrl, artifacts[0].previewPdfPath);
    const post = (path: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: '/api/sessions/' + sessionId + '/' + path, payload,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json' },
    });
    const attached = await post('files', { items: [{ kind: 'workspace_ref', path: 'image.png' }] });
    assert.equal(attached.statusCode, 200);
    assert.deepEqual(Object.keys(attached.json().files[0]).sort(), Object.keys(files[0]).sort());
    const created = await post('artifacts', { path: 'example.pdf', renderPreview: false });
    assert.equal(created.statusCode, 200);
    assert.deepEqual(Object.keys(created.json().artifact).sort(), Object.keys(artifacts[0]).sort());
    writeFileSync(join(cwd, 'placeholder.pdf'), 'agent placeholder');
    const invalid = await post('artifacts', { path: 'placeholder.pdf' });
    assert.equal(invalid.statusCode, 422);
    assert.equal(invalid.json().error.code, 'FILE_CORRUPTED');
    assert.equal((await get('artifacts')).json().artifacts.length, 2);
    assert.equal((await get(content)).body, 'original image');
    assert.equal((await get(published + '/download')).body, blankPdf());
    assert.equal((await get(published + '/preview/pdf')).body, blankPdf());
    for (const value of [blankPdf('1.6'), 'a later unrelated save']) {
      writeFileSync(pdf, value);
      for (const route of ['/download', '/preview/pdf']) {
        const response = await get(published + route);
        assert.equal(response.statusCode, 409, route);
        assert.equal(response.json().error.code, 'FILE_CHANGED');
        assert.equal(response.headers['content-disposition'], undefined);
        assert.ok(!response.body.includes(value));
      }
      const view = (await get(published + '/preview')).json();
      assert.equal(view.hasPdf, false);
      assert.equal(view.pdfUrl, null);
    }
    // Restoring precisely the registered bytes makes that artifact valid again.
    writeFileSync(pdf, blankPdf());
    assert.equal((await get(published + '/download')).body, blankPdf());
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

test('an in-place save between verification and streaming never becomes a previous artifact', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  const sessionId = 's1';
  const path = 'deliverable.bin';
  const target = join(cwd, path);
  try {
    const original = Buffer.alloc(2 * 1024 * 1024 + 17, 0x74);
    writeFileSync(target, original);
    const artifact = await manager.registerArtifact({ sessionId, cwd, path, renderPreview: false });
    const normal = await manager.openArtifactContent(cwd, artifact, 'download');
    assert.deepEqual(await buffer(normal.stream), original);
    const tail = await manager.openArtifactContent(cwd, artifact, 'download');
    const newer = Buffer.from(original);
    newer[newer.length - 1] = 0x6e;
    writeFileSync(target, newer);
    const sent: Buffer[] = [];
    await assert.rejects(async () => {
      for await (const chunk of tail.stream) sent.push(chunk);
    }, { code: 'FILE_CHANGED' });
    const prefix = Buffer.concat(sent);
    assert.ok(prefix.length < original.length);
    assert.deepEqual(prefix, original.subarray(0, prefix.length));
    writeFileSync(target, original);
    const pending = await manager.openArtifactContent(cwd, artifact, 'download');
    writeFileSync(target, Buffer.alloc(original.length, 0x6e));
    await assert.rejects(buffer(pending.stream), { code: 'FILE_CHANGED' });
    const current = await manager.registerArtifact({ sessionId, cwd, path, renderPreview: false });
    assert.notEqual(current.sha256, artifact.sha256);
    const replacement = await manager.openArtifactContent(cwd, current, 'download');
    assert.equal((await buffer(replacement.stream))[0], 0x6e);
    for (const bytes of [Buffer.alloc(0), Buffer.from('current'), Buffer.alloc(1024 * 1024, 1)]) {
      writeFileSync(target, bytes);
      const small = await manager.registerArtifact({ sessionId, cwd, path, renderPreview: false });
      const verified = await manager.openArtifactContent(cwd, small, 'download');
      writeFileSync(target, 'later');
      assert.deepEqual(await buffer(verified.stream), bytes);
      await assert.rejects(manager.openArtifactContent(cwd, small, 'download'), { code: 'FILE_CHANGED' });
    }
    writeFileSync(target, original);
    const opening = manager.openArtifactContent(cwd, artifact, 'download');
    manager.deleteSession(sessionId);
    await assert.rejects(opening, { code: 'SESSION_NOT_FOUND' });
  } finally { manager.close(); }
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
    const pageContent = await manager.openArtifactContent(cwd, preview, 1);
    assert.equal((await buffer(pageContent.stream)).toString(), 'preview');
    await assert.rejects(manager.openArtifactContent(cwd, { ...record, previewPages: [outside] }, 1), { code: 'PATH_FORBIDDEN' });
    unlinkSync(page);
    symlinkSync(outside, page);
    await assert.rejects(manager.openArtifactContent(cwd, preview, 1), { code: 'PATH_FORBIDDEN' });
  } finally {
    manager.close();
  }
});

test('tool receipts and public previews use workspace paths and session URLs without leaking private directories', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const manager = new FileArtifactManager({ dataDir });
  const sessionId = 'ses_1';
  try {
    const tools = createFileTools({ manager, sessionId, cwd });
    const args = { format: 'xlsx', outputPath: 'report.xlsx', renderPreview: false, spec: { rows: [['ok']] } };
    const call = { id: 'generate', name: 'doc_generate', argumentsJson: JSON.stringify(args) };
    const prepared = await tools.prepare(call, args);
    const result = await tools.execute(prepared, context(call.id));
    assert.equal(result.isError, false, result.content);
    const receipt = JSON.parse(result.content);
    assert.equal(receipt.result.path, 'report.xlsx');
    assert.equal(receipt.artifact.filePath, undefined);
    assert.equal(receipt.artifact.workspaceRelPath, 'report.xlsx');
    assert.deepEqual(result.structuredContent, receipt);
    const record = manager.getArtifact(sessionId, receipt.artifact.artifactId);
    assert.ok(record);
    assert.equal(readFileSync(record.filePath).subarray(0, 2).toString(), 'PK');
    const preview = publicDocument({
      artifact: { ...record, previewPages: [join(dataDir, 'example.png')], previewPdfPath: join(dataDir, 'example.pdf') },
      result: { pdfPath: record.filePath, warnings: [dataDir], logTail: cwd },
    });
    const base = '/api/sessions/' + sessionId + '/artifacts/' + record.artifactId + '/preview/';
    assert.deepEqual(preview.artifact.previewPages, [base + '1']);
    assert.equal(preview.artifact.previewPdfPath, base + 'pdf');
    assert.deepEqual(preview.result, { pdfPath: 'report.xlsx', warningCount: 1 });
  } finally {
    manager.close();
  }
});

import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { FileArtifactManager, FilesStore } from '../src/files/index.ts';
import { blankPdf } from './pdf-fixture.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

const item = { kind: 'upload', name: 'note.txt', dataBase64: Buffer.from('owned').toString('base64') } as const;

test('session deletion after restart only removes its own uploads, preview copies and metadata', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const original = join(cwd, 'paper.pdf');
  writeFileSync(original, blankPdf());
  const first = new FileArtifactManager({ dataDir });
  const sessionId = 's1';
  const other = 's2';
  const records = await (async () => {
    try {
      const [owned] = await first.uploadFiles({ cwd, sessionId, items: [item, { kind: 'workspace_ref', path: 'paper.pdf' }] });
      const [retained] = await first.uploadFiles({ cwd, sessionId: other, items: [item] });
      assert.ok(owned && retained);
      const artifact = await first.registerArtifact({ cwd, sessionId, path: 'paper.pdf', renderPreview: false });
      const shared = await first.registerArtifact({ cwd, sessionId: other, path: 'paper.pdf', renderPreview: false });
      return { owned, retained, artifact, shared };
    } finally {
      first.close();
    }
  })();
  const { owned, retained, artifact, shared } = records;
  // Existing installations can have managed previews without a directory
  // identity record. They may only clean the exact recorded preview files.
  const dir = join(dataDir, 'artifacts', 'files', artifact.artifactId);
  mkdirSync(dir);
  const page = join(dir, 'page-1.png');
  writeFileSync(page, 'preview');
  const store = new FilesStore(dataDir);
  try {
    store.updateArtifactPreviews(artifact.artifactId, [page], artifact.filePath);
  } finally {
    store.close();
  }
  const reopened = new FileArtifactManager({ dataDir });
  try {
    reopened.deleteSession(sessionId);
    reopened.deleteSession(sessionId);
    assert.deepEqual(reopened.listFiles(sessionId), []);
    assert.deepEqual(reopened.listArtifacts(sessionId), []);
    assert.equal(existsSync(dirname(owned.storedPath)), false);
    assert.equal(existsSync(dir), false);
    assert.equal(readFileSync(original, 'utf8'), blankPdf());
    assert.equal(readFileSync(retained.storedPath, 'utf8'), 'owned');
    assert.deepEqual(reopened.getArtifact(other, shared.artifactId), shared);
    assert.deepEqual(reopened.getFile(other, retained.fileId), retained);
    await assert.rejects(reopened.uploadFiles({ cwd, sessionId, items: [item] }), { code: 'SESSION_NOT_FOUND' });
  } finally {
    reopened.close();
  }
});

test('cleanup refuses redirected or replaced directories and unknown files without discarding retry metadata', async () => {
  const { root, workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 's1';
  const first = new FileArtifactManager({ dataDir });
  const [record] = await first.uploadFiles({ cwd, sessionId, items: [item] }).finally(() => first.close());
  assert.ok(record);
  const dir = dirname(record.storedPath);
  const moved = join(root, 'saved');
  renameSync(dir, moved);
  mkdirSync(dir);
  writeFileSync(record.storedPath, 'unrelated replacement');
  const reopened = new FileArtifactManager({ dataDir });
  try {
    assert.throws(() => reopened.deleteSession(sessionId), { code: 'PATH_FORBIDDEN' });
    assert.equal(readFileSync(record.storedPath, 'utf8'), 'unrelated replacement');
    renameSync(dir, join(root, 'unrelated'));
    symlinkSync(moved, dir, 'junction');
    assert.throws(() => reopened.deleteSession(sessionId), { code: 'PATH_FORBIDDEN' });
    assert.throws(() => reopened.deleteFile(sessionId, record.fileId), { code: 'PATH_FORBIDDEN' });
    assert.deepEqual(reopened.getFile(sessionId, record.fileId), record);
    unlinkSync(dir);
    renameSync(moved, dir);
    const unexpected = join(dir, 'unexpected');
    writeFileSync(unexpected, 'leave me alone');
    assert.throws(() => reopened.deleteSession(sessionId), { code: 'PATH_FORBIDDEN' });
    assert.equal(readFileSync(record.storedPath, 'utf8'), 'owned');
    assert.equal(readFileSync(unexpected, 'utf8'), 'leave me alone');
    unlinkSync(unexpected);
    reopened.deleteSession(sessionId);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(reopened.listFiles(sessionId), []);
  } finally {
    reopened.close();
  }
});

test('a cross-session preview path cannot remove either file or permit partial cleanup', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 's1';
  const manager = new FileArtifactManager({ dataDir });
  try {
    const [owned] = await manager.uploadFiles({ cwd, sessionId, items: [item] });
    const [other] = await manager.uploadFiles({ cwd, sessionId: 's2', items: [item] });
    assert.ok(owned && other);
    writeFileSync(join(cwd, 'example.txt'), 'published');
    const artifact = await manager.registerArtifact({ cwd, sessionId, path: 'example.txt' });
    const dir = join(dataDir, 'artifacts', 'files', artifact.artifactId);
    mkdirSync(dir);
    const store = new FilesStore(dataDir);
    try {
      store.updateArtifactPreviews(artifact.artifactId, [other.storedPath], null);
    } finally {
      store.close();
    }
    assert.throws(() => manager.deleteSession(sessionId), { code: 'PATH_FORBIDDEN' });
    for (const file of [owned, other]) {
      assert.equal(readFileSync(file.storedPath, 'utf8'), 'owned');
      assert.deepEqual(manager.getFile(file.sessionId, file.fileId), file);
    }
    assert.equal(manager.listArtifacts(sessionId).length, 1);
  } finally {
    manager.close();
  }
});

test('session deletion cannot leave metadata after a pending file read resolves', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 's1';
  const manager = new FileArtifactManager({ dataDir });
  try {
    const path = 'document.txt';
    writeFileSync(join(cwd, path), 'pending');
    const upload = manager.uploadFiles({ cwd, sessionId, items: [{ kind: 'workspace_ref', path }] });
    const publish = manager.registerArtifact({ cwd, sessionId, path });
    manager.deleteSession(sessionId);
    await Promise.all([upload, publish].map(p => assert.rejects(p, { code: 'SESSION_NOT_FOUND' })));
    assert.deepEqual(manager.listArtifacts(sessionId), []);
    assert.deepEqual(manager.listFiles(sessionId), []);
    assert.equal(readFileSync(join(cwd, path), 'utf8'), 'pending');
  } finally {
    manager.close();
  }
});

test('a failed render still has an owned preview directory which session cleanup can remove', async () => {
  const { workspace: cwd, protectedDir: dataDir } = createTestWorkspace();
  const sessionId = 's1';
  const manager = new FileArtifactManager({ dataDir });
  try {
    const path = 'doc.docx';
    const { artifact } = await manager.generateDocument({
      cwd, sessionId, format: 'docx', outputPath: path, spec: { paragraphs: ['controlled input'] },
      workerOptions: { disableDeps: ['soffice', 'libreoffice'] },
    });
    const original = readFileSync(join(cwd, path));
    assert.deepEqual(artifact.previewPages, []);
    const dir = join(dataDir, 'artifacts', 'files', artifact.artifactId);
    assert.equal(existsSync(dir), true);
    manager.deleteSession(sessionId);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(readFileSync(join(cwd, path)), original);
  } finally {
    manager.close();
  }
});

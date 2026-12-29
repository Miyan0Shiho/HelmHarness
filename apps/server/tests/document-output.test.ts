import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { FileArtifactManager, FilesStore } from '../src/files/index.ts';
import { StoredFilePaths } from '../src/files/content.ts';
import { buildDocument } from '../src/files/output.ts';
import { assertPrivateFile } from './file-permissions.ts';
import { cleanupTestWorkspaces, createTestWorkspace } from './tool-harness.ts';

afterEach(cleanupTestWorkspaces);

test('failed, redirected and superseded renders never replace the current document', async () => {
  const { workspace, protectedDir: dataDir, root } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const outside = join(root, 'other');
  const target = { absolutePath: join(cwd, 'paper.docx'), workspaceRelPath: 'paper.docx' };
  writeFileSync(outside, 'other file');
  writeFileSync(target.absolutePath, 'existing');
  const store = new FilesStore(dataDir);
  try {
    const paths = new StoredFilePaths(dataDir, [dataDir], store);
    const render = (produce: (file: string) => Promise<Record<string, unknown>>) =>
      buildDocument({ paths, cwd, target, assertActive: () => {}, produce });
    await assert.rejects(render(async path => {
      writeFileSync(path, 'incomplete bytes');
      throw new Error('renderer failed');
    }), /renderer failed/u);
    assert.equal(readFileSync(target.absolutePath, 'utf8'), 'existing');
    await assert.rejects(render(async () => ({ path: outside })), { code: 'FILE_CHANGED' });
    await assert.rejects(render(async path => {
      writeFileSync(path, 'truncated');
      return { path, sizeBytes: 1_000 };
    }), { code: 'FILE_CHANGED' });
    await assert.rejects(render(async path => {
      writeFileSync(path, 'incorrect bytes');
      return { path };
    }), { code: 'FILE_CORRUPTED' });
    assert.equal(readFileSync(target.absolutePath, 'utf8'), 'existing');
    await assert.rejects(render(async path => {
      symlinkSync(outside, path);
      return { path };
    }), { code: 'PATH_FORBIDDEN' });
    assert.equal(readFileSync(outside, 'utf8'), 'other file');
    assert.equal(readFileSync(target.absolutePath, 'utf8'), 'existing');
    await assert.rejects(render(async path => {
      writeFileSync(path, 'generated');
      writeFileSync(target.absolutePath, 'saved by the user');
      return { path };
    }), { code: 'FILE_CHANGED' });
    assert.equal(readFileSync(target.absolutePath, 'utf8'), 'saved by the user');
    assert.deepEqual(readdirSync(cwd), ['paper.docx']);
    assert.deepEqual(readdirSync(join(dataDir, 'artifacts', 'files')), []);
  } finally {
    store.close();
  }
});

test('successful multi-block publication returns the final location, private bytes and no build directory', async () => {
  const { workspace, protectedDir: dataDir } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const target = { absolutePath: join(cwd, 'new', 'renamed.pdf'), workspaceRelPath: 'new/renamed.pdf' };
  const source = join(cwd, 'paper.tex');
  writeFileSync(source, 'source');
  const bytes = Buffer.from('%PDF-1.7\n' + '模板样本'.repeat(60_000) + '\n%%EOF');
  const store = new FilesStore(dataDir);
  try {
    const paths = new StoredFilePaths(dataDir, [dataDir], store);
    const result = await buildDocument({
      paths, cwd, target, assertActive: () => {}, texSource: source,
      async produce(file, directory) {
        assert.equal(file, join(directory, 'paper.pdf'));
        writeFileSync(join(directory, 'paper.aux'), 'temporary');
        writeFileSync(file, bytes);
        assert.equal(existsSync(target.absolutePath), false);
        return { pdfPath: file };
      },
    });
    assert.equal(result.pdfPath, target.absolutePath);
    assert.deepEqual(readFileSync(target.absolutePath), bytes);
    assertPrivateFile(target.absolutePath);
    assert.equal(readFileSync(source, 'utf8'), 'source');
    assert.deepEqual(readdirSync(join(dataDir, 'artifacts', 'files')), []);
  } finally {
    store.close();
  }
});

test('a real worker publishes XLSX through the final artifact path, cancellation preserves it and LaTeX cannot overwrite its source', async () => {
  const { workspace, protectedDir: dataDir } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const manager = new FileArtifactManager({ dataDir });
  try {
    const input = {
      cwd, sessionId: 's', format: 'xlsx', outputPath: '表格.xlsx', renderPreview: false,
      spec: { rows: [['score'], [42]] },
    } as const;
    const { artifact, result } = await manager.generateDocument(input);
    assert.equal(result.path, join(cwd, input.outputPath));
    assert.equal(artifact.filePath, result.path);
    assert.equal(artifact.workspaceRelPath, input.outputPath);
    const original = readFileSync(artifact.filePath);
    assert.equal(original.subarray(0, 2).toString(), 'PK');
    await assert.rejects(manager.generateDocument({ ...input, workerOptions: { signal: AbortSignal.abort() } }),
      { code: 'CANCELLED' });
    assert.deepEqual(readFileSync(artifact.filePath), original);
    assert.equal(manager.listArtifacts(input.sessionId).length, 1);
    writeFileSync(join(cwd, 'paper.tex'), 'source');
    await assert.rejects(manager.compileLatex({
      cwd, sessionId: 's', texPath: 'paper.tex', outputPdfPath: 'paper.tex',
    }), { code: 'INVALID_INPUT' });
    assert.equal(readFileSync(join(cwd, 'paper.tex'), 'utf8'), 'source');
    assert.deepEqual(readdirSync(join(dataDir, 'artifacts', 'files')), []);
  } finally {
    manager.close();
  }
});

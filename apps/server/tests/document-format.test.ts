import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { JsonObject } from '@helmharness/runtime';
import { createFileTools, FileArtifactManager } from '../src/files/index.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace, protectedDir: dataDir } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const manager = new FileArtifactManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const base = { sessionId: 'ses_1', cwd, renderPreview: false };
  const tools = createFileTools({ manager, ...base });
  const prepare = (name: string, input: JsonObject) =>
    tools.prepare({ id: 'c', name, argumentsJson: JSON.stringify(input) }, input);
  const store = (path: string, text = 'original') => writeFileSync(join(cwd, path), text);
  const read = (path: string) => readFileSync(join(cwd, path), 'utf8');
  return { manager, base, tools, prepare, store, read };
}

const invalid = { code: 'INVALID_INPUT', status: 400 };
const rejected = { code: 'TOOL_INPUT_INVALID' };

test('a workbook must not replace a PDF or gain a PDF preview through a mismatched name', async t => {
  const { manager, base, store, read } = fixture(t);
  const outputPath = 'REPORT.pdf';
  store(outputPath);
  await assert.rejects(manager.generateDocument({ ...base, format: 'xlsx', outputPath }), invalid);
  assert.equal(read(outputPath), 'original');
  assert.deepEqual(manager.listArtifacts(base.sessionId), []);
});

test('wrong extensions and ambiguous source aliases cannot reach an approval prompt', async t => {
  const { manager, base, store, read, prepare } = fixture(t);
  for (const path of ['Paper.tex', 'draft.DOCX', 'slide.pptx', 'photo.jpg', 'readme.md', 'target.pdf']) store(path);
  symlinkSync(join(base.cwd, 'target.pdf'), join(base.cwd, 'alias.xlsx'));
  const cases: [string, JsonObject][] = [
    ['doc_generate', { format: 'xlsx', outputPath: 'REPORT.pdf' }],
    ['doc_generate', { format: 'xlsx', outputPath: 'alias.xlsx' }],
    ['doc_generate', { format: 'pdf', outputPath: 'report' }],
    ['doc_generate', { format: 'docx', outputPath: 'report.docx.txt' }],
    ['doc_generate', { format: 'pptx', outputPath: 'report.docx' }],
    ['doc_generate', { format: 'image_process', sourcePath: 'photo.jpg', outputPath: 'report.pdf' }],
    ['doc_generate', { format: 'markdown_convert', sourcePath: 'readme.md', outputPath: 'report.xlsx' }],
    ['doc_generate', { format: 'markdown_convert', outputPath: 'report.html' }],
    ['doc_edit', { format: 'docx', sourcePath: 'draft.DOCX', outputPath: 'out.pptx', spec: {} }],
    ['doc_edit', { format: 'docx', sourcePath: 'slide.pptx', outputPath: 'out.docx', spec: {} }],
    ['doc_edit', { format: 'pptx', sourcePath: 'slide.pptx', outputPath: './slide.pptx', spec: {} }],
    ['latex_compile', { texPath: 'Paper.tex', outputPdfPath: 'paper.TEX' }],
    ['latex_compile', { texPath: 'Paper.tex', outputPdfPath: 'draft.DOCX' }],
    ['latex_compile', { texPath: 'readme.md', outputPdfPath: 'paper.pdf' }],
  ];
  for (const [tool, input] of cases) await assert.rejects(prepare(tool, input), rejected, JSON.stringify(input));
  assert.equal(read('target.pdf'), 'original');
  assert.equal(read('Paper.tex'), 'original');
  assert.deepEqual(manager.listArtifacts(base.sessionId), []);
});

test('direct manager calls reject wrong converters and aliases before worker dispatch', async t => {
  const { manager, base, store, read } = fixture(t);
  for (const path of ['Paper.tex', 'draft.docx', 'photo.jpg', 'readme.md', 'target.pdf']) store(path);
  symlinkSync(join(base.cwd, 'target.pdf'), join(base.cwd, 'alias.xlsx'));
  const untouched = { ...base, workerOptions: { signal: AbortSignal.abort() } };
  await assert.rejects(manager.compileLatex({ ...untouched, texPath: 'Paper.tex', outputPdfPath: 'paper.TEX' }), invalid);
  await assert.rejects(manager.compileLatex({ ...untouched, texPath: 'readme.md', outputPdfPath: 'target.pdf' }), invalid);
  await assert.rejects(manager.generateDocument({ ...untouched, format: 'xlsx', outputPath: 'alias.xlsx' }), invalid);
  await assert.rejects(manager.generateDocument({
    ...untouched, format: 'markdown_convert', sourcePath: 'readme.md', outputPath: 'fake.png',
  }), invalid);
  await assert.rejects(manager.generateDocument({
    ...untouched, format: 'image_process', sourcePath: 'photo.jpg', outputPath: 'target.pdf',
  }), invalid);
  await assert.rejects(manager.editDocument({
    ...untouched, format: 'docx', sourcePath: 'draft.docx', outputPath: 'target.pdf', spec: {},
  }), invalid);
  await assert.rejects(manager.editDocument({
    ...untouched, format: 'docx', sourcePath: 'draft.docx', outputPath: './draft.docx', spec: {},
  }), invalid);
  assert.equal(read('Paper.tex'), 'original');
  assert.equal(read('draft.docx'), 'original');
  assert.equal(read('target.pdf'), 'original');
  assert.equal(existsSync(join(base.cwd, 'fake.png')), false);
});

test('artifact publication checks the registered bytes before exposing a binary document', async t => {
  const { manager, base, tools, prepare, store } = fixture(t);
  for (const path of ['report.PDF', 'fake.docx', 'fake.xlsx', 'fake.pptx', 'fake.png']) {
    store(path, 'agent placeholder');
    const result = await tools.execute(await prepare('artifact_publish', { path }), context('c'));
    assert.equal(result.isError, true, path);
    assert.match(result.content, /FILE_CORRUPTED/);
    await assert.rejects(manager.registerArtifact({ ...base, path }), { code: 'FILE_CORRUPTED', status: 422 });
  }
  assert.deepEqual(manager.listArtifacts(base.sessionId), []);
  store('summary.txt', 'agent placeholder');
  const record = await manager.registerArtifact({ ...base, path: 'summary.txt' });
  assert.equal(record.format, 'text');
  assert.equal(record.mimeType, 'text/plain');
  // Simulate a PDF registered by an older release, with matching size and digest.
  const filePath = join(base.cwd, 'report.PDF');
  const legacy = {
    ...record, format: 'pdf' as const, fileName: 'report.PDF', filePath, workspaceRelPath: 'report.PDF',
    previewPdfPath: filePath, mimeType: 'application/pdf',
  };
  assert.equal(await manager.hasPdfPreview(base.cwd, legacy), false);
  for (const part of ['download', 'pdf'] as const) {
    await assert.rejects(manager.openArtifactContent(base.cwd, legacy, part), { code: 'FILE_CORRUPTED' });
  }
});

test('supported names are case insensitive and explicit document editing remains available', async t => {
  const { manager, base, tools, prepare, store } = fixture(t);
  store('Paper.LaTeX');
  store('notes.MARKDOWN');
  store('photo.JPEG');
  await prepare('latex_compile', { texPath: 'Paper.LaTeX' });
  await prepare('latex_compile', { texPath: 'Paper.LaTeX', outputPdfPath: 'Custom.Pdf' });
  await prepare('doc_generate', { format: 'markdown_convert', sourcePath: 'notes.MARKDOWN', outputPath: 'out.HTML' });
  await prepare('doc_generate', { format: 'image_process', sourcePath: 'photo.JPEG', outputPath: 'copy.JPG' });
  const workbook = await manager.generateDocument({ ...base, format: 'xlsx', outputPath: '报告.XLSX' });
  assert.equal(workbook.artifact.format, 'xlsx');
  writeFileSync(join(base.cwd, 'renamed.docx'), readFileSync(workbook.artifact.filePath));
  await assert.rejects(manager.registerArtifact({ ...base, path: 'renamed.docx' }), { code: 'FILE_CORRUPTED' });
  const outputPath = 'draft.DOCX';
  await manager.generateDocument({ ...base, format: 'docx', outputPath, spec: { paragraphs: ['first'] } });
  const [ref] = await manager.uploadFiles({ ...base, items: [{ kind: 'workspace_ref', path: outputPath }] });
  assert.ok(ref);
  const indirect = { format: 'docx', sourceFileId: ref.fileId, outputPath, spec: {} } as const;
  await assert.rejects(prepare('doc_edit', indirect), rejected);
  await assert.rejects(manager.editDocument({ ...base, ...indirect }), invalid);
  const prepared = await prepare('doc_edit', {
    format: 'docx', sourcePath: outputPath, outputPath, spec: { appendParagraphs: ['second'] }, renderPreview: false,
  });
  const edited = await tools.execute(prepared, context('c'));
  assert.equal(edited.isError, false, edited.content);
  assert.equal(JSON.parse(edited.content).artifact.format, 'docx');
});

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { JsonObject } from '@helmharness/runtime';
import { CheckpointManager, wrapToolsWithCheckpoints } from '../src/checkpoints/index.ts';
import { createFileTools, FileArtifactManager } from '../src/files/index.ts';
import { StoredFilePaths } from '../src/files/content.ts';
import { createCompositeTools } from '../src/tools/composite.ts';
import { preparedMutation } from '../src/tools/workspace-mutation.ts';
import { competeAtPublication } from './concurrent-create.ts';
import { cleanupTestWorkspaces, context, createTestWorkspace } from './tool-harness.ts';

function fixture(t: TestContext) {
  const { workspace, protectedDir: dataDir } = createTestWorkspace();
  const cwd = realpathSync(workspace);
  const sessionId = 'ses_1';
  const manager = new FileArtifactManager({ dataDir });
  t.after(() => { manager.close(); cleanupTestWorkspaces(); });
  const tools = createCompositeTools([createFileTools({ manager, sessionId, cwd })]);
  const prepare = (name: string, input: JsonObject) =>
    tools.prepare({ name, id: 'call', argumentsJson: JSON.stringify(input) }, input);
  return { cwd, manager, sessionId, tools, prepare, dataDir };
}

const workbook = { format: 'xlsx', outputPath: 'table.xlsx', spec: { rows: [['n'], [7]] }, renderPreview: false };

test('a user creation after the final stat is never replaced, published or recorded as a document edit', async t => {
  const { cwd, tools, prepare, manager, sessionId, dataDir } = fixture(t);
  const checkpoints = new CheckpointManager({ dataDir });
  try {
    const registry = wrapToolsWithCheckpoints(tools, checkpoints, { cwd, sessionId });
    const outputPath = 'new.docx';
    const target = join(cwd, outputPath);
    const prepared = await prepare('doc_generate', { format: 'docx', outputPath, renderPreview: false });
    const result = await competeAtPublication(t, target, () => registry.execute(prepared, context('call')));
    assert.ok(readFileSync(target).equals(Buffer.from('concurrent save')), 'the user document must survive');
    assert.equal(result.isError, true);
    assert.match(result.content, /FILE_CHANGED/u);
    assert.equal(preparedMutation(prepared)?.published.size, 0);
    assert.deepEqual(manager.listArtifacts(sessionId), []);
    assert.deepEqual(checkpoints.listCheckpoints(sessionId, cwd).flatMap(stage => stage.files), []);
    assert.deepEqual(readdirSync(cwd), [outputPath]);
    assert.deepEqual(readdirSync(join(dataDir, 'artifacts', 'files')), []);
  } finally { checkpoints.close(); }
});

test('a document proposal cannot overwrite a user file created while waiting for approval', async t => {
  const { cwd, tools, prepare, manager, sessionId } = fixture(t);
  const target = join(cwd, workbook.outputPath);
  const prepared = await prepare('doc_generate', workbook);
  writeFileSync(target, 'user save', { flag: 'wx' });
  const result = await tools.execute(prepared, context('call'));
  assert.equal(result.isError, true);
  assert.equal(readFileSync(target, 'utf8'), 'user save');
  assert.match(result.content, /FILE_CHANGED/u);
  assert.equal(preparedMutation(prepared)?.published.size, 0);
  assert.deepEqual(manager.listArtifacts(sessionId), []);
});

for (const [name, source, output, input] of [
  ['doc_edit', 'source.docx', 'out.docx', {
    format: 'docx', sourcePath: 'source.docx', outputPath: 'out.docx', spec: {},
  }],
  ['latex_compile', 'paper.latex', 'paper.pdf', { texPath: 'paper.latex' }],
] as const) {
  test(name + ' rejects a replacement destination before rendering', async t => {
    const { cwd, tools, prepare, manager, sessionId } = fixture(t);
    writeFileSync(join(cwd, source), 'source');
    const target = join(cwd, output);
    writeFileSync(target, 'old');
    const prepared = await prepare(name, input);
    const replacement = join(cwd, 'replacement');
    const replacementContent = name === 'doc_edit' ? 'new' : 'old';
    writeFileSync(replacement, replacementContent);
    renameSync(replacement, target);
    const result = await tools.execute(prepared, context('call'));
    assert.equal(result.isError, true);
    assert.match(result.content, /FILE_CHANGED/u);
    assert.equal(readFileSync(target, 'utf8'), replacementContent);
    assert.deepEqual(manager.listArtifacts(sessionId), []);
  });
}

test('file registration refuses to bind a superseded path to a previous version hash', async t => {
  const { cwd, manager, sessionId } = fixture(t);
  const path = 'report.txt';
  const target = join(cwd, path);
  writeFileSync(target, 'first');
  const publishing = manager.registerArtifact({ sessionId, cwd, path, renderPreview: false });
  renameSync(target, join(cwd, 'previous'));
  writeFileSync(target, 'other', { flag: 'wx' });
  await assert.rejects(publishing, { code: 'FILE_CHANGED' });
  assert.deepEqual(manager.listArtifacts(sessionId), []);
  assert.equal(readFileSync(target, 'utf8'), 'other');
});

test('a later user save cannot become the tool publication receipt even when registration fails', async t => {
  const { cwd, manager, sessionId, tools, prepare } = fixture(t);
  const target = join(cwd, workbook.outputPath);
  writeFileSync(target, 'before');
  const prepared = await prepare('doc_generate', workbook);
  const publication = preparedMutation(prepared);
  assert.ok(publication);
  assert.equal(publication.published.size, 0);
  const register = manager.registerArtifact.bind(manager);
  let generated: Buffer | undefined;
  t.mock.method(manager, 'registerArtifact', (input: Parameters<typeof register>[0]) => {
    generated = readFileSync(target);
    writeFileSync(target, 'later user save');
    return register(input);
  });
  const result = await tools.execute(prepared, context('call'));
  assert.equal(result.isError, true);
  assert.match(result.content, /FILE_CHANGED/u);
  assert.equal(generated?.subarray(0, 2).toString(), 'PK');
  assert.deepEqual(publication.published.get(target), generated);
  assert.equal(readFileSync(target, 'utf8'), 'later user save');
  assert.deepEqual(manager.listArtifacts(sessionId), []);
  assert.equal((await tools.execute(prepared, context('call'))).isError, true);
  assert.equal(readFileSync(target, 'utf8'), 'later user save');
});

test('an edit cannot use a different source version after approval', async t => {
  const { cwd, manager, sessionId, tools, prepare } = fixture(t);
  const sourcePath = 'source.docx';
  const outputPath = 'edited.docx';
  const initial = { cwd, sessionId, outputPath: sourcePath, format: 'docx', renderPreview: false } as const;
  await manager.generateDocument({ ...initial, spec: { paragraphs: ['assignment one'] } });
  const prepared = await prepare('doc_edit', {
    sourcePath, outputPath, format: 'docx', spec: { appendParagraphs: ['done'] }, renderPreview: false,
  });
  await manager.generateDocument({ ...initial, spec: { paragraphs: ['assignment two'] } });
  const result = await tools.execute(prepared, context('call'));
  assert.equal(result.isError, true);
  assert.match(result.content, /FILE_CHANGED/u);
  assert.equal(existsSync(join(cwd, outputPath)), false);
  assert.equal(manager.listArtifacts(sessionId).length, 2);
});

test('a file changed during preview leaves no unregistered pages blocking session cleanup', async t => {
  const { cwd, manager, sessionId } = fixture(t);
  const path = 'report.pdf';
  const { artifact } = await manager.generateDocument({
    cwd, sessionId, outputPath: path, format: 'pdf', renderPreview: false, spec: { title: 'Plan' },
  });
  const target = join(cwd, path);
  const other = join(cwd, 'replacement');
  writeFileSync(other, readFileSync(target));
  const managed = StoredFilePaths.prototype.managed;
  t.mock.method(StoredFilePaths.prototype, 'managed', function (this: StoredFilePaths, ...args: Parameters<typeof managed>) {
    const directory = managed.apply(this, args);
    if (args[0] === 'preview' && args[3]) renameSync(other, target);
    return directory;
  });
  await assert.rejects(manager.registerArtifact({ cwd, sessionId, path }), { code: 'FILE_CHANGED' });
  assert.deepEqual(manager.listArtifacts(sessionId), [artifact]);
  manager.deleteSession(sessionId);
  assert.ok(existsSync(target));
});

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { WorkspaceFilePreview } from '../src/api/types.ts';
import { useUiStore } from '../src/stores/ui-store.ts';
import {
  beginWorkspaceEdit, clearWorkspaceEdits, discardWorkspaceEdit, fileText, saveWorkspaceEdit,
  updateWorkspaceEdit, useWorkspaceDrafts, workspaceDraftKey,
} from '../src/stores/workspace-drafts.ts';

const file: WorkspaceFilePreview = {
  kind: 'text', content: '\uFEFFold\r\n', version: 'a'.repeat(64), sizeBytes: 8,
  relPath: 'src/note.txt', name: 'note.txt', mimeType: 'text/plain', truncated: false,
};
const selected = './src/note.txt';
const a = workspaceDraftKey('A', selected);
const b = workspaceDraftKey('B', selected);
const read = (key: string) => useWorkspaceDrafts.getState().drafts.get(key);
const ui = useUiStore.getState;

afterEach(() => {
  for (const id of ['A', 'B']) {
    clearWorkspaceEdits(id);
    ui().forgetSession(id);
  }
});

test('file selection, highlighted line and queued composer references belong to the originating session', () => {
  ui().openWorkspaceFile('A', selected, 12);
  ui().queueComposerInsert('A', '@' + selected);
  assert.equal(ui().workspacePreviewBySession.B, undefined);
  assert.equal(ui().pendingInsertBySession.B, undefined);
  ui().openWorkspaceFile('B', 'other');
  ui().queueComposerInsert('B', '@other');
  assert.deepEqual(ui().workspacePreviewBySession.A, { path: selected, line: 12 });
  assert.equal(ui().pendingInsertBySession.A, '@' + selected);
  ui().clearWorkspacePreview('B');
  assert.equal(ui().workspacePreviewBySession.A?.line, 12);
  ui().forgetSession('A');
  assert.equal(ui().workspacePreviewBySession.A, undefined);
  assert.equal(ui().pendingInsertBySession.A, undefined);
  assert.equal(ui().pendingInsertBySession.B, '@other');
});

test('editing requires a complete versioned text preview and never silently rebases an unsaved edit', () => {
  const { version: _version, ...legacy } = file;
  for (const preview of [legacy, { ...file, truncated: true }, { ...file, kind: 'image' as const }]) {
    beginWorkspaceEdit('A', selected, preview);
    assert.equal(read(a), undefined);
  }
  beginWorkspaceEdit('A', selected, file);
  assert.equal(read(a)?.text, 'old\n');
  updateWorkspaceEdit(a, 'unsaved');
  beginWorkspaceEdit('A', selected, { ...file, content: 'new', version: 'b'.repeat(64) });
  assert.equal(read(a)?.text, 'unsaved');
  assert.equal(read(a)?.version, file.version);
});

test('textarea round-trips BOM, LF, CRLF, CR and unchanged mixed endings', () => {
  assert.equal(fileText('', ''), '');
  assert.equal(fileText('\uFEFFa\r\n', '新\n行\n'), '\uFEFF新\r\n行\r\n');
  assert.equal(fileText('a\r', 'b\n'), 'b\r');
  assert.equal(fileText('a\nb\n', 'c\n'), 'c\n');
  assert.equal(fileText('a\r\nb\nc\r\n', 'a\nb\nc\n'), 'a\r\nb\nc\r\n');
  assert.equal(fileText('a\r\nb\nc\r\n', 'a\ninsert\nb\nc\n').endsWith('b\nc\r\n'), true);
});

test('a conflict retains editable text and the original version, without automatic or forced retries', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push([path, JSON.parse(String(init.body))]);
    return Response.json({ error: { code: 'WORKSPACE_FILE_CONFLICT', message: 'changed' } }, { status: 409 });
  });
  beginWorkspaceEdit('A', selected, file);
  updateWorkspaceEdit(a, '草稿\n');
  assert.equal(await saveWorkspaceEdit(a), false);
  assert.equal(read(a)?.status, 'conflict');
  assert.equal(read(a)?.text, '草稿\n');
  updateWorkspaceEdit(a, '手动保留\n');
  assert.equal(await saveWorkspaceEdit(a), false);
  assert.equal(read(a)?.text, '手动保留\n');
  assert.deepEqual(calls, [['/api/sessions/A/workspace/file', {
    path: file.relPath, expectedVersion: file.version, content: '\uFEFF草稿\r\n',
  }]]);
  discardWorkspaceEdit(a);
  assert.equal(read(a), undefined);
});

test('an in-flight PUT cannot be duplicated, edit another session, or clear a replacement draft', async t => {
  const gate = Promise.withResolvers<Response>();
  const request = t.mock.method(globalThis, 'fetch', () => gate.promise);
  beginWorkspaceEdit('A', selected, file);
  beginWorkspaceEdit('B', selected, file);
  updateWorkspaceEdit(a, 'submitted');
  const pending = saveWorkspaceEdit(a);
  assert.equal(await saveWorkspaceEdit(a), false);
  assert.equal(request.mock.callCount(), 1);
  updateWorkspaceEdit(a, 'blocked');
  discardWorkspaceEdit(a);
  assert.equal(read(a)?.text, 'submitted');
  assert.equal(read(a)?.status, 'saving');
  clearWorkspaceEdits('A');
  beginWorkspaceEdit('A', selected, file);
  updateWorkspaceEdit(a, 'replacement');
  updateWorkspaceEdit(b, 'another session');
  gate.resolve(Response.json({ relPath: file.relPath, sizeBytes: 9 }));
  assert.equal(await pending, false);
  assert.equal(read(a)?.text, 'replacement');
  assert.equal(read(b)?.text, 'another session');
});

test('a failed save can be retried without dropping the draft or its version', async t => {
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    requests.push(init.body);
    if (requests.length === 1) throw new Error('offline');
    return Response.json({ relPath: file.relPath, sizeBytes: 9 });
  });
  beginWorkspaceEdit('A', selected, file);
  updateWorkspaceEdit(a, 'retry');
  assert.equal(await saveWorkspaceEdit(a), false);
  assert.equal(read(a)?.error, 'offline');
  assert.equal(read(a)?.status, 'editing');
  assert.equal(await saveWorkspaceEdit(a), true);
  assert.equal(requests[0], requests[1]);
  assert.equal(read(a), undefined);
});

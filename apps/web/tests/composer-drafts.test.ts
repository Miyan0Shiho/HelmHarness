import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionFileRecord } from '../src/api/types.ts';
import { EMPTY_DRAFT, useComposerDrafts } from '../src/stores/composer-drafts.ts';
import { useUiStore } from '../src/stores/ui-store.ts';

const active = useComposerDrafts.getState;
const draft = (id: string) => active().bySession[id] ?? EMPTY_DRAFT;
const upload = (id: string) => new File(['data'], id);
function record(fileId: string): SessionFileRecord {
  return {
    fileId, source: 'upload', originalName: fileId, sizeBytes: 4, mimeType: 'text/plain',
    workspaceRelPath: null, format: 'txt', createdAt: 0,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('overlapping paste and drop reserve all slots and retain successful files around a failed one', async () => {
  const id = 'overlap';
  const slow = deferred<SessionFileRecord>();
  const first = active().upload(id, [upload('a'), upload('b'), upload('c')], async file => {
    if (file.name === 'a') return slow.promise;
    if (file.name === 'b') throw new Error('rejected');
    return record(file.name);
  });
  assert.equal(draft(id).uploading, 3);
  const next = active().upload(id, [upload('d')], async () => record('d'));
  assert.equal(draft(id).uploading, 4);
  assert.equal(await next, true);
  assert.equal(draft(id).uploading, 3);
  assert.equal(active().beginSubmission(id, draft(id).files), null);
  assert.deepEqual(draft(id).files.map(x => x.fileId), ['d']);
  slow.resolve(record('a'));
  assert.equal(await first, true);
  const ready = draft(id);
  assert.equal(ready.uploading, 0);
  assert.deepEqual(ready.files.map(x => x.fileId), ['d', 'a', 'c']);
  assert.deepEqual(ready.failures, ['b · rejected']);
  assert.equal(active().beginSubmission(id, ready.files), null);
  active().dismissFailures(id);
  const done = active().beginSubmission(id, ready.files);
  assert.ok(done);
  done(null);
  assert.equal(active().bySession[id], undefined);
});

test('a delayed or repeated acknowledgement only releases its own submission and never clears newer files', () => {
  const id = 'late';
  const original = record('first');
  Object.assign(original, { storedPath: 'sensitive', dataBase64: 'sensitive' });
  assert.ok(active().attach(id, original));
  assert.ok(active().attach(id, original));
  const before = draft(id).files;
  assert.deepEqual(before, [{ fileId: 'first', originalName: 'first', format: 'txt', sizeBytes: 4 }]);
  const failed = active().beginSubmission(id, before);
  assert.ok(failed);
  assert.equal(active().beginSubmission(id, before), null);
  active().detach(id, 'first');
  assert.equal(draft(id).files, before);
  failed('conflict');
  assert.equal(draft(id).sendError, 'conflict');
  assert.equal(draft(id).files, before);
  const done = active().beginSubmission(id, before);
  assert.ok(done);
  failed(null);
  assert.ok(draft(id).submitting);
  assert.ok(active().attach(id, record('second')));
  done(null);
  assert.equal(draft(id).sendError, null);
  assert.deepEqual(draft(id).files.map(x => x.fileId), ['second']);
  assert.equal(active().beginSubmission(id, before), null, 'stale rendered selection');
  active().detach(id, 'second');
  assert.equal(active().bySession[id], undefined);
});

test('deleting a session retires its uploads, errors, text revisions and locks even when callbacks complete later', async () => {
  const id = 'deleted';
  const slow = deferred<SessionFileRecord>();
  const done = active().beginSubmission(id, draft(id).files);
  assert.ok(done);
  const pending = active().upload(id, [upload('old'), upload('after-delete')], async file => {
    assert.equal(file.name, 'old');
    return slow.promise;
  });
  const ui = useUiStore.getState();
  ui.setDraft(id, 'retyped');
  const original = useUiStore.getState().draftRevisionBySession[id];
  ui.setDraft(id, 'edited');
  ui.setDraft(id, 'retyped');
  assert.notEqual(useUiStore.getState().draftRevisionBySession[id], original);
  ui.forgetSession(id);
  assert.equal(useUiStore.getState().draftRevisionBySession[id], undefined);
  assert.equal(active().bySession[id], undefined);
  assert.ok(active().attach(id, record('new')));
  slow.resolve(record('old'));
  assert.equal(await pending, false);
  done('old failure');
  assert.deepEqual(draft(id).files.map(x => x.fileId), ['new']);
  assert.equal(draft(id).sendError, null);
  assert.equal(draft(id).uploading, 0);
});

test('limits count queued slots and reject an oversized batch before reading bytes', async () => {
  const id = 'limits';
  assert.equal(active().attach(id, { ...record('ref'), source: 'workspace_ref' }), false);
  const slow = deferred<SessionFileRecord>();
  const first = active().upload(id, [upload('pending')], () => slow.promise);
  let reads = 0;
  const count = async (file: File) => { reads++; return record(file.name); };
  const tooMany = Array.from({ length: 20 }, (_, i) => upload(String(i)));
  assert.equal(await active().upload(id, tooMany, count), false);
  assert.equal(reads, 0);
  assert.match(draft(id).failures[0]!, /20/);
  assert.equal(await active().upload(id, tooMany.slice(0, 19), count), true);
  assert.equal(reads, 19);
  assert.equal(active().attach(id, record('extra')), false);
  slow.resolve(record('pending'));
  await first;
  assert.equal(draft(id).files.length, 20);

  const empty = new File([], 'empty');
  const large = upload('large');
  Object.defineProperty(large, 'size', { value: 25 * 1024 * 1024 + 1 });
  assert.equal(await active().upload('sizes', [empty, large], count), false);
  assert.equal(reads, 19);
  assert.equal(draft('sizes').failures.length, 2);
});

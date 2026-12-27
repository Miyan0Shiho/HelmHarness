import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MEMORY_BACKGROUND, noteMemory, providerMemoryModel } from '../src/memory/model.ts';
import { TraceStore } from '../src/observability/trace-store.ts';
import { DEFAULT_MEMORY_CONFIG, MemoryError, type MemoryModel } from '../src/memory/types.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { MINIMAL_SUMMARY, runPhase2 } from '../src/memory/phase2.ts';
import { buildMemoryInjection } from '../src/memory/read-path.ts';
import type { FinishReason } from '@helmharness/runtime';

test('memory cannot adopt a provider answer with output after the terminal turn', async () => {
  const model = providerMemoryModel({
    id: 'fake',
    async *stream() {
      yield { type: 'turn', message: { role: 'assistant', content: 'memo', reasoning: '',
        finishReason: 'stop', toolCalls: [] }, usage: null };
      yield { type: 'content', delta: 'late' };
    },
  }, 'fake');
  await assert.rejects(model.complete({ system: 'prompt', user: 'history', signal: new AbortController().signal }),
    error => error instanceof MemoryError && error.code === 'MODEL_INCOMPLETE');
});

test('memory extraction and consolidation are disjoint and incomplete text cannot become a memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-memory-trace-'));
  const store = new TraceStore(dir);
  const source = { sessionId: 'private-source' };
  store.record(source, 'session.opened', () => ({}));
  let finishReason: FinishReason = 'length';
  const model = providerMemoryModel({
    id: 'fake',
    async *stream() {
      yield { type: 'turn', message: { role: 'assistant', content: 'private-memo', reasoning: '',
        finishReason, toolCalls: [] }, usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 } };
    },
  }, 'fake', store);
  const request = { system: 'private-instructions', user: 'private-rollout', signal: new AbortController().signal };
  try {
    const diagnostic = { phase: 'extract' as const, sources: [source.sessionId], operationId: randomUUID() };
    await assert.rejects(model.complete({ ...request, diagnostic }),
      error => error instanceof MemoryError && error.code === 'MODEL_INCOMPLETE');
    noteMemory(model, diagnostic, 'failed');
    finishReason = 'stop';
    const other = { phase: 'consolidate' as const, sources: [source.sessionId, 'private-other'], operationId: randomUUID() };
    assert.equal(await model.complete({ ...request, diagnostic: other }), 'private-memo');
    noteMemory(model, other, 'stored');
    const extraction = store.export(source, 0);
    const background = store.export({ sessionId: MEMORY_BACKGROUND }, 0, true);
    for (const ledger of [extraction, background]) {
      assert.equal(ledger.overview.overall.modelCalls, 1);
      assert.equal(ledger.overview.purposes.memory.totalTokens, 26);
      assert.equal(ledger.overview.purposes.answer.totalTokens, 0);
      assert.ok(ledger.events.every(r => r.runId === null));
      assert.ok(!JSON.stringify(ledger).includes('private-'));
    }
    assert.equal(extraction.overview.overall.nonStopFinishes, 1);
    assert.equal(extraction.events.at(-1)?.fields['outcome'], 'failed');
    assert.equal(background.manifest.scope, 'memory');
    assert.equal(background.events.at(-1)?.fields['outcome'], 'stored');
    assert.equal((background.events.at(-1)?.fields['sources'] as unknown[]).length, 2);
  } finally {
    store.close();
    rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
});

const scope = { userId: 'user', agentId: 'agent', projectScope: 'project' };
const config = { ...DEFAULT_MEMORY_CONFIG, enabled: true };
const read = (store: MemoryStore) => buildMemoryInjection({ store, config, scope, sessionId: 'reader' })?.text ?? '';
const merge = (store: MemoryStore, model: MemoryModel) =>
  runPhase2({ store, config, scope, model, signal: new AbortController().signal });

test('retraction hides unsupported summary prose across restarts and consolidation preserves independent notes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-retract-'));
  let store = MemoryStore.open({ dataDir: dir });
  try {
    const old = store.addNote({ scope: { ...scope, projectScope: 'global' }, kind: 'remember',
      sessionId: null, text: 'EVIDENCE-OLD' });
    const valid = store.addNote({ scope, kind: 'remember', sessionId: null, text: 'PRESERVE' });
    let calls = 0;
    const model: MemoryModel = { async complete(request) {
      calls++;
      assert.ok(request.user.includes('PRESERVE'));
      if (calls === 1) {
        assert.ok(request.user.includes('EVIDENCE-OLD'));
        return MINIMAL_SUMMARY + '- DERIVED-CLAIM\n';
      }
      assert.doesNotMatch(request.user, /DERIVED-CLAIM|EVIDENCE-OLD/);
      return MINIMAL_SUMMARY + '- CURRENT-CLAIM\n';
    } };
    assert.equal(await merge(store, model), 'updated');
    assert.match(read(store), /DERIVED-CLAIM/);
    assert.ok(store.retractNote(old.noteId));
    for (let pass = 0; pass < 2; pass++) {
      if (pass) { store.close(); store = MemoryStore.open({ dataDir: dir }); }
      assert.doesNotMatch(read(store), /DERIVED-CLAIM|EVIDENCE-OLD/);
      assert.match(read(store), /PRESERVE/);
    }
    assert.equal(await merge(store, model), 'updated');
    assert.match(read(store), /CURRENT-CLAIM/);
    assert.equal(await merge(store, model), 'unchanged');
    assert.ok(store.retractNote(valid.noteId));
    assert.equal(read(store), '');
    assert.equal(await merge(store, model), 'updated');
    assert.equal(calls, 2, 'no request for unchanged or empty inputs');
    assert.equal(read(store), '');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
});

test('a stale consolidation cannot overwrite a replacement or consume the next claim, even with tracing off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-fence-'));
  const store = MemoryStore.open({ dataDir: dir });
  try {
    const first = store.addNote({ scope, kind: 'remember', sessionId: null, text: 'ONE-WAY' });
    const outcome = await merge(store, { async complete() {
      assert.ok(store.retractNote(first.noteId));
      store.addNote({ scope, kind: 'remember', sessionId: null, text: 'REPLACEMENT' });
      return MINIMAL_SUMMARY + '- SUPERSEDED';
    } });
    assert.equal(outcome, 'superseded');
    assert.equal(store.summary(scope), null);
    assert.equal(store.baselineItems(scope).length, 0);
    assert.match(read(store), /REPLACEMENT/);
    assert.equal(await merge(store, { async complete(request) {
      assert.doesNotMatch(request.user, /ONE-WAY|SUPERSEDED/);
      return MINIMAL_SUMMARY + '- NEW';
    } }), 'updated');
    assert.match(read(store), /NEW/);
    assert.doesNotMatch(read(store), /ONE-WAY|SUPERSEDED/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
});

test('a pre-fix database with a fresh-looking signature and a withdrawn source is unsafe to inject', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-legacy-memory-'));
  const store = MemoryStore.open({ dataDir: dir });
  try {
    const note = store.addNote({ scope, kind: 'remember', sessionId: null, text: 'HISTORICAL' });
    const owner = store.claimPhase2(scope, 60);
    assert.ok(owner);
    assert.ok(store.retractNote(note.noteId));
    assert.ok(store.finishPhase2Success(scope, owner, { signature: 'pre-fix',
      items: [{ kind: 'note', id: note.noteId, hash: 'old', label: 'note' }], text: MINIMAL_SUMMARY + '- OLD-CLAIM' }));
    assert.ok(store.summary(scope)?.text.includes('OLD-CLAIM'));
    assert.equal(read(store), '');
    let reason = '';
    buildMemoryInjection({ store, config, scope, sessionId: 'new', onSelection: v => { reason = v.state; } });
    assert.equal(reason, 'source_missing');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
});

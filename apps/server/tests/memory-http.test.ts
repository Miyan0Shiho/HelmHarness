import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider, ProviderEvent } from '@helmharness/runtime';
import { createHttpServer, type FrontendTransport } from '../src/http.ts';
import { createHarnessService } from '../src/service.ts';
import { SettingsStore } from '../src/settings.ts';
import { openHarnessStore } from '../src/storage/index.ts';
import type { MemoryModel } from '../src/memory/index.ts';

async function until(check: () => Promise<boolean>) {
  for (let n = 0; n < 400; n += 1) {
    if (await check()) return;
    await delay(5);
  }
  throw new Error('Timed out waiting for condition.');
}

test('memory REST routes work without a model, enforce origin policy, and support full CRUD/trace/consolidate lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-memory-http-'));
  const dataDir = join(dir, '.data');
  let forwarded = 0;
  const frontend: FrontendTransport = {
    async handleHttp(_req, res) { forwarded += 1; res.end('unexpected'); },
    attach: () => () => {},
    async close() {},
  };

  const provider: Provider = {
    id: 'http-mem-provider',
    async *stream(): AsyncIterable<ProviderEvent> {
      yield { type: 'turn', message: { role: 'assistant', content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' }, usage: null };
    },
  };
  const memoryModel: MemoryModel = {
    async complete(req) {
      if (req.system.includes('rollout_summary')) {
        return JSON.stringify({ rollout_slug: 'http-test', rollout_summary: 'User prefers dark theme in local tools.' });
      }
      const m = /## rollout_summaries\/([^\n]+)\nthread_id=([^\n]+)/.exec(req.user);
      const pointer = m ? `- rollout_summaries/${m[1]} — dark theme preference; thread_id=${m[2]}` : '';
      return `v1\n\n## User Profile\n\n## User preferences\n- Prefers dark theme.\n\n## General Tips\n\n## What's in Memory\n${pointer}\n`;
    },
  };

  let db = await openHarnessStore({ dataDir });
  let service = createHarnessService({
    store: db.store,
    settings: new SettingsStore({ dataDir, environment: {} }),
    dataDir,
    defaultWorkspace: dir,
    demo: false,
    providerFactory: () => provider,
    memory: { modelFactory: () => memoryModel },
  });
  let app = createHttpServer({ service, frontend });

  try {
    // 1. Read-only status works when disabled and unconfigured; does not fall through to DSH.
    const statusRes = await app.inject({ url: '/api/memory/status' });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.json().config.enabled, false);
    assert.equal(forwarded, 0);

    // Foreign Origin rejected with 403.
    const denied = await app.inject({
      method: 'PUT',
      url: '/api/memory/config',
      headers: { origin: 'https://evil.example' },
      payload: { enabled: true },
    });
    assert.equal(denied.statusCode, 403);

    // 2. Enable memory via REST (default 6h idle window prevents premature background extraction) and verify persistence across restart.
    const enableRes = await app.inject({ method: 'PUT', url: '/api/memory/config', payload: { enabled: true } });
    assert.equal(enableRes.statusCode, 200);
    assert.equal(enableRes.json().enabled, true);

    const session = await service.createSession({ title: 'Dark theme chat' });
    await service.submit({ sessionId: session.sessionId, requestId: 'm1', text: '我偏好本地工具使用深色主题。' });
    await until(async () => (await service.getSession({ sessionId: session.sessionId })).activity.kind === 'idle');

    // 3. Consolidate via REST.
    const consolidateRes = await app.inject({ method: 'POST', url: '/api/memory/consolidate', payload: { forceIdle: true } });
    assert.equal(consolidateRes.statusCode, 200, consolidateRes.body);
    assert.equal(consolidateRes.json().withOutput, 1);
    assert.equal(consolidateRes.json().phase2, 'updated');

    // 4. Inspect outputs, verbatim sourceQuotes, search, edit, notes, session flags.
    const outputsRes = await app.inject({ url: `/api/memory/outputs?sessionId=${session.sessionId}` });
    assert.equal(outputsRes.statusCode, 200);
    assert.equal(outputsRes.json().outputs.length, 1);

    const detailRes = await app.inject({ url: `/api/memory/outputs/${session.sessionId}` });
    assert.equal(detailRes.statusCode, 200);
    assert.equal(detailRes.json().sourceQuotes.length, 1);
    assert(detailRes.json().sourceQuotes[0].text.includes('深色主题'));

    const searchRes = await app.inject({ url: `/api/memory/search?sessionId=${session.sessionId}&q=dark` });
    assert.equal(searchRes.statusCode, 200);
    assert.equal(searchRes.json().hits.length, 1);

    const editRes = await app.inject({
      method: 'PUT',
      url: `/api/memory/outputs/${session.sessionId}`,
      payload: { summary: 'User explicitly prefers dark theme (edited).' },
    });
    assert.equal(editRes.statusCode, 200);
    assert.equal(editRes.json().output.provenance, 'user_edited');

    const noteRes = await app.inject({
      method: 'POST',
      url: '/api/memory/notes',
      payload: { kind: 'remember', text: '回答尽量精简', scope: 'global' },
    });
    assert.equal(noteRes.statusCode, 201);
    const noteId = noteRes.json().note.noteId as string;

    const retractRes = await app.inject({ method: 'DELETE', url: `/api/memory/notes/${noteId}` });
    assert.equal(retractRes.statusCode, 200);
    assert.equal(retractRes.json().retracted, true);

    const sessMemRes = await app.inject({
      method: 'PUT',
      url: `/api/sessions/${session.sessionId}/memory`,
      payload: { use: false },
    });
    assert.equal(sessMemRes.statusCode, 200);
    assert.equal(sessMemRes.json().flags.use, false);

    // 5. Delete output via REST, then restart and confirm config persisted & output remains gone.
    const delRes = await app.inject({ method: 'DELETE', url: `/api/memory/outputs/${session.sessionId}` });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().deleted, true);

    await app.close();
    await service.close();
    db.close();

    db = await openHarnessStore({ dataDir });
    service = createHarnessService({
      store: db.store,
      settings: new SettingsStore({ dataDir, environment: {} }),
      dataDir,
      defaultWorkspace: dir,
      demo: false,
      providerFactory: () => provider,
      memory: { modelFactory: () => memoryModel },
    });
    app = createHttpServer({ service, frontend });

    const restartedStatus = await app.inject({ url: '/api/memory/status' });
    assert.equal(restartedStatus.json().config.enabled, true);
    assert.equal(restartedStatus.json().counts.outputs, 0);

    // Clear all returns 200.
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/memory' })).statusCode, 200);
    assert.equal(forwarded, 0);
  } finally {
    await app.close();
    await service.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

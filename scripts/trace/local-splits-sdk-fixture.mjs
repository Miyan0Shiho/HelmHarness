/** Synthetic SDK replay for tests. Call serially in an isolated Node process. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createApplication } from '../../apps/server/src/application.ts';
import { recording } from './record.mjs';

function call(index, name, input) {
  return { index, type: 'function', id: 'offline-' + name + '-' + index,
    function: { name, arguments: JSON.stringify(input) } };
}

async function idle(service, sessionId) {
  const approved = new Set();
  for (let i = 0; i < 1000; i++) {
    const view = await service.getSession({ sessionId });
    if (view.activity.kind === 'idle') return;
    for (const r of view.approvals) {
      if (approved.has(r.approvalId)) continue;
      if (r.toolName !== 'write_file' || !['report.md', 'selection.csv'].includes(r.input?.path))
        throw Error('UNEXPECTED_APPROVAL');
      approved.add(r.approvalId);
      await service.approve({ approvalId: r.approvalId, decision: 'approve' });
    }
    await delay(10);
  }
  throw Error('OFFLINE_RUN_TIMEOUT');
}

export async function sdkRecording({ existing = false, includeInputs = true, writeAfter = false, splitRow,
  trailingTerminators = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hh-summary-cut-')), sessionId = randomUUID();
  const dataDir = join(root, 'data'), workspace = join(root, 'ws');
  const options = { dataDir, workspace, webRoot: root, worktreeRoot: join(root, 'branches'),
    ...(splitRow === 'legacy' ? { runtimeConfig: { compaction: { summarySplit: 'legacy' } } } : {}),
    environment: { HELMHARNESS_API_KEY: 'offline-fixture-only' },
    instructions: { userInstructionFiles: [], userSkillDirectories: [] } };
  const target = 'CD202 vol-02.csv 第 812 行';
  const shortened = 'source_line,code\n12,CD202';
  const outputs = [
    ...(existing ? [{ content: 'earlier acknowledgement' }] : []),
    { tool_calls: ['vol-01.csv', 'vol-02.csv'].map((path, i) => call(i, 'read_file', { path })) },
    { tool_calls: [call(0, 'write_file', { path: 'report.md', content: target })] },
    { content: 'Data 3 rows or 5 rows\n' + target },
    { content: 'recent remainder' },
    ...(writeAfter ? [
      { content: 'summary' }, ...(!splitRow ? [{ content: 'summary' }] : []),
      { content: 'Recorded value 12 for CD202.' },
      { tool_calls: [{ ...call(0, 'write_file', { path: 'selection.csv', content: shortened }), id: 'offline-selection' }] },
      { content: 'Saved the selection.' },
    ] : []),
  ];
  const previousFetch = globalThis.fetch, connect = Socket.prototype.connect;
  let app, stop, calls = 0, connections = 0;
  try {
    // Keep the default provider, adapter, SDK serialization and observers.
    // Replace the actual transport unconditionally, before starting any host.
    Socket.prototype.connect = function () { connections++; throw Error('OFFLINE_ONLY'); };
    globalThis.fetch = async () => {
      const delta = outputs[calls++] ?? { content: 'summary' };
      const frames = [
        { choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
      ];
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    };
    mkdirSync(workspace);
    const head = 'source_line,code,value\n';
    // By default one physical row spans three requests and the torn number
    // is in a value. In the two-request contrast put a labelled source row
    // across the old scalar boundary. Both arms have identical file bytes.
    const body = splitRow ? '813,CD203,' + 'x'.repeat(928) + '\n812,CD202,' + 'y'.repeat(551)
      : '812,CD202,' + 'x'.repeat(1100) + ':812:' + 'y'.repeat(385);
    writeFileSync(join(workspace, 'vol-01.csv'), head + body + (trailingTerminators ? '\n' : ''));
    writeFileSync(join(workspace, 'vol-02.csv'), head + '824,CD233,y\n825,CD244,z' + (trailingTerminators ? '\r\n' : ''));

    async function send(text) {
      await app.service.submit({ sessionId, text, requestId: randomUUID() });
      await idle(app.service, sessionId);
    }
    if (existing) {
      app = await createApplication(options);
      await app.service.createSession({ sessionId, title: 'existing' });
      await send('earlier history');
      await app.close();
      app = undefined;
    }
    const host = recording({ sessionId, includeInputs, log: () => {} });
    app = await createApplication({ ...options, localRecording: host.open(dataDir, root) });
    stop = host.watch(app.service);
    if (!existing) await app.service.createSession({ sessionId, title: 'new' });
    else await setImmediate(); // Allow watch() to bind its initial trace waterline.
    await send('Read two source tables.');
    await send('z'.repeat(1900)); // Keep a recent tail outside the compacted prefix.
    app.service.updateSettings({ provider: { maxOutputTokens: 1024, contextWindow: 1024 + 512 + 384 } });
    await app.service.compact({ sessionId, requestId: randomUUID() });
    await idle(app.service, sessionId);
    if (writeAfter) {
      app.service.updateSettings({ provider: { maxOutputTokens: 8192, contextWindow: 1_048_576 } });
      await send('Save the value from the summary.');
    }
    await stop();
    const trace = await app.service.exportTrace({ sessionId });
    const packet = readFileSync(host.output, 'utf8').match(/id="packet"[^>]*>([^<]+)/)[1];
    const frame = JSON.parse(Buffer.from(packet, 'base64'));
    const rows = frame.data.events.filter(e => e.kind === 'provider.finished').map(e => ({
      seq: e.traceSeq, purpose: e.purpose, partial: !e.fields.validTerminal || e.fields.finish === 'length',
      saved: frame.local[e.traceSeq],
    }));
    const written = readFileSync(join(workspace, 'report.md'), 'utf8') === target;
    const shortenedOnDisk = writeAfter && readFileSync(join(workspace, 'selection.csv'), 'utf8') === shortened;
    return { trace, frame, rows, calls, connections, written, shortenedOnDisk };
  } finally {
    try {
      try { await stop?.(); } finally { await app?.close(); }
    } finally {
      Socket.prototype.connect = connect;
      globalThis.fetch = previousFetch;
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

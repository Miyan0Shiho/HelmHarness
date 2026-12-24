/** Actual restart boundaries with a private temporary workspace. No external model or shell. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createDeepSeekProvider, createRuntime, type DiagnosticPort } from '@helmharness/runtime';
import { CheckpointManager } from '../../src/checkpoints/manager.ts';
import { wrapToolsWithCheckpoints } from '../../src/checkpoints/wrapper.ts';
import { TraceStore } from '../../src/observability/trace-store.ts';
import { createHarnessService } from '../../src/service.ts';
import { SettingsStore } from '../../src/settings.ts';
import { openHarnessStore } from '../../src/storage/index.ts';

export const faultModes = ['before_write', 'after_write', 'headers', 'tool_fragment', 'usage', 'approval', 'after_checkpoint'] as const;
type Mode = typeof faultModes[number] | 'throw_and_restore';
interface Setup {
  sessionId: string; requestId: string; workspace: string; dataDir: string; mode: Mode;
}
const name = 'ledger.txt';
const original = 'INITIAL-AA';
const marker = 'WRITTEN-BB';
const overwritten = 'SECOND-CC';
const review = (sessionId: string) => ({
  review: { sessionId, expiresAt: Date.now() + 60_000,
    markers: [name, original, marker, overwritten].map(literal => ({ label: literal, literal })) },
});

async function execute(setup: Setup) {
  const { sessionId, requestId, workspace, dataDir, mode } = setup;
  const db = await openHarnessStore({ dataDir });
  await db.store.createSession({ sessionId, cwd: workspace });
  const traces = new TraceStore(dataDir, review(sessionId));
  traces.record({ sessionId }, 'session.opened', () => ({ origin: 'fixture' }));
  const manager = new CheckpointManager({ dataDir, diagnostics: traces });
  const diagnostics: DiagnosticPort = { record(scope, kind, fields) {
    traces.record(scope, kind, fields);
    if (mode === 'headers' && kind === 'transport.headers') process.exit(86);
    if (mode === 'tool_fragment' && kind === 'provider.progress') process.exit(86);
    if (mode === 'usage' && kind === 'usage.observed') process.exit(86);
    if (mode === 'after_checkpoint' && kind === 'tool.returned') process.exit(86);
  } };
  const file = join(workspace, name);
  let requests = 0;
  let writes = 0;
  const sendMark = (fact: string) => parentPort?.postMessage(fact);
  const runtime = createRuntime({
    store: db.store, diagnostics,
    config: { model: 'offline', maxProviderRetries: 0, maxSteps: 4 },
    provider: createDeepSeekProvider({
      apiKey: 'synthetic-test-only', baseURL: 'https://invalid.example', maxRetries: 0,
      fetch: async () => {
        sendMark('request');
        const n = requests++;
        const end = n > 1;
        const delta = end ? { content: 'done' } : { tool_calls: [{
          index: 0, id: randomUUID(), type: 'function', function: { name: 'write_file',
            arguments: mode === 'tool_fragment' ? '{"path":' : JSON.stringify({ path: name, content: n === 0 ? marker : overwritten }) },
        }] };
        const response = [
          { choices: [{ index: 0, delta, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: end ? 'stop' : 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 23, total_tokens: 123 } },
        ];
        return new Response([...response.map(row => 'data: ' + JSON.stringify(row)), 'data: [DONE]', ''].join('\n\n'),
          { headers: { 'content-type': 'text/event-stream' } });
      },
    }),
    tools: wrapToolsWithCheckpoints({
      list: () => [{ name: 'write_file', description: 'Write fixture', requiresApproval: mode === 'approval',
        inputSchema: { type: 'object' } }],
      async prepare(call, input) { return { call, input }; },
      async execute(prepared) {
        sendMark('execute');
        if (mode === 'before_write') process.exit(86);
        const content = (prepared.input as { content: string }).content;
        writeFileSync(file, content);
        writes++;
        sendMark('write');
        if (mode === 'after_write') process.exit(86);
        if (mode === 'throw_and_restore' && writes === 1) throw new Error('Injected failure after changing the file');
        return { content: 'ok', isError: false };
      },
    }, manager, { sessionId, cwd: workspace }),
  });
  runtime.subscribe(({ event }) => {
    if (mode === 'approval' && event.type === 'approval.requested') {
      // Give the listening journal observer the same event. Do not answer the approval.
      setImmediate(() => process.exit(86));
    }
  });
  try {
    const handle = await runtime.submit({ sessionId, requestId, text: 'update ledger' });
    const result = await handle.done;
    assert.equal(mode, 'throw_and_restore', 'fixture missed crash point');
    assert.equal(result.status, 'completed');
    assert.equal(readFileSync(file, 'utf8'), overwritten);
    const checkpoint = manager.listCheckpoints(sessionId, workspace)[0]!;
    writeFileSync(file, 'EXTERNAL');
    const restore = { sessionId, cwd: workspace, checkpointId: checkpoint.checkpointId, scope: 'stage' as const };
    assert.throws(() => manager.restore(restore), { code: 'CHECKPOINT_CONFLICT' });
    assert.equal(readFileSync(file, 'utf8'), 'EXTERNAL');
    const applied = manager.restore({ ...restore, force: true });
    assert.equal(readFileSync(file, 'utf8'), original);
    return { bundle: traces.export({ sessionId }, await db.store.lastEventSeq(sessionId)),
      control: { requests, writes, conflict: true, restored: applied.restored, threwAfterWrite: true, outcome: result.status } };
  } finally {
    await runtime.close(); manager.close(); traces.close(); db.close();
  }
}
if (!isMainThread && workerData?.fixture === 'trace-effects') await execute(workerData.setup as Setup);

export async function effects(mode: Mode) {
  const base = realpathSync(tmpdir());
  const root = mkdtempSync(join(base, 'helm-crash-'));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  const sessionId = randomUUID(), requestId = randomUUID();
  const setup = { sessionId, requestId, workspace, dataDir, mode };
  mkdirSync(join(root, '.git'));
  mkdirSync(workspace);
  const file = join(workspace, name);
  writeFileSync(file, original);
  try {
    if (mode === 'throw_and_restore') return await execute(setup);
    const marks: string[] = [];
    const exitCode = await new Promise<number>((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { fixture: 'trace-effects', setup } });
      const deadline = setTimeout(() => { void worker.terminate(); reject(new Error('Crash fixture stalled')); }, 15_000);
      worker.on('message', (mark: string) => marks.push(mark));
      worker.on('error', reject);
      worker.on('exit', code => { clearTimeout(deadline); resolve(code); });
    });
    assert.equal(exitCode, 86);
    const changed = readFileSync(file, 'utf8') === marker;
    assert.equal(changed, mode === 'after_write' || mode === 'after_checkpoint');
    const db = await openHarnessStore({ dataDir });
    let extraRequests = 0;
    const service = createHarnessService({
      store: db.store, dataDir, defaultWorkspace: workspace, settings: new SettingsStore({ dataDir, environment: {} }),
      trace: review(sessionId), runtimeConfig: { maxProviderRetries: 0 }, toolAllowlist: [],
      providerFactory: () => ({ id: 'disallow', async *stream() { extraRequests++; throw new Error('No replay allowed'); } }),
      memory: { initialConfig: { enabled: false }, modelFactory: () => null, environment: {} },
    });
    try {
      const before = await db.store.lastEventSeq(sessionId);
      const result = await service.submit({ sessionId, requestId, text: 'update ledger' });
      const after = await db.store.lastEventSeq(sessionId);
      assert.equal(result.duplicate, true);
      assert.equal(result.run.status, 'interrupted');
      assert.equal(before, after);
      assert.equal(extraRequests, 0);
      const count = (label: string) => marks.filter(x => x === label).length;
      return { bundle: await service.exportTrace({ sessionId }), control: {
        requests: count('request'), executions: count('execute'), writes: count('write'),
        changed, duplicate: result.duplicate, extraRequests, extraEvents: after - before, outcome: result.run.status,
      } };
    } finally { await service.close(); db.close(); }
  } finally {
    if (dirname(root) !== base || realpathSync(root) !== root) throw new Error('Unexpected fixture root');
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

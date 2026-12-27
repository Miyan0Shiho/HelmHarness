/** Offline soak at the normal window and metadata quota. Enumerate package facts
 * in one session. Never execute, install or send an audited dependency. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider, estimateTokens, type Provider, type RunRecord } from '../../packages/runtime/dist/index.js';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { collectTraceArchive } from '../../apps/web/src/lib/trace-archive.ts';
import { fixture } from './run-case.ts';
import { lockDigest } from './release-workflow.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const text = readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
assert.equal(sha(text), lockDigest);
const yaml = createRequire(new URL('../../apps/server/package.json', import.meta.url))('yaml');
const lock = yaml.parse(text) as { packages: Record<string, { os?: string[]; cpu?: string[];
  engines?: { node?: string }; hasBin?: boolean }> };
const pins = Object.keys(lock.packages).sort();
assert.equal(pins.length, 546);
const size = 21;
const key = (n: number) => 'R' + String(n).padStart(3, '0');
const output = (n: number) => 'review-' + key(n) + '.tsv';
const header = 'ref\tpackage\tos\tcpu\tnode\tbin\n';
const facts = pins.map((pin, i) => {
  const p = lock.packages[pin]!;
  assert.match(pin, /^(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+$/);
  const row = [key(i + 1), pin, p.os?.join(',') ?? '*', p.cpu?.join(',') ?? '*',
    p.engines?.node ?? '-', p.hasBin ? '1' : '0'].join('\t');
  assert.ok(!/[\r\n]/.test(row) && row.length < 400);
  return row;
});

interface Line { role: string; content?: string | null }
interface Choice { name: 'read_file' | 'write_file'; path: string; content?: string }

// Only the current model-facing messages are available to this state machine.
function choose(messages: Line[]): Choice | null {
  const marker = messages.findLastIndex(m => m.role === 'user');
  const range = /^Inspect (\d+)-(\d+) /.exec(String(messages[marker]?.content));
  assert.ok(range);
  const start = Number(range[1]), end = Number(range[2]), path = output(start);
  const rows = new Map<string, string>();
  let saved = false, readBack: string | undefined;
  for (const m of messages.slice(marker + 1)) {
    if (m.role !== 'tool' || !m.content) continue;
    if (m.content.startsWith('Wrote ') && m.content.endsWith(' to ' + path)) saved = true;
    if (m.content.startsWith(path + ' — lines ')) readBack = m.content;
    for (const result of m.content.matchAll(/^CARD (R\d+)(\t[^\r\n]+)$/gm)) rows.set(result[1]!, result[1]! + result[2]!);
  }
  const records = [];
  for (let i = start; i <= end; i++) {
    const value = rows.get(key(i));
    if (!value) return { name: 'read_file', path: key(i) + '.txt' };
    records.push(value);
  }
  const table = header + records.join('\n') + '\n';
  if (!saved) return { name: 'write_file', path, content: table };
  if (!readBack) return { name: 'read_file', path };
  const lines = records.length + 1;
  assert.equal(readBack, path + ' — lines 1-' + lines + ' of ' + lines + '\n' + table,
    'Readback disagrees with the source receipts');
  return null;
}

const args = process.argv.slice(2);
const selected = args.find(s => s.startsWith('--out='))?.slice(6);
const sheets = Number(args.find(s => s.startsWith('--sheets='))?.slice(9) ?? pins.length / size);
assert.ok(selected && Number.isSafeInteger(sheets) && sheets >= 1 && sheets <= pins.length / size);
const measure = args.find(s => s.startsWith('--measure='))?.slice(10);
assert.ok(args.every(s => /^(?:--out=.+|--sheets=\d+|--archive|--measure=(?:off|metadata))$/.test(s)));
assert.equal(new Set(args.map(a => a.split('=')[0])).size, args.length);
assert.ok(!measure || !args.includes('--archive'), 'The paired measurement excludes exports');
const out = resolve(selected);
mkdirSync(out, { recursive: false, mode: 0o700 });
const write = (file: string, data: unknown) => {
  const content = JSON.stringify(data);
  writeFileSync(join(out, file), content, { flag: 'wx', mode: 0o600 });
  return { bytes: Buffer.byteLength(content), sha256: sha(content) };
};
const files = Object.fromEntries(facts.slice(0, size * sheets).map((row, i) =>
  [key(i + 1) + '.txt', 'CARD ' + row + '\n']));
const dir = fixture({ id: 'endurance', files, prompt: 'Inspect packages', answer: '', replay: [] });
const { workspace, dataDir } = dir;
const scope = { sessionId: randomUUID() };
const observed: { bytes: number; messages: number; prompt: number; tool: string | null; tokens: number }[] = [];
let error: unknown;
globalThis.fetch = async () => { throw new Error('Network disabled'); };
const provider: Provider = {
  id: 'deepseek-chat-completions',
  stream(request, options) {
    return createDeepSeekProvider({
      apiKey: 'offline-fixture', baseURL: 'https://invalid.example', maxRetries: 0, maxOutputTokens: 8192,
      fetch: async (_url, init) => {
        try {
          assert.ok(typeof init?.body === 'string');
          const body = init.body;
          options.observer?.forwarded?.(body, 'replay', 'unchanged');
          const input = JSON.parse(body);
          assert.ok(input.tools?.length, 'Unexpected compaction before normal window');
          const op = choose(input.messages);
          const delta = op ? { tool_calls: [{ index: 0, id: 'trial' + (observed.length + 1), type: 'function',
            function: { name: op.name, arguments: JSON.stringify({ path: op.path, content: op.content }) } }] }
            : { content: 'Readback checked.' };
          const prompt = estimateTokens(body);
          const completion = estimateTokens(JSON.stringify(delta));
          observed.push({ bytes: Buffer.byteLength(body), messages: input.messages.length, prompt,
            tool: op?.name ?? null, tokens: prompt + completion });
          const chunks = [
            { choices: [{ index: 0, delta, finish_reason: op ? 'tool_calls' : 'stop' }] },
            { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } },
          ];
          return new Response(chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } });
        } catch (caught) { error = caught; throw caught; }
      },
    }).stream(request, options);
  },
};

async function open() {
  const db = await openHarnessStore({ dataDir });
  const service = createHarnessService({
    dataDir, store: db.store, defaultWorkspace: workspace, settings: new SettingsStore({ dataDir, environment: {} }),
    instructions: { userSkillDirectories: [], userInstructionFiles: [] },
    memory: { initialConfig: { enabled: false }, environment: {}, modelFactory: () => null },
    executionPolicy: { network: 'off', mode: 'full-access' }, toolAllowlist: ['read_file', 'write_file'],
    providerFactory: () => provider,
    ...(measure ? { trace: { enabled: measure === 'metadata' } } : {}),
  });
  return { service, db: db.store, async close() { try { await service.close(); } finally { db.close(); } } };
}
const began = performance.now();
const slices = [];
const snapshots = [];
let app: Awaited<ReturnType<typeof open>> | null = null;
try {
  app = await open();
  await app.service.createSession({ ...scope, title: 'Local package inventory' });
  for (let i = 0; i < sheets; i++) {
    const first = 1 + i * size;
    const name = output(first);
    const expected = header + facts.slice(first - 1, first + size - 1).join('\n') + '\n';
    const input = { ...scope, requestId: 'sheet-' + i,
      text: 'Inspect ' + first + '-' + (first + size - 1) + ' for the package inventory. Save and check ' + name + '.' };
    const start = performance.now();
    const launched = await app.service.submit(input);
    const run = { ...scope, runId: launched.run.runId };
    let approvals = 0;
    for (;;) {
      if (error) throw error;
      const current: RunRecord | null = await app.db.getRun(run.runId);
      assert.ok(current && performance.now() < start + 120000, 'Run timed out');
      if (current.status === 'completed') break;
      if (current.status === 'awaiting_approval') {
        for (const a of await app.db.listPendingApprovals(scope.sessionId)) {
          assert.equal(a.toolName, 'write_file');
          const body = a.input as { path: string; content: string };
          assert.equal(body.path, name);
          assert.equal(body.content, expected);
          assert.equal(++approvals, 1);
          await app.service.approve({ approvalId: a.approvalId, decision: 'approve' });
        }
      } else assert.ok(['queued', 'running'].includes(current.status), 'Unexpected outcome ' + current.status);
      await delay(5);
    }
    const runMs = performance.now() - start;
    assert.equal(approvals, 1);
    assert.equal(readFileSync(join(workspace, name), 'utf8'), expected);
    assert.equal(observed.length, (i + 1) * (size + 3));
    const query = performance.now();
    const session = await app.service.getTrace(scope);
    const one = await app.service.getTrace(run);
    const queryMs = performance.now() - query;
    if (measure) {
      assert.equal(session.mode, measure);
      assert.equal(session.overall.modelCalls, measure === 'metadata' ? observed.length : 0);
      assert.equal(one.overall.modelCalls, measure === 'metadata' ? size + 3 : 0);
      assert.equal(session.removed, 0);
      if (measure === 'metadata') assert.deepEqual(session.gaps, []);
      else assert.equal(session.rows, 0);
    }
    const entry = { sheet: i + 1, runMs, queryMs, calls: observed.length, messages: observed.at(-1)!.messages,
      retainedCalls: session.overall.modelCalls, retainedTokens: session.overall.totalTokens,
      first: session.firstSeq, through: session.through, rows: session.rows, dropped: session.dropped,
      removed: session.removed, gaps: session.gaps, runRows: one.rows, runCalls: one.overall.modelCalls,
      runGaps: one.gaps, newestBytes: observed.at(-1)!.bytes, report: sha(expected),
    };
    console.log(JSON.stringify(entry));
    slices.push(entry);
    assert.equal(session.dropped, 0);
    if (!measure && (i === 0 || i === sheets - 1 || i === Math.floor(sheets / 2) - 1)) {
      const own = await app.service.exportTrace(run);
      const details = write('sheet-' + (i + 1) + '.json', own);
      snapshots.push({ sheet: i + 1, ...details,
        manifestsOmitted: own.events.filter(e => e.fields['manifestOmitted']).length });
    }
    if (i === Math.floor(sheets / 2) - 1) {
      await app.close();
      app = null;
      app = await open();
      assert.ok((await app.service.submit(input)).duplicate);
      assert.equal(observed.length, (i + 1) * (size + 3));
    }
  }
  for (const [name, fact] of Object.entries(files)) assert.equal(readFileSync(join(workspace, name), 'utf8'), fact);
  const summary = { source: 'offline', policy: 'deterministic', lockDigest, sheets, packageRows: sheets * size,
    calls: observed.length, bytes: observed.reduce((n, r) => n + r.bytes, 0),
    fixtureUnits: observed.reduce((n, r) => n + r.tokens, 0), elapsedMs: performance.now() - began,
    ...(measure ? { measure } : {}),
    sqliteBytes: measure === 'off' ? 0 : statSync(join(dataDir, 'diagnostics.sqlite')).size,
    snapshots, slices };
  write('result.json', summary);
  write('traffic.json', observed);
  if (args.includes('--archive')) {
    const started = performance.now();
    const service = app.service;
    const top = await service.getTrace(scope);
    assert.equal(top.overall.modelCalls, observed.length);
    assert.equal(top.overall.totalTokens, summary.fixtureUnits);
    assert.equal(top.removed, 0);
    assert.deepEqual(top.gaps, []);
    if ((top.eventBytes ?? 0) > 72 * 1024 ** 2) {
      await assert.rejects(service.exportTrace(scope), { code: 'TRACE_TOO_LARGE' });
    }
    const archive = await collectTraceArchive(top, after => service.exportTrace({ ...scope, through: top.through, after }));
    const bytes = Buffer.from(await archive.arrayBuffer());
    writeFileSync(join(out, 'archive.jsonl.gz'), bytes, { flag: 'wx', mode: 0o600 });
    const result = { archive: archive.size, eventBytes: top.eventBytes, elapsedMs: performance.now() - started,
      sha256: createHash('sha256').update(bytes).digest('hex') };
    write('archive-meta.json', result);
    console.log(JSON.stringify(result));
  }
} finally {
  try { await app?.close(); } finally { dir.dispose(); }
}

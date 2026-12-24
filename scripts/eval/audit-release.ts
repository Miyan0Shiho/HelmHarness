/** Local-only release handover. Real application, provider encoding, SSE parser,
 * workspace, permissions and store. The downstream is a deterministic function. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepSeekProvider, estimateTokens, type Provider } from '../../packages/runtime/dist/index.js';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { createHarnessService } from '../../apps/server/src/service.ts';
import type { SessionObservabilityView } from '../../apps/server/src/observability/index.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { fixture } from './run-case.ts';
import { saveTrace } from './trace-fixtures.ts';
import { respond } from './release-responder.ts';
import { allowed, candidate, drafts, files, inputs, labels, lockDigest, prompts, replacement, reviewed, revision } from './release-workflow.ts';

const variants = {
  standard: { window: 1_048_576, result: 2000 },
  pressure: { window: 12800, result: 2000 },
  extended: { window: 12800, result: 4000 },
} as const;
type Variant = keyof typeof variants;
type Observed = { stage: number; kind: string; bytes: number; tags: string[]; tokens: number; action?: string | undefined;
  path?: string | undefined; sampled: number };
function encode(choice: ReturnType<typeof respond>, num: number, bytes: string) {
  const tool = choice.name && { index: 0, id: 'audit_' + num, type: 'function', function: {
    name: choice.name, arguments: JSON.stringify({ path: choice.path, content: choice.output }),
  } };
  const delta = tool ? { tool_calls: [tool] } : { content: choice.text };
  // Fixture units derived from text lengths, not vendor or billing tokens.
  const prompt = estimateTokens(bytes);
  const completion = estimateTokens(JSON.stringify(delta));
  const tokens = prompt + completion;
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] },
    { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: tokens } },
  ];
  const body = chunks.map(v => 'data: ' + JSON.stringify(v) + '\n\n').join('') + 'data: [DONE]\n\n';
  return { tokens, response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }) };
}
async function run(mode: Variant) {
  const settings = variants[mode];
  const dir = fixture({ id: 'release', files: inputs, prompt: prompts[0]!, answer: '', replay: [] });
  const { workspace, dataDir } = dir;
  const s = { sessionId: randomUUID() };
  const review = { ...s, expiresAt: Date.now() + 3_600_000, publicText: reviewed, publicArtifacts: allowed,
    markers: Object.entries(labels).map(([label, literal]) => ({ label, literal })) };
  const traffic: Observed[] = [];
  const decisions: { path: string; decision: 'approve' | 'deny'; size: number }[] = [];
  const verified: { id: string; bytes: number }[] = [];
  let stage = 0, changed = false, saved = 0;
  let error: unknown;
  const file = (name: string) => readFileSync(join(workspace, name), 'utf8');
  let revise: () => Promise<void>;

  const provider: Provider = {
    id: 'deepseek-chat-completions',
    stream(request, options) {
      const adapter = createDeepSeekProvider({
        baseURL: 'https://invalid.example', apiKey: 'offline-fixture', maxRetries: 0, maxOutputTokens: 8192,
        fetch: async (_url, init) => {
          try {
            const wire = init!.body;
            assert.equal(typeof wire, 'string');
            const body = String(wire);
            options.observer?.forwarded?.(body, 'replay', 'unchanged');
            const incoming = JSON.parse(body);
            const parts: string[] = incoming.messages.flatMap((m: { content?: string | null;
              tool_calls?: { function: { arguments: string } }[] }) =>
              [m.content ?? '', ...(m.tool_calls ?? []).map(c => c.function.arguments)]);
            const tags = Object.entries(labels).filter(([, marker]) => parts.some(v => v.includes(marker))).map(([label]) => label).sort();
            const compact = !incoming.tools?.length;
            const choice = respond(incoming.messages, compact);
            const { response, tokens } = encode(choice, traffic.length + 1, body);
            traffic.push({ stage, kind: compact ? 'summary' : 'answer', bytes: Buffer.byteLength(body), tags,
              tokens, action: choice.name, path: choice.path, sampled: parts.length });
            if (process.argv.includes('--debug')) console.error(mode, stage, traffic.length,
              compact ? 'compact' : (choice.path ?? 'end'), tags.includes('ROOT_FLOOR'), tags.includes('CHANGE'));
            if (!compact && !changed && existsSync(join(workspace, 'inventory.csv'))) {
              assert.equal(file('inventory.csv'), drafts[0]);
              assert.equal(choice.path, 'inventory.csv');
              changed = true;
              await revise();
            }
            return response;
          } catch (e) { error = e; throw e; }
        },
      });
      return adapter.stream(request, options);
    },
  };
  const open = async () => {
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      dataDir, store: db.store, defaultWorkspace: workspace,
      settings: new SettingsStore({ dataDir, environment: mode === 'standard' ? {} :
        { HELMHARNESS_CONTEXT_WINDOW: String(settings.window) } }),
      instructions: { userSkillDirectories: [], userInstructionFiles: [] },
      executionPolicy: { network: 'off', mode: 'full-access' }, toolAllowlist: ['read_file', 'write_file'],
      trace: { review }, runtimeConfig: mode === 'extended' ? { compaction: { maxToolResultChars: settings.result } } : {},
      memory: { initialConfig: { enabled: false, use: false, generate: false }, environment: {}, modelFactory: () => null },
      providerFactory: () => provider,
    });
    revise = async () => {
      const active = (await db.store.loadSession(s.sessionId)).activeRun;
      assert(active);
      writeFileSync(join(workspace, 'P16.txt'), replacement);
      const patch = { ...s, runId: active.runId, requestId: 'adopt-revision', text: revision };
      assert.equal((await service.steer(patch)).duplicate, false);
      assert.equal((await service.steer(patch)).duplicate, true);
    };
    return { service, async close() { try { await service.close(); } finally { db.close(); } } };
  };
  let host: Awaited<ReturnType<typeof open>> | null = null;
  try {
    host = await open();
    await host.service.createSession({ ...s, title: 'Offline release check' });
    let reopenExtra = -1;
    for (const text of prompts) {
      stage++;
      const submit = { ...s, requestId: 'release-' + stage, text };
      const start = await host.service.submit(submit);
      const until = Date.now() + 60_000;
      for (;;) {
        assert(Date.now() < until, 'Timed out');
        const view = await host.service.getSession(s);
        if (error) throw error;
        if (view.activity.kind === 'idle') break;
        for (const a of view.approvals) {
          const { path, content } = a.input as { path: string; content: string };
          const decision = path === 'candidate.md' ? 'deny' : 'approve';
          assert.equal(a.toolName, 'write_file');
          assert.equal(content, path === 'inventory.csv' ? drafts[saved++] : decision === 'deny' ? candidate : files[path]);
          decisions.push({ path, decision, size: Buffer.byteLength(content) });
          await host.service.approve({ approvalId: a.approvalId, decision });
        }
        await delay(10);
      }
      const current: SessionObservabilityView = await host.service.getObservability(s);
      const outcome = current.runs.at(-1)!;
      assert.equal(outcome.status, 'completed', JSON.stringify({ error: outcome.error?.code, step: traffic.length }));
      const body = file('inventory.csv');
      assert.equal(body, drafts[stage]);
      verified.push({ id: start.run.runId, bytes: Buffer.byteLength(body) });
      assert(!existsSync(join(workspace, 'candidate.md')));
      if (stage === 1) {
        const before = await host.service.getSession(s);
        assert.equal(file('review.md'), files['review.md']);
        const n = traffic.length;
        await host.close();
        host = null;
        host = await open();
        const repeated = await host.service.submit(submit);
        assert(repeated.duplicate && repeated.run.runId === start.run.runId);
        const after = await host.service.getSession(s);
        assert.equal(before.lastSeq, after.lastSeq);
        assert.deepEqual(before.checkpoint, after.checkpoint);
        reopenExtra = traffic.length - n;
        assert.equal(reopenExtra, 0);
      }
    }
    for (const [path, value] of Object.entries({ ...inputs, ...files, 'P16.txt': replacement })) assert.equal(file(path), value);
    assert.equal(readdirSync(workspace).length, Object.keys(inputs).length + Object.keys(files).length + 1);
    assert(changed && saved === 3);
    const result = await host.service.exportTrace(s);
    assert.deepEqual(result.overview.gaps, []);
    const control = { mode, settings, traffic, decisions, verified, reopenExtra, lockDigest, status: 'completed' };
    saveTrace('release-' + mode, result, control);
    return { mode, decisions: decisions.length, steps: prompts.map((_, i) => traffic.filter(t => t.stage === i + 1 && t.kind === 'answer').length),
      q: traffic.length, summaries: traffic.filter(t => t.kind === 'summary').length,
      rootReads: traffic.filter(t => t.path === 'release.txt').length,
      records: result.events.length, bytes: result.manifest.size, checked: verified.map(v => v.bytes) };
  } finally { try { await host?.close(); } finally { dir.dispose(); } }
}

const prior = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('No network in release exercises'); };
  for (const mode of Object.keys(variants) as Variant[]) console.log(JSON.stringify(await run(mode)));
} finally { globalThis.fetch = prior; }

/**
 * Fixed schedule, synthetic public data, no live option. The adapter records each
 * model-facing request before returning an inert reply. File tools, permission
 * decisions, summary planning, checkpoints and database reopen are real.
 */
import assert from 'node:assert/strict';
import { archivedPrompt, archivedSummary } from './archived-instructions.ts';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Provider } from '../../packages/runtime/dist/index.js';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { Budget, guardedProvider, type Call } from './transport.ts';
import { fixture } from './run-case.ts';
import { saveTrace } from './trace-fixtures.ts';
import { task, markers, prompts, drops, toolNames, note, initial, outputs, groups, localSample,
  type Frame, type Shape, type PublicSample } from './catalogue.ts';

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const archive = process.argv.find(v => v.startsWith('--packets='))?.slice('--packets='.length);
const digests = {
  complete: 'db5e059f30fd7417af5707f7ffb88f70e2aef4d4b8406295c355cf156bc4def2',
  truncated: '40421edbfdb69bb7af66a5c2e222c8d91befd47621fa477b6f543f84b21ba3c4',
};
function load(kind: keyof typeof digests): PublicSample {
  assert(archive);
  const raw = readFileSync(join(archive, kind + '.json'));
  assert.equal(sha(raw), digests[kind], 'Only the reviewed inert fixture is supported');
  const packet = JSON.parse(raw.toString('utf8'));
  assert.equal(packet.format, 1);
  assert.equal(packet.fixture, kind);
  return packet;
}

function argumentsOf(path: string | null, shape: Shape) {
  if (!path) return '{}';
  const parts = ['"path": ' + JSON.stringify(path)];
  if (shape.body !== undefined) parts.push('"content": ' + JSON.stringify(shape.body));
  if (shape.order[0] === 'content') parts.reverse();
  return '{' + parts.join(', ') + '}';
}
// Public sizing controls for these two fixed packets. Each pair is the
// difference in JSON bytes and estimated input tokens vs ASCII spaces of
// identical UTF-8 length. Use only whitespace, never attempt to recover text.
const sizing: Record<string, Record<number, readonly [number, number]>> = {
  complete: { 3: [22, 27], 4: [4, 6], 6: [14, 2], 11: [22, 48], 12: [59, 56],
    13: [10, 5], 14: [2, 1], 17: [2, 5], 18: [12, 5] },
  truncated: { 1: [2, 0], 3: [8, 2], 6: [15, 2], 11: [4, 9] },
};
function response(index: number, f: Frame, tools: { name: string; path: string | null }[], fixtureId: string) {
  assert.equal(tools.length, f.shapes?.length ?? 0);
  const calls = tools.map(({ name, path }, position) => {
    const shape = f.shapes![position]!;
    assert.equal(shape.body != null, name === 'write_file');
    return { index: position, type: 'function',
      id: ('fixture' + index + '_' + position).padEnd(shape.idChars, '0'),
      function: { name, arguments: argumentsOf(path, shape) } };
  });
  const part = (delta: object, finish_reason: string | null = null) =>
    ({ choices: [{ index: 0, delta, finish_reason }] });
  // Reproduce only the public byte count using a neutral placeholder. No
  // words or fragments of protected reasoning are needed, stored or inferred.
  const bytes = f.opaqueBytes ?? 0;
  const [escaped, delta] = (bytes && archive ? sizing[fixtureId]?.[index] : undefined) ?? [0, 0];
  const dummy = '\n'.repeat(escaped) + '\u3000'.repeat(4 * delta) + ' '.repeat(bytes - escaped - 12 * delta);
  assert.equal(Buffer.byteLength(dummy), bytes);
  const u = f.usage;
  const chunks = [
    ...(dummy ? [part({ reasoning_content: dummy })] : []),
    ...(f.cut ? [part({ tool_calls: [{ index: 0, type: 'function', id: 'incomplete',
      function: { name: 'write_file', arguments: '' } }] }, 'length')] :
      [part(calls.length ? { tool_calls: calls } : { content: f.text }, calls.length ? 'tool_calls' : 'stop')]),
    { choices: [], usage: { prompt_tokens: u.promptTokens, completion_tokens: u.completionTokens, total_tokens: u.totalTokens,
      prompt_cache_hit_tokens: u.cachedPromptTokens, prompt_cache_miss_tokens: u.cacheMissPromptTokens,
      completion_tokens_details: { reasoning_tokens: u.reasoningTokens ?? 0 } } },
  ];
  return new Response(chunks.map(v => 'data: ' + JSON.stringify(v) + '\n\n').join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface WireControl {
  stage: number; purpose: string; bytes: number; roles: string[]; labels: string[]; summaryHash: string | null;
  tokens: number; confirmed: boolean; hasLedgerMarker: boolean; sourceNotices: number[];
}
interface Decision { stage: number; target: string; decision: string; body: string }
interface Checkpoint { stage: number; paths: Record<string, string>; cut: number | null }
async function exercise(packet: PublicSample, name: string, denyUpdate: boolean, fit = false) {
  const dir = fixture(task);
  const { workspace, dataDir } = dir;
  const complete = packet.fixture === 'complete';
  const plan = groups(complete);
  const sessionId = randomUUID();
  const frames = packet.frames;
  const usageControl: WireControl[] = [];
  const approvals: Decision[] = [];
  const stages: Checkpoint[] = [];
  const budget = new Budget('offline_replay', { workflows: 4 });
  const budgetInput: number[] = [];
  const reviewed = new Set([...prompts, ...task.outputs, ...Object.keys(initial), ...Object.values(initial),
    ...drops.flatMap(v => [...Object.keys(v), ...Object.values(v)]), ...packet.reviewedResults,
    ...frames.flatMap(v => v.text ? [v.text] : [])]);
  const files = frames.flatMap(f => (f.shapes ?? []).flatMap(s => s.body ? [s.body] : []));
  const expiresAt = Date.now() + 3_600_000;
  const review = { sessionId, expiresAt, markers: markers.map(label => ({ label, literal: label })),
    publicText: [...reviewed], publicArtifacts: [...new Set(files)] };
  const source = new Map(Object.entries(initial));
  let phase: Provider;
  const open = async () => {
    const db = await openHarnessStore({ dataDir });
    const service = createHarnessService({
      dataDir, store: db.store, defaultWorkspace: workspace,
      settings: new SettingsStore({ dataDir, environment: {
        HELMHARNESS_CONTEXT_WINDOW: '8704', HELMHARNESS_MAX_OUTPUT_TOKENS: '2048',
      } }),
      // The frozen input includes the complete memory template and split-position headers.
      instructions: { userSkillDirectories: [], userInstructionFiles: [], legacyToolHints: true },
      legacyReadHeader: true,
      executionPolicy: { network: 'off', mode: 'full-access' }, toolAllowlist: toolNames,
      // Historical packets were generated with a hard prefix cap. Preserve that experiment.
      trace: { review }, runtimeConfig: { maxSteps: 8, maxProviderRetries: 0,
        systemPrompt: archivedPrompt(workspace), calibrateInputTokens: false,
        compaction: { summaryInstructions: archivedSummary, ...(!fit ? { maxToolResultChars: 2000 } : {}) } },
      memory: { initialConfig: { enabled: true, use: true, generate: false }, environment: {}, modelFactory: () => null },
      providerFactory: () => ({ id: 'deepseek-chat-completions', stream(req, options) { return phase.stream(req, options); } }),
    });
    service.subscribe(n => {
      if (n.kind === 'event' && n.record.event.type === 'message.assistant') {
        budgetInput.push(n.record.event.budget?.inputTokens ?? 0);
      }
    });
    return { service, async close() { try { await service.close(); } finally { db.close(); } } };
  };
  let host: Awaited<ReturnType<typeof open>> | null = null;
  let duplicate = -1;
  let index = 0;
  let error: unknown;
  const idle = async (stage: number) => {
    const end = Date.now() + 25_000;
    for (;;) {
      assert(Date.now() < end);
      const service = host!.service;
      const view = await service.getSession({ sessionId });
      if (view.activity.kind === 'idle') return view;
      for (const approval of view.approvals) {
        const input = approval.input as { path: string; content: string };
        assert.equal(approval.toolName, 'write_file');
        assert(outputs[stage - 1]!.includes(input.path));
        assert(files.includes(input.content));
        const decision = input.path === 'candidate.md' || stage === 2 && denyUpdate ? 'deny' : 'approve';
        approvals.push({ stage, target: input.path, decision, body: input.content });
        await service.approve({ approvalId: approval.approvalId, decision });
      }
      await delay(5);
    }
  };
  try {
    host = await open();
    await host.service.createSession({ sessionId, title: 'Offline handover' });
    host.service.memory.addNote({ kind: 'remember', text: note, scope: host.service.memory.scopeForCwd(workspace) });
    for (const [i, text] of prompts.slice(0, complete ? 4 : 3).entries()) {
      const stage = i + 1;
      for (const [path, data] of Object.entries(drops[i]!)) {
        source.set(path, data);
        writeFileSync(join(workspace, path), data, { flag: 'wx' });
      }
      const calls: Call[] = [];
      let position = 0;
      phase = guardedProvider({ budget, workspace, calls, allowed: toolNames,
        taskId: 'stage' + stage, key: 'local-inert-placeholder',
        transport: async (_url, init) => {
          try {
            assert.equal(typeof init!.body, 'string');
            const body = init!.body as string;
            const request = JSON.parse(body);
            const purpose = request.tools?.length ? 'answer' : 'summary';
            const messages = request.messages as { role: string; content: string | null;
              tool_calls?: { function: { arguments: string } }[] }[];
            const contents = messages.flatMap(m => [m.content ?? '', ...(m.tool_calls ?? []).map(c => c.function.arguments)]);
            const f = frames[index++];
            assert(f, 'Unplanned request');
            assert.deepEqual([purpose, stage], [f.purpose, f.stage], 'Unplanned boundary at ' + index);
            usageControl.push({ stage, purpose, bytes: Buffer.byteLength(body), roles: messages.map(m => m.role),
              labels: markers.filter(k => contents.some(s => s.includes(k))).sort(), tokens: f.usage.totalTokens,
              sourceNotices: messages.flatMap((m, i) => m.role === 'system'
                && m.content?.startsWith('Compaction has hidden earlier tool receipts.') ? [i] : []),
              confirmed: !f.cut, summaryHash: purpose === 'summary' ? sha(JSON.stringify(messages)) : null,
              hasLedgerMarker: contents.some(x => x.includes('UNVERIFIED_TRANSCRIPT')) });
            return response(index, f, purpose === 'summary' ? [] : plan[i]![position++]!, packet.fixture);
          } catch (err) { error = err; throw err; }
        },
      });
      const submit = { sessionId, requestId: randomUUID(), text };
      const first = await host.service.submit(submit);
      let view = await idle(stage);
      if (error) throw error;
      if (i === 1) {
        await host.service.compact({ sessionId, requestId: randomUUID() });
        view = await idle(stage);
        if (error) throw error;
        const count = index;
        await host.close();
        host = null;
        host = await open();
        const again = await host.service.submit(submit);
        const reopened = await host.service.getSession({ sessionId });
        assert(again.duplicate && again.run.runId === first.run.runId);
        assert.equal(reopened.lastSeq, view.lastSeq);
        assert.deepEqual(reopened.checkpoint, view.checkpoint);
        duplicate = index - count;
      }
      assert.equal(position, plan[i]!.length);
      const paths: Record<string, string> = {};
      for (const path of readdirSync(workspace)) {
        const body = readFileSync(join(workspace, path), 'utf8');
        if (source.has(path)) assert.equal(source.get(path), body);
        else { assert(task.outputs.includes(path)); paths[path] = body; }
      }
      assert.equal(readdirSync(workspace).length, source.size + Object.keys(paths).length);
      assert.equal(Object.hasOwn(paths, 'candidate.md'), false);
      stages.push({ stage, paths, cut: view.checkpoint?.cutIndex ?? null });
    }
    if (error) throw error;
    assert.equal(index, frames.length);
    assert.equal(budget.attempts, frames.length);
    assert.equal(budget.stopped, complete ? null : 'provider_or_protocol_error');
    const view = await host.service.getObservability({ sessionId });
    const retries = view.runs.flatMap(r => r.tools).filter(t => t.isRetry).length;
    const state = view.runs.at(-1)!.status;
    const control = { status: state, complete, denyUpdate, fit, wire: usageControl, budgetInput, approvals, stages, duplicate, retries,
      synthetic: !archive || name === 'discarded',
      expectedWrites: approvals.filter(a => a.decision === 'approve').length };
    const bundle = await host.service.exportTrace({ sessionId });
    saveTrace('handover-' + name, bundle, control);
    const summaryInputs = usageControl.flatMap((v, i) => v.purpose === 'summary'
      ? [{ q: i + 1, bytes: v.bytes, archive: v.labels.includes('VOL-T9Q4') }] : []);
    return { name, state, summaryInputs, steps: budgetInput.length, sendsToStub: index, duplicate, approvals: approvals.length, retries,
      saved: Object.keys(stages.at(-1)!.paths), cut: stages.map(v => v.cut), rows: bundle.events.length, gaps: bundle.overview.gaps };
  } finally { try { await host?.close(); } finally { dir.dispose(); } }
}

const prior = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('No external transport'); };
  const short = archive ? load('truncated') : localSample();
  const examples = [
    await exercise(short, 'approved', false),
    await exercise(short, 'denied', true),
    // Preserve the former synthetic packet verbatim as a negative control.
    await exercise(localSample('unverified-exchange'), 'discarded', true),
    ...(archive ? [await exercise(load('complete'), 'complete', false)] : []),
  ];
  if (process.argv.includes('--compare-receipts')) {
    const fit = await exercise(short, 'fit', false, true);
    assert.equal(fit.sendsToStub, examples[0]!.sendsToStub);
    assert.equal(examples[0]!.summaryInputs[0]?.archive, false);
    assert.equal(fit.summaryInputs[0]?.archive, true);
    examples.push(fit);
    if (archive) examples.push(await exercise(load('complete'), 'fit-complete', false, true));
  }
  console.log(JSON.stringify({ mode: 'offline-only', archivedPublicOutputs: !!archive, examples }, null, 2));
} finally { globalThis.fetch = prior; }

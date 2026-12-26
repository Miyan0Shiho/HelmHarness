/**
 * Local, fixed-input re-enactment of the 13 historical Harness-Bench workflows.
 * No external transport or live option. Never accept arbitrary model/tool scripts.
 * Only recorded public assistant text and validated actions are reconstructed.
 * Runtime, approval, checkpoint, SQLite and file tool execution are real.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TokenUsage } from '../../packages/runtime/dist/index.js';
import type { TraceBundle } from '../../packages/contracts/dist/index.js';
import { tasksFor } from './harness-bench.ts';
import { toolsFor } from './cases.ts';
import { Budget, guardedProvider, type Call } from './transport.ts';
import { fixture, idle, openHost } from './run-case.ts';
import { historicalDisplay } from './historical-paths.ts';
import { archivedPrompt } from './archived-instructions.ts';
import { buildTrace } from './trace.ts';
import { saveTrace } from './trace-fixtures.ts';

const archives = [
  'c4e7e6848f52929d21be153a649c4827c4a8633e83f69d47305af37bff3f1e9c',
  '697e6cf5d4139502a8f3d646e6189d348abee087eb09b24964c892cc50653812',
  'ec98a33b37732264cccace92df192b4a571c1d74033275b5eb5f0259b7055c38',
  '33745f120a5a695b2bc42dcb5892970ac4a136382e32bdc779b41626e65cc6e0',
];
type Task = ReturnType<typeof tasksFor>[number];
type Action = { name: string; args: string; output: string; error: boolean; approval: string | null };
type Turn = { kind: 'assistant'; request: number; finish: string; content: string; actions: Action[] };
type Guest = { id: string; turns: (Turn | { kind: 'user'; content: string })[]; artifacts: Record<string, string>;
  status: string; error: string | null; approvals: number; missing: string[]; calls: Call[] };
type Contrast = 'observed' | 'no-finish' | 'broken-args';
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const usageFrame = (u: TokenUsage) => ({ choices: [], usage: {
  prompt_tokens: u.promptTokens, completion_tokens: u.completionTokens, total_tokens: u.totalTokens,
  prompt_cache_hit_tokens: u.cachedPromptTokens, prompt_cache_miss_tokens: u.cacheMissPromptTokens,
  completion_tokens_details: { reasoning_tokens: u.reasoningTokens ?? 0 },
} });
const chunk = (delta: object, finish_reason: string | null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const headers = { 'content-type': 'text/event-stream' };
const line = (v: unknown) => 'data: ' + JSON.stringify(v) + '\n\n';
const reply = (items: object[]) => new Response(items.map(line).join('') + 'data: [DONE]\n\n', { headers });

function approvedActions(task: Task, turns: Turn[]) {
  const actions = turns.flatMap(t => t.actions);
  const writes = [];
  for (const action of actions) {
    assert(toolsFor(task).includes(action.name));
    const args = JSON.parse(action.args);
    if (action.name === 'write_file') {
      assert.equal(action.approval, 'approved');
      assert(task.outputs.includes(args.path) && typeof args.content === 'string');
      writes.push({ path: args.path as string, body: args.content as string });
    } else if (action.name === 'read_file') {
      assert(Object.hasOwn(task.files, args.path) || task.outputs.includes(args.path));
    } else {
      assert(['glob', 'list'].includes(action.name));
      assert(args.path == null || args.path === '.' || /^[\w/-]+$/.test(args.path));
      assert(!args.pattern || !args.pattern.includes('..') && !args.pattern.includes(':'));
    }
  }
  return { actions, writes };
}

async function exercise(task: Task, historical: Guest, contrast: Contrast) {
  const code = task.id.slice(0, 3);
  const prefixOnly = code === '041' && contrast === 'observed';
  assert(code === '041' || contrast === 'observed');
  const turns = historical.turns.filter((t): t is Turn => t.kind === 'assistant');
  assert.equal(turns.length, historical.calls.length - Number(code === '041'));
  const { actions, writes } = approvedActions(task, turns);
  const sessionId = randomUUID();
  const dir = fixture(task);
  const key = 'offline-archive-only';
  const calls: Call[] = [];
  const budget = new Budget('offline_replay', { workflows: 1 });
  let close: (() => void) | undefined;
  const actual: number[] = [];
  const provider = guardedProvider({ workspace: dir.workspace, key, allowed: toolsFor(task), taskId: task.id, budget, calls,
    transport: async (_url, init) => {
      assert.equal(typeof init?.body, 'string');
      const i = actual.length;
      actual.push(Buffer.byteLength(String(init!.body)));
      const previous = historical.calls[i]!;
      assert.equal(previous.status, 200);
      const turn = turns[i];
      if (turn) {
        assert.equal(turn.request, i + 1);
        assert(previous.usage && previous.finishReason === turn.finish);
        const actions = turn.actions.map((a, j) => ({ index: j, type: 'function', id: 'action-' + i + '-' + j,
          function: { name: a.name, arguments: a.args } }));
        return reply([chunk({ content: turn.content, ...(actions.length ? { tool_calls: actions } : {}) }, turn.finish),
          usageFrame(previous.usage)]);
      }
      assert.equal(code, '041');
      const failure = previous.streamFailure!;
      assert(failure.content && failure.reasoning && failure.tool && failure.lastReportedUsage);
      if (prefixOnly) {
        // The old record only provides flags and counters. Take an actual snapshot
        // while the request is still pending. Do not fabricate a final frame or a tool.
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(line(usageFrame(failure.lastReportedUsage!))));
          close = () => controller.close();
        } }), { headers });
      }
      // Two expressly hypothetical, inert examples. Only finish_reason differs.
      // No fragment, name or private reasoning from the missing stream is assumed.
      return reply([chunk({ content: 'fixture', reasoning_content: ' ',
        tool_calls: [{ index: 0, type: 'function', id: 'hypothesis',
          function: { name: 'write_file', arguments: '{"path":' } }] }, contrast === 'no-finish' ? null : 'length'),
        usageFrame(failure.lastReportedUsage)]);
    } });
  const paths = [...new Set([...Object.keys(task.files), ...task.outputs])];
  const display = (a: Action) => historicalDisplay(a.name, a.args, a.output, paths);
  const projectedPaths = actions.filter(a => display(a) !== a.output).length;
  const journal = code === '246';
  const texts = journal ? [task.prompt, ...turns.map(t => t.content), ...actions.map(display)] : [];
  const review = { sessionId, expiresAt: Date.now() + 3600_000,
    markers: paths.map((path, i) => ({ label: /^[\w.-]+$/.test(path) ? path : 'source-' + i, literal: path })),
    publicText: texts, publicArtifacts: journal ? writes.map(w => w.body) : [] };
  const decisions = { approvals: 0, denials: 0, unexpected: 0 };
  let snapshot: TraceBundle | undefined;
  try {
    const host = await openHost(dir, provider, task, budget.taskLimit, false, budget.profile.outputTokens, { review }, archivedPrompt(dir.workspace));
    try {
      const { service } = host;
      await service.createSession({ sessionId, title: task.id });
      await service.submit({ sessionId, requestId: randomUUID(), text: task.prompt });
      if (prefixOnly) {
        const until = Date.now() + 12_000;
        for (;;) {
          const state = await service.getTrace({ sessionId });
          if (state.overall.pending === 1 && state.overall.provisionalTokens) break;
          assert(Date.now() < until, 'Pending usage was not recorded');
          await delay(5);
        }
        snapshot = await service.exportTrace({ sessionId });
        assert.equal(snapshot.events.at(-1)?.kind, 'usage.observed');
        close!();
        close = undefined;
      }
      const view = await idle(service, sessionId, task, decisions, budget.taskLimit);
      const run = (await service.getObservability({ sessionId })).runs.at(-1)!;
      const replay = buildTrace({ task, workspace: dir.workspace, key, history: view.messages, calls, tools: run.tools,
        phase: 'answer', summary: undefined, editAfter: undefined, transitionAt: undefined, limit: budget.taskLimit, outputTokens: budget.profile.outputTokens });
      assert.equal(calls.length, historical.calls.length);
      assert.equal(run.status, historical.status);
      assert.equal(run.error?.code ?? null, historical.error);
      assert.equal(calls[0]!.bodyBytes, historical.calls[0]!.bodyBytes);
      assert.deepEqual(decisions, { approvals: historical.approvals, denials: 0, unexpected: 0 });
      const visible = replay.turns.filter(t => t.kind === 'assistant');
      assert.equal(visible.length, turns.length);
      for (const [i, prev] of turns.entries()) {
        const now = visible[i]!;
        assert.equal(now.content, prev.content);
        assert.equal(now.finish, prev.finish);
        assert.equal(now.actions.length, prev.actions.length);
        for (const [p, a] of prev.actions.entries()) {
          const current = now.actions[p]!;
          assert.equal(current.name, a.name);
          assert.equal(current.args, a.args);
          assert.equal(current.error, a.error);
          assert.equal(current.approval, a.approval);
          assert.equal(current.output, display(a));
        }
      }
      const files = readdirSync(dir.workspace, { recursive: true, withFileTypes: true });
      assert(files.every(f => f.isFile() || f.isDirectory()));
      const names = files.filter(f => f.isFile()).map(f =>
        relative(dir.workspace, join(f.parentPath, f.name)).replaceAll('\\', '/'));
      const expected = { ...task.files, ...historical.artifacts };
      assert.deepEqual(names.sort(), Object.keys(expected).sort());
      for (const [path, body] of Object.entries(expected)) {
        assert.equal(sha(readFileSync(join(dir.workspace, path))), sha(body));
      }
      const bundle = snapshot ?? await service.exportTrace({ sessionId });
      const label = 'historical-' + code + (contrast === 'observed' ? '' : '-' + contrast);
      const control = { contrast, code, prefixOnly, status: prefixOnly ? 'running' : historical.status, actual,
        approved: turns.length, approvals: historical.approvals, unmodifiedInputs: Object.keys(task.files).length,
        tools: actions.map(a => ({ name: a.name, bytes: Buffer.byteLength(display(a)), error: a.error, approval: a.approval })),
        changes: writes.map(w => ({ bytes: Buffer.byteLength(w.body), sha256: sha(w.body) })),
        artifacts: Object.keys(historical.artifacts).length, missing: historical.missing,
        prior: historical.calls.map(c => ({ bodyBytes: c.bodyBytes, finish: c.finishReason ?? null, confirmed: !!c.usage,
          tokens: (c.usage ?? c.streamFailure!.lastReportedUsage!).totalTokens })) };
      saveTrace(label, bundle, control);
      return { label, prefixOnly, projectedPaths, priorTurns: turns.length, actions: actions.length, replayCalls: actual.length,
        effects: writes.length, artifacts: control.artifacts, rows: bundle.events.length };
    } finally { close?.(); await host.close(); }
  } finally { dir.dispose(); }
}

const directory = process.argv.find(v => v.startsWith('--historical='))?.slice('--historical='.length);
if (!directory) throw new Error('Pass --historical=DIRECTORY with the exact locked historical input and report files');
const original = globalThis.fetch;
try {
  globalThis.fetch = async () => { throw new Error('No external transport'); };
  const inputs = readFileSync(join(directory, 'inputs.json'));
  const runs = [];
  for (const [i, digest] of archives.entries()) {
    const bytes: Buffer = readFileSync(join(directory, 'evidence', 'b' + (i + 1) + '-report.json'));
    assert.equal(sha(bytes), digest, 'Archive does not match the reviewed public workflow transcript');
    const report = JSON.parse(bytes.toString('utf8'));
    assert.equal(report.gitCommit, '4bf8f6625d7c9585f625d2584f18f46ebec459de');
    assert.equal(report.mode, 'real_model');
    const tasks = tasksFor(i + 1, inputs);
    for (const guest of report.results as Guest[]) {
      const task = tasks.find(t => t.id === guest.id);
      assert(task);
      runs.push(await exercise(task, guest, 'observed'));
      if (task.id.startsWith('041-')) {
        for (const variant of ['no-finish', 'broken-args'] as const) runs.push(await exercise(task, guest, variant));
      }
    }
  }
  assert.equal(runs.length, 15);
  console.log(JSON.stringify({ offline: true, additionalPaid: 0, runs }, null, 2));
} finally { globalThis.fetch = original; }

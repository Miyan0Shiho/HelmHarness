/**
 * A single long run against the real server, file tools and SQLite, with an
 * offline Provider. This measures information delivered to Provider.stream.
 * A deterministic reducer copies every visible reference. No model is graded.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixtureReview, saveTrace } from './trace-fixtures.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_COMPACTION_CONFIG, type Provider, type StoredRuntimeEvent, type ToolCall } from '../../packages/runtime/dist/index.js';
import { createHarnessService } from '../../apps/server/src/service.ts';
import { SettingsStore } from '../../apps/server/src/settings.ts';
import { openHarnessStore } from '../../apps/server/src/storage/index.ts';
import { fixture } from './run-case.ts';

const steps = 64;
const steering = [11, 33, 55];
const writes = [15, 30, 45, 60];
const prompt = 'Read the index files, copy the reference codes and prepare four separate reports.';
const inputName = (n: number) => 'source-' + n + '.txt';
const outputName = (n: number) => 'report-' + n + '.txt';
const tag = (n: number) => 'REF_' + n.toString().padStart(3, '0');
const refs = (s: string) => [...new Set(s.match(/REF_[0-9]{3}/g) ?? [])].sort();
const blocked: typeof fetch = async () => { throw new Error('No external requests in this audit'); };

async function run(placement: 'first' | 'last', maxResult?: number, reportRefs = true) {
  const files: Record<string, string> = {};
  for (let n = 1; n < steps; n++) {
    if (writes.includes(n)) continue;
    const body = ('catalogue record checked\n').repeat(100);
    const code = tag(n) + '\n';
    files[inputName(n)] = placement === 'first' ? code + body : body + code;
  }
  const dir = fixture({ id: 'audit', files, prompt, answer: '', replay: [] });
  try {
    const { dataDir, workspace } = dir;
    const db = await openHarnessStore({ dataDir });
    try {
      const requests: { role: string; step: number; refs: string[]; clipped: number; observedSteers: number[] }[] = [];
      const proposalEvidence: { afterStep: number; report: string; uniqueToProposal: string[] }[] = [];
      let step = 0;
      const sessionId = randomUUID();
      const provider: Provider = {
        id: 'offline-copy-visible',
        async *stream(request) {
          const summary = request.tools.length === 0;
          if (!summary) step++;
          const text = request.messages.map(m => m.role === 'assistant'
            ? [m.content, ...m.toolCalls.map(c => c.argumentsJson)].join('\n') : m.content).join('\n');
          const markers = refs(text);
          // A denied proposal still has arguments in the transcript. Find references
          // whose only occurrence in a summary request is in one such argument line.
          if (summary) {
            const lines = text.split('\n');
            for (const [i, line] of lines.entries()) {
              const file = line.startsWith('TOOL CALL write_file(') && line.match(/report-\d+\.txt/)?.[0];
              if (!file) continue;
              const other = new Set(refs(lines.filter((_, j) => i !== j).join('\n')));
              proposalEvidence.push({ afterStep: step, report: file, uniqueToProposal: refs(line).filter(r => !other.has(r)) });
            }
          }
          const instructions = steering.filter(n => text.includes('REVISION_' + n));
          requests.push({
            role: summary ? 'summary' : 'answer', step, refs: markers,
            clipped: text.split('[result truncated]').length - 1, observedSteers: instructions,
          });
          let content = [...markers, ...instructions.map(n => 'REVISION_' + n)].join(' ');
          const calls: ToolCall[] = [];
          if (!summary && step < steps) {
            if (steering.includes(step)) {
              const active = (await db.store.loadSession(sessionId)).activeRun;
              assert(active);
              const msg = { sessionId, runId: active.runId, requestId: 'rev-' + step, text: 'REVISION_' + step };
              assert.equal((await service.steer(msg)).duplicate, false);
              assert.equal((await service.steer(msg)).duplicate, true);
            }
            const write = writes.includes(step);
            calls.push({
              id: 't' + step, name: write ? 'write_file' : 'read_file',
              argumentsJson: JSON.stringify(write ? { path: outputName(step), content: reportRefs ? content : 'count=' + markers.length } : { path: inputName(step) }),
            });
            content = '';
          }
          // A distinct, constant usage unit per fake call makes missing attribution countable.
          yield {
            type: 'turn',
            message: { role: 'assistant', reasoning: '', content: content || (calls.length ? '' : 'none'),
              toolCalls: calls, finishReason: calls.length ? 'tool_calls' : 'stop' },
            usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
          };
        },
      };
      const service = createHarnessService({
        store: db.store, dataDir, defaultWorkspace: workspace,
        settings: new SettingsStore({ dataDir, environment: {
          HELMHARNESS_CONTEXT_WINDOW: '5120', HELMHARNESS_MAX_OUTPUT_TOKENS: '512',
        } }),
        trace: fixtureReview(sessionId, [
          ...Array.from({ length: steps }, (_, n) => tag(n + 1)), ...steering.map(n => 'REVISION_' + n),
          ...writes.map(outputName), ...Object.keys(files),
        ], [prompt]),
        providerFactory: () => provider, toolAllowlist: ['read_file', 'write_file'],
        runtimeConfig: { maxSteps: steps + 1, maxProviderRetries: 0,
          ...(maxResult ? { compaction: { maxToolResultChars: maxResult } } : {}) },
        memory: { initialConfig: { enabled: false, use: false, generate: false }, modelFactory: () => null, environment: {} },
      });
      try {
        await service.createSession({ sessionId, title: 'Visible references' });
        const submit = { sessionId, requestId: 'one-request', text: prompt };
        const first = await service.submit(submit);
        const until = Date.now() + 30_000;
        let approvals = 0;
        for (;;) {
          assert(Date.now() < until, 'Audit timed out');
          const session = await service.getSession({ sessionId });
          if (session.activity.kind === 'idle') break;
          for (const item of session.approvals) {
            assert.equal(item.toolName, 'write_file');
            const expectedStep = writes[approvals++];
            assert(expectedStep);
            assert.equal((item.input as { path: string }).path, outputName(expectedStep));
            await service.approve({ approvalId: item.approvalId, decision: expectedStep === 30 ? 'deny' : 'approve' });
          }
          await delay(10);
        }
        const count = requests.length;
        const duplicate = await service.submit(submit);
        assert(duplicate.duplicate && duplicate.run.runId === first.run.runId && requests.length === count);
        const events: StoredRuntimeEvent[] = [];
        for (;;) {
          const page = await service.events({ sessionId, afterSeq: events.at(-1)?.seq ?? 0, limit: 500 });
          events.push(...page);
          if (page.length < 500) break;
        }
        const view = await service.getObservability({ sessionId });
        const run = view.runs[0]!;
        assert.equal(run.status, 'completed', JSON.stringify(run.error));
        assert.equal(view.runs.length, 1);
        assert.equal(step, steps);
        assert.equal(approvals, writes.length);
        const queue = events.filter(x => x.event.type === 'steering.queued');
        const applied = events.filter(x => x.event.type === 'message.user');
        assert.equal(queue.length, steering.length);
        assert.equal(applied.length, steering.length + 1);
        const commands = steering.map((n, i) => {
          const queued = queue[i]!, appliedRow = applied[i + 1]!;
          assert(queued.event.type === 'steering.queued' && appliedRow.event.type === 'message.user');
          assert.equal(queued.event.requestId, 'rev-' + n);
          assert.equal(queued.event.requestId, appliedRow.event.requestId);
          assert(queued.seq < appliedRow.seq);
          return {
            when: n, queued: queued.seq, applied: appliedRow.seq,
            firstSeen: requests.find(a => a.role === 'answer' && a.observedSteers.includes(n))?.step ?? null,
          };
        });
        const results = events.flatMap(({ event }) => event.type === 'tool.finished' ? [event.message] : []);
        const errors = results.filter(x => x.isError).map(x => ({ id: x.toolCallId, message: x.content.slice(0, 100) }));
        const successes = results.filter(x => !x.isError && x.content.includes('REF_'));
        for (const read of successes) {
          const file = files[inputName(Number(read.toolCallId.slice(1)))];
          assert(file && read.content.endsWith(file));
        }
        const durable = refs(successes.map(x => x.content).join('\n'));
        // Validate the stimulus independently of the displayed tool totals.
        assert.equal(successes.length, steps - 1 - steering.length - writes.length);
        assert.equal(successes.length, durable.length);
        assert.equal(existsSync(join(workspace, outputName(30))), false);
        const final = requests.at(-1)!;
        assert.equal(final.role, 'answer');
        assert(final.refs.every(code => durable.includes(code)));
        const checked = await service.checkpoints.listCheckpoints(sessionId, workspace);
        const approvedPaths = writes.filter(n => n !== 30).map(outputName);
        const reports = checked.flatMap(c => c.files.map(f => {
          assert(approvedPaths.includes(f.relPath));
          return { path: f.relPath, refs: refs(readFileSync(join(workspace, f.relPath), 'utf8')).length };
        }));
        assert.deepEqual(reports.map(r => r.path).sort(), approvedPaths);
        const summaries = requests.filter(x => x.role === 'summary');
        const branch = await service.forkSession({ sessionId, title: 'Read-only history fork' });
        const child = await service.getObservability({ sessionId: branch.sessionId });
        assert.equal(child.runs.length, 1);
        const childRun = child.runs[0]!;
        const childFiles = await service.checkpoints.listCheckpoints(branch.sessionId, workspace);
        const fork = {
          additionalRequests: requests.length - count,
          inheritedRunReason: childRun.stopReason, parentCalls: view.totals.modelCalls, childCalls: child.totals.modelCalls,
          parentReported: view.totals.providerTotalTokens, childReported: child.totals.providerTotalTokens,
          parentApprovals: run.tools.filter(t => t.approvalDecision !== null).length,
          childApprovals: childRun.tools.filter(t => t.approvalDecision !== null).length,
          childTools: child.totals.toolCalls, childFileCheckpoints: childFiles.length,
          parentCompactions: view.totals.compactionCount, childCompactions: child.totals.compactionCount,
        };
        assert.equal(fork.additionalRequests, 0);
        assert.equal(fork.childCalls, 0);
        assert.equal(fork.childTools, 0);
        assert.equal(childRun.inherited, true);
        assert.equal(childRun.modelCalls.length, view.totals.modelCalls);
        const scenario = [placement, maxResult ?? 2000, reportRefs ? 'codes' : 'count'].join('-');
        saveTrace('long-' + scenario, await service.exportTrace({ sessionId }), {
          placement, reportRefs, requests, reports, proposalEvidence, approvals, steering, commands,
          maxResult: maxResult ?? DEFAULT_COMPACTION_CONFIG.maxToolResultChars,
          offsets: events.flatMap(({ event, seq }) => event.type === 'tool.finished'
            && !event.message.isError && event.message.content.includes('REF_')
            ? [{ journal: seq, length: event.message.content.length, offset: event.message.content.indexOf('REF_') }] : []),
          successfulReads: successes.length, rejectedPath: outputName(30), duplicateCalls: requests.length - count,
        });
        saveTrace('fork-' + scenario, await service.exportTrace({ sessionId: branch.sessionId }), {
          additionalRequests: requests.length - count, checkpointCount: childFiles.length,
        });
        return {
          placement, reportRefs, maxToolResultChars: maxResult ?? DEFAULT_COMPACTION_CONFIG.maxToolResultChars, steps: step, requests: requests.length,
          summaryRequests: summaries.length, clippedOccurrences: summaries.reduce((n, x) => n + x.clipped, 0),
          compactions: view.totals.compactionCount, attributedToRun: run.totals.compactionCount,
          callsInProjection: view.totals.modelCalls, missingUsageCalls: view.totals.missingUsageCalls,
          tools: view.totals.toolCalls, starts: events.filter(x => x.event.type === 'tool.started').length,
          errors, labeledRetries: run.tools.filter(x => x.isRetry).map(x => [x.retryOfToolCallId,x.toolCallId]),
          events: events.length, commands, extraCallsOnDuplicate: requests.length - count,
          durableRefs: durable.length, refsInFinalPrompt: final.refs.length,
          refsEverInSummaryInput: new Set(summaries.flatMap(x => x.refs)).size,
          retainedNumbers: final.refs.map(r => Number(r.slice(4))), revisionsInFinalPrompt: final.observedSteers,
          fork, reports, proposalEvidence, summaryAfterSteps: summaries.map(x => x.step),
        };
      } finally { await service.close(); }
    } finally { db.close(); }
  } finally { dir.dispose(); }
}

const savedFetch = globalThis.fetch;
try {
  globalThis.fetch = blocked;
  const tests = [
    await run('last'), await run('first'), await run('last', 4000),
    await run('last', undefined, false), await run('first', undefined, false),
  ];
  console.log(JSON.stringify({ source: 'offline-reducer-not-model', node: process.version, platform: process.platform, tests }, null, 2));
} finally { globalThis.fetch = savedFetch; }

/** Storage faults in disposable diagnostic databases. No application state, tools or network. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TraceFields } from '../../packages/contracts/dist/index.js';
import type { EvidenceEncoder } from '../../packages/runtime/dist/index.js';
import { TraceStore } from '../../apps/server/src/observability/trace-store.ts';
import { openTraceDatabase, day } from '../../apps/server/src/observability/trace-database.ts';
import { fixture } from './run-case.ts';
import { saveTrace } from './trace-fixtures.ts';

const modes = ['full', 'policy_request', 'policy_attempt', 'policy_dispatch', 'policy_finish', 'locked_proposal',
  'evicted_prefix', 'expired_details', 'corrupt_request', 'corrupt_finish', 'oversize_dispatch', 'disabled',
  'expired_start', 'retained_usage'] as const;
type Mode = typeof modes[number];
const marker = 'CASE-127';
const sensitive = 'PRIVATE CONTENT MUST NOT APPEAR';
const fault = () => ({ secret: sensitive });
const args = '{"path":"memo.txt","content":"checked"}';
const call = (e: EvidenceEncoder) => ({ call: e.ref('action'), tool: 'write_file' });
const usage = { promptTokens: 100, completionTokens: 23, totalTokens: 123 };
const messages = (e: EvidenceEncoder) => [{ role: 'user', content: e.text('user', 'need ' + marker) }];
function run(mode: Mode) {
  const temp = fixture({ id: 'storage', files: {}, prompt: 'none', replay: [], answer: '' });
  const s = { sessionId: randomUUID() };
  const q = { ...s, runId: randomUUID(), modelCallId: randomUUID(), step: 0, purpose: 'answer' as const };
  const a = { ...q, attemptId: randomUUID() };
  const d = { ...a, dispatchId: randomUUID() };
  const tool = { ...s, runId: q.runId, step: 0 };
  let now = 5 * day;
  const store = new TraceStore(temp.dataDir, { now: () => now, enabled: mode !== 'disabled',
    retention: { metadataDays: 2, perSession: mode === 'evicted_prefix' ? 2300 : 128 * 1024 },
    review: { ...s, expiresAt: now + 3 * day, markers: [{ label: marker, literal: marker }] } });
  const manipulate = mode === 'locked_proposal' || mode.startsWith('corrupt_')
    ? openTraceDatabase(temp.dataDir, false) : null;
  const short = mode === 'retained_usage' || mode === 'expired_start';
  try {
    store.record(s, 'session.opened', () => ({}));
    store.record(q, 'model.requested', mode === 'policy_request' ? fault : e => ({ messages: messages(e) }));
    store.record(a, 'provider.attempted', mode === 'policy_attempt' ? fault : () => ({ retryOfIndex: null }));
    store.record(d, 'transport.dispatched', mode === 'policy_dispatch' ? fault : (e): TraceFields => ({
      format: 'chat_completions', bytes: 290, messages: messages(e), route: 'custom',
      ...(mode === 'oversize_dispatch' ? { pad: new Array(6400).fill('x.'.repeat(50)) } : {}),
    }));
    store.record(d, 'transport.headers', () => ({ status: 200 }));
    if (short) now += 2 * day + 1;
    store.record(d, 'usage.observed', () => ({ source: 'stream', usage }));
    if (mode !== 'retained_usage') store.record(d, 'provider.finished', mode === 'policy_finish' ? fault : () => ({
      usageState: 'settled', validTerminal: true, finish: 'tool_calls', dispatches: 1, usage,
    }));
    if (!short) {
      if (mode === 'locked_proposal') manipulate!.exec('BEGIN IMMEDIATE');
      store.record({ ...tool, journalSeq: 1 }, 'journal.link', e => ({
        type: 'message.assistant', calls: [{ ...call(e), arguments: e.text('arguments', args) }],
      }));
      if (mode === 'locked_proposal') { store.overview(s, 0); manipulate!.exec('ROLLBACK'); }
      store.record(tool, 'tool.executing', e => ({ ...call(e), proposedVersion: e.ref('after'), path: e.text('path', 'memo.txt') }));
      store.record(tool, 'tool.effect', e => ({ ...call(e), path: e.text('path', 'memo.txt'), afterExists: true,
        stage: 'changed', entry: e.ref('entry'), beforeVersion: e.ref('before'), afterVersion: e.ref('after'), bytes: 7 }));
      store.record(tool, 'tool.returned', e => ({ ...call(e), outcome: 'returned' }));
      store.record({ ...tool, journalSeq: 2 }, 'journal.link', e => ({
        ...call(e), type: 'tool.finished', error: false, content: e.text('result', 'ok'),
      }));
    }
    if (mode.startsWith('corrupt_')) manipulate!.prepare("UPDATE observations SET payload='{' WHERE kind=?")
      .run(mode === 'corrupt_request' ? 'model.requested' : 'provider.finished');
    if (mode === 'expired_details') now += 2 * day;
    const bundle = store.export(s, short ? 0 : 2);
    const { overview: o } = bundle;
    const raw = JSON.stringify(bundle);
    assert(!raw.includes(sensitive) && !raw.includes('need ' + marker) && !raw.includes('memo.txt'));
    assert(mode === 'full' ? !o.gaps.length : o.gaps.length > 0);
    saveTrace('loss-' + mode, bundle, { mode, short });
    return { mode, rows: bundle.events.length, gaps: o.gaps,
      ends: o.overall.terminals, recorded: o.overall.totalTokens, provisional: o.overall.provisionalTokens };
  } finally { manipulate?.close(); store.close(); temp.dispose(); }
}
console.log(JSON.stringify(modes.map(run)));

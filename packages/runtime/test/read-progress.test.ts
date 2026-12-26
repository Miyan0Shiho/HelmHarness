import { describe, expect, it } from 'vitest';
import type { TraceFields } from '@helmharness/contracts';
import type { DiagnosticPort } from '../src/diagnostics.js';
import { estimateMessagesTokens } from '../src/internal/estimate.js';
import { ReadBatch, ReadProgress, type ReadPolicy } from '../src/loop/read-progress.js';
import type { ReadSnapshot } from '../src/loop/read-receipt.js';
import { createRuntime } from '../src/runtime.js';
import { MemoryStore } from './support/memory-store.js';
import { ScriptedProvider, textEvents, toolCall, toolEvents } from './support/scripted-provider.js';
import { ScriptedTools } from './support/scripted-tools.js';

const sample = (relativePath = 'internal.txt', change: Partial<ReadSnapshot> = {}): ReadSnapshot =>
  ({ relativePath, sha256: 'a'.repeat(64), exactUtf8: true, bytes: 4, lines: 2, start: 0, end: 2,
    selectedChars: 4, returnedChars: 4, ...change });
const read = (id: number) => toolCall('id' + id, 'read_file', { path: 'requested' + id });
const group = (...items: (string | ReadSnapshot)[]) => {
  const batch = new ReadBatch();
  for (const [i, item] of items.entries()) {
    const call = read(i);
    batch.tap(call, undefined)!(typeof item === 'string' ? sample(item) : item);
    batch.delivered(call, { role: 'tool', toolCallId: call.id, content: 'data', isError: false }, 10 + i);
  }
  return batch;
};
function send(guard: ReadProgress, batch: ReadBatch, cut = 0, fits = true) {
  guard.accept(batch, batch.results.length);
  return guard.project(cut, () => fits, guard.stalled);
}

describe('versioned reads across groups', () => {
  it('distinguishes an observation that only reached compaction, including after the first guide', () => {
    const g = new ReadProgress('guard');
    expect(send(g, group('x'), 11)?.decision).toMatchObject({ state: 'new', hidden: 1 });
    expect(send(g, group('x'), 11)?.decision).toMatchObject({ action: 'observe', pairs: [[10, 10, null]] });
    expect(send(g, group('x'))?.guide).toContain('smaller');
    expect(send(g, group('x'))?.guide).toContain('correctness');
  });

  it('does not end a split recheck before each hidden selection can first reach the answer', () => {
    const g = new ReadProgress('guard');
    const files = ['a', 'b', 'c', 'd', 'e', 'f'];
    send(g, group(...files), 20);
    for (const [i, file] of files.entries()) {
      const event = send(g, group(file))?.decision;
      expect(event).toMatchObject({ repeated: 1, matching: i + 1, consecutive: 0, firstRechecks: 1 });
      expect(g.stalled).toBe(false);
    }
    for (let i = 1; i <= 5; i++) expect(send(g, group(files[i]!))?.decision.consecutive).toBe(i);
    expect(g.stalled).toBe(true);
  });

  it('grants a hidden selection a single recheck, including duplicates within one batch', () => {
    const g = new ReadProgress('guard');
    send(g, group('x','x'), 20);
    expect(send(g, group('x','x'), 20)?.decision.consecutive).toBe(0);
    for (let i = 1; i <= 5; i++) {
      expect(send(g, group('x'), 20)?.decision.consecutive).toBe(i);
      expect(g.stalled).toBe(i === 5);
    }
  });

  it('tracks different order, alternating subsets, new selections and content versions', () => {
    const g = new ReadProgress('guard');
    expect(send(g, group('x','x','y','z'))?.decision.consecutive).toBe(0);
    expect(send(g, group('y','x'))?.decision.repeated).toBe(2);
    expect(send(g, group('z'))?.decision).toMatchObject({ action: 'guide', consecutive: 2 });
    expect(send(g, group('y', sample('x', { start: 1 })))?.decision)
      .toMatchObject({ fresh: 1, repeated: 1, consecutive: 0, guided: 0 });
    expect(send(g, group(sample('x', { sha256: 'c'.repeat(64) })))?.decision.state).toBe('changed');
    expect(send(g, group('x'))?.decision.state).toBe('changed');
    expect(send(g, group('z'))?.decision).toMatchObject({ state: 'repeat', consecutive: 0,
      afterChange:'version', reopened:1, policy:'guard' });
  });

  it('can advise across a write only after rechecking, preserving a fresh stopping epoch', () => {
    const g = new ReadProgress('guard');
    send(g, group('x', 'y', 'z'));
    const batch = new ReadBatch();
    batch.delivered(toolCall('id', 'write_file', {}), {
      role: 'tool', toolCallId: 'id', content: 'saved', isError: false,
    }, 4);
    g.accept(batch, 1);
    expect(g.project(0, () => true, false)?.decision.state).toBe('boundary');
    expect(send(g, group('output'))?.decision.state).toBe('new');
    expect(send(g, group('x'))?.decision).toMatchObject({ action: 'observe', matching: 1, consecutive: 0,
      afterChange:'write', reopened:1 });
    expect(send(g, group('y'))?.decision).toMatchObject({ action: 'guide', matching: 2, consecutive: 0 });
    expect(send(g, group('z'))?.decision).toMatchObject({ action: 'guide', matching: 3, consecutive: 0 });
    expect(send(g, group('x'))?.decision).toMatchObject({ action: 'guide', matching: 4, consecutive: 1 });
  });

  it('separates hidden and post-write exemptions and keeps non-stall advice out of the threshold', () => {
    const g = new ReadProgress('guide');
    send(g,group('x','y'),12);
    const batch = new ReadBatch();
    batch.delivered(toolCall('id', 'write_file', {}), {
      role:'tool', toolCallId:'id', content:'saved', isError:false,
    },5);
    g.accept(batch,1);
    const a = send(g,group('x','x','y'),20)!.decision;
    expect(a).toMatchObject({ policy:'guide', repeated:3, reopened:2, afterChange:'write',
      firstRechecks:2, consecutive:0, guided:0 });
    const b = send(g,group('x'),0,false)!.decision;
    expect(b).toMatchObject({ action:'no_room', advice:'hidden', consecutive:1, guided:0 });
    expect(b.reopened).toBeUndefined();
    const c = send(g,group('x'))!.decision;
    expect(c).toMatchObject({ action:'guide', advice:'visible', consecutive:2, guided:0 });
    expect(c.afterChange).toBeUndefined();
    for (let i=0;i<5;i++) send(g,group('x'));
    expect(g.stalled).toBe(false);
    expect(JSON.stringify(c)).not.toMatch(/internal|requested|data|[a-f0-9]{64}/);
  });

  it('declines to force a handoff without space to first guide, then makes room for a course change', () => {
    const g = new ReadProgress('guard');
    for (let i = 0; i < 12; i++) send(g, group('x'), 0, false);
    expect(g.stalled).toBe(false);
    expect(send(g, group('x'))?.decision.action).toBe('guide');
    expect(g.stalled).toBe(false);
    expect(send(g, group('x'))?.guide).toContain('handoff');
    expect(g.stalled).toBe(true);
    expect(send(g, group('y'))?.decision.consecutive).toBe(0);
    expect(g.stalled).toBe(false);
  });

  it('drops uncertain observations, conflicting buffers and untrusted callback fields', () => {
    const g = new ReadProgress('guard');
    const conflict = group('x', sample('x', { sha256: 'f'.repeat(64) }));
    const duplicate = new ReadBatch();
    const call = read(0);
    const tap = duplicate.tap(call, undefined)!;
    tap(sample()); tap(sample());
    duplicate.delivered(call, { role: 'tool', toolCallId: call.id, content: 'data', isError: false }, 1);
    for (const invalid of [conflict, duplicate, group(sample('x', { sha256: 'unsafe' })),
        group(sample('x', { start: 3 })), group(sample('x', { exactUtf8: false }))]) {
      send(g, group('x'));
      expect(send(g, invalid)?.decision.state).toBe('boundary');
      expect(send(g, group('x'))?.decision.state).toBe('new');
    }
  });
});

type Variation = 'pass' | 'no_digest' | 'write' | 'deny' | 'feedback' | 'steer' | 'stale' | 'unsolicited';
async function exercise(variation: Variation, policy?: ReadPolicy, trace = false, attempts = 6) {
  const provider = new ScriptedProvider();
  const tools = new ScriptedTools();
  const store = new MemoryStore();
  const rows: TraceFields[] = [];
  const mask = (x: string) => 'hidden' + x.length;
  const diagnostics: DiagnosticPort = {
    record(_scope, kind, render) {
      if (kind === 'context.budget') rows.push(render({ ref: mask, model: mask, tool: mask, text: (_, s) => ({ chars: s.length }) }));
    },
  };
  const runtime = createRuntime({
    provider, tools, store,
    ...(trace ? { diagnostics } : {}),
    config: { maxSteps: 12, ...(policy ? { readLoopPolicy: policy } : {}) },
    hooks: {
      async beforeToolUse(ctx) {
        if (ctx.toolCallId === 'id3' && variation === 'deny') return { decision: 'block' };
        return { decision: 'allow', updatedInput: { path: 'internal.txt' } };
      },
      async afterToolUse(ctx) {
        return ctx.toolCallId === 'id3' && variation === 'feedback' ? { feedback: 'Read something different.' } : {};
      },
    },
  });
  tools.add('read_file', { async run(input, ctx) {
    const path = (input as { path: string }).path;
    if (variation !== 'no_digest') ctx.onFileRead?.(sample(path,
      ctx.toolCallId === 'id3' && variation === 'stale' ? { sha256: 'b'.repeat(64) } : {}));
    if (variation === 'steer' && ctx.toolCallId === 'id3')
      await runtime.steer({ sessionId: 's', runId: ctx.runId, requestId: 'r2', text: 'New instruction' });
    return { content: 'data', isError: false };
  } });
  tools.add('write_file', { run() { return { content: 'written', isError: false }; } });
  for (let i = 0; i < attempts; i++) provider.enqueueEvents(toolEvents([
    variation === 'write' && i === 3 ? toolCall('write', 'write_file', {}) : read(i),
  ]));
  if (variation === 'unsolicited') provider.enqueueEvents(toolEvents([read(99)]));
  provider.enqueueEvents(textEvents('end'));
  try {
    const run = await runtime.submit({ sessionId: 's', requestId: 'r', text: 'verify' });
    return { out: await run.done, requests: provider.requests, tools, store, rows };
  } finally { await runtime.close(); }
}

describe('read-only convergence in a real runtime', () => {
  it('finishes a legitimate six-part review when compaction consumed the first burst', async () => {
    const provider = new ScriptedProvider(), tools = new ScriptedTools(), store = new MemoryStore();
    const runtime = createRuntime({ provider, tools, store, config: { maxSteps: 12,
      contextWindowTokens: 3700, reservedOutputTokens: 1200, contextSafetyMarginTokens: 100,
      compaction: { minPrefixTokens: 1, targetRecentTokens: 0, minRecentMessages: 0 } } });
    const body = 'a'.repeat(1250);
    tools.add('read_file', { run(input, ctx) {
      const path = (input as { path: string }).path;
      ctx.onFileRead?.(sample(path, { bytes: body.length, selectedChars: body.length, returnedChars: body.length }));
      return { content: body, isError: false };
    } });
    let answer = 0, summaries = 0;
    const call = (n: number) => toolCall('call-' + answer + '-' + n, 'read_file', { path: 'part' + n });
    provider.onRequest = request => {
      if (!request.tools.length) { summaries++; provider.enqueueEvents(textEvents('Short note.')); return; }
      const i = answer++;
      provider.enqueueEvents(i === 0 ? toolEvents([1,2,3,4,5,6].map(call), { reasoning: 'b'.repeat(2600) })
        : i <= 6 ? toolEvents([call(i)]) : textEvents('Done.'));
    };
    try {
      const out = await (await runtime.submit({ sessionId: 's', requestId: 'r', text: 'Check all parts.' })).done;
      expect(out.status).toBe('completed');
      expect(summaries).toBeGreaterThan(0);
      const firstReview = provider.requests.filter(req => req.tools.length)[1];
      expect(firstReview!.messages.some(m => m.role === 'tool')).toBe(false);
      expect(tools.executions).toHaveLength(12);
      expect(answer).toBe(8);
    } finally { await runtime.close(); }
  });

  it('compares effective reads, charges prompts once, and keeps a failed handoff distinct from a normal answer', async () => {
    const { out, requests, store, tools, rows } = await exercise('pass', undefined, true);
    expect(out.status).toBe('failed');
    expect(store.eventsOfType('run.status').at(-1)).toMatchObject({ reason: 'read_stalled' });
    expect(requests).toHaveLength(7);
    expect(tools.executions).toHaveLength(6);
    expect(requests.map(r => r.tools.length)).toEqual([2,2,2,2,2,2,0]);
    expect(requests.map(r => r.messages.filter(m => m.role === 'system').length)).toEqual([0,0,0,1,1,1,2]);
    expect(requests.at(-1)?.messages[0]?.content).toContain('verification gaps');
    expect(requests.at(-1)?.messages.at(-2)?.role).toBe('tool');
    expect(requests.at(-1)?.messages.at(-1)?.content).toContain('Tools are closed');
    expect(rows[6]?.['closingReminder']).toMatchObject({ state:'included', tokens:expect.any(Number) });
    expect(JSON.stringify(rows)).not.toContain('Tools are closed');
    expect(JSON.stringify(rows)).not.toMatch(/internal\.txt|requested|aaa{20}|unchanged/);
    expect(rows[3]?.['readProgress']).toMatchObject({ action: 'guide', consecutive: 2, pairs: [[6, 4, 4]] });
    expect(rows[6]?.['readProgress']).toMatchObject({ action: 'handoff', consecutive: 5, guided: 3 });
    for (const [i, r] of requests.entries()) {
      expect(rows[i]).toMatchObject({
        countProjected: r.messages.length,
        projectionTokens: estimateMessagesTokens(r.messages, { includeAllReasoning: r.tools.length > 0 }),
      });
    }
    expect(JSON.stringify(store.events)).not.toContain('recent file checks');
    expect((await exercise('pass')).out.status).toBe('failed');
  });

  it('does not execute an unsolicited proposal on the closed step', async () => {
    const { out, requests, tools, store } = await exercise('unsolicited');
    expect(out.status).toBe('failed');
    expect(requests).toHaveLength(7);
    expect(tools.executions).toHaveLength(6);
    expect(store.eventsOfType('tool.finished').at(-1)?.message).toMatchObject({ isError: true, toolCallId: 'id99' });
  });

  it.each(['no_digest','write','deny','feedback','steer','stale'] as const)('keeps checks available across %s', async variant => {
    const { out, requests } = await exercise(variant);
    expect(out.status).toBe('completed');
    expect(requests.at(-1)?.tools.length).toBe(2);
  });

  it('allows voluntary recovery, advisory mode and exact off mode', async () => {
    for (const [policy, attempts] of [['guard', 4], ['guide', 9], ['off', 9]] as const) {
      const { out, requests, tools } = await exercise('pass', policy, false, attempts);
      expect(out.status).toBe('completed');
      expect(tools.executions).toHaveLength(attempts);
      expect(requests.at(-1)?.messages.some(m => m.role === 'system')).toBe(policy !== 'off');
    }
  });
});
